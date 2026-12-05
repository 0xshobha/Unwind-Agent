import { decodePaymentRequiredHeader } from "@x402/core/http";
import { createPublicClient, decodeFunctionData, getAddress, http, parseAbi, parseEventLogs,
  type Address, type Transaction, type TransactionReceipt } from "viem";
import { hederaTestnet } from "viem/chains";
import { normalize } from "viem/ens";
import { isEntityId } from "./token-report.ts";

export const identityRegistry = getAddress("0x8004a818bfb912233c491871b3d84c89a494bd9e");
export const hederaRegistryReference = `0x0001000002012814${identityRegistry.slice(2).toLowerCase()}`;
export const identityAbi = parseAbi([
  "function register(string agentURI) returns (uint256 agentId)",
  "function tokenURI(uint256 agentId) view returns (string)",
  "function getAgentWallet(uint256 agentId) view returns (address)",
  "event Registered(uint256 indexed agentId, string agentURI, address indexed owner)",
]);

export function identityClient(rpc = process.env.CLADE_HEDERA_RPC) {
  return createPublicClient({ chain: hederaTestnet, transport: http(rpc, { timeout: 8000 }) });
}

export function agentId(value: string | null | undefined) {
  if (!value || !/^(0|[1-9]\d{0,77})$/.test(value) || BigInt(value) >= 2n ** 256n) {
    throw new Error("Expected an ERC-8004 agent ID");
  }
  return BigInt(value);
}

export function verificationKey(id: bigint) {
  return `agent-registration[${hederaRegistryReference}][${id}]`;
}

export function paymentEndpoint(value: string | null | undefined, origin?: string) {
  if (!value) throw new Error("Agent has no x402 endpoint");
  const endpoint = new URL(value);
  if (endpoint.protocol !== "https:" || endpoint.username || endpoint.password || endpoint.hash ||
      (origin && endpoint.origin !== origin)) {
    throw new Error("Agent endpoint does not match the expected HTTPS origin");
  }
  return endpoint;
}

const registrationType = "https://eips.ethereum.org/EIPS/eip-8004#registration-v1";
const inlineJson = "data:application/json;base64,";

export function cladeIdentity(endpoint: URL, ensName?: string) {
  const quant = /^\/a\/(quant(?:-[a-z0-9][a-z0-9-]{0,23})?)\/decide$/.exec(endpoint.pathname)?.[1];
  const forge = endpoint.pathname === "/a/forge/assess";
  if ((!quant && !forge) || endpoint.search) throw new Error("Use a Clade Quant decision or Forge assessment endpoint");
  const name = forge ? "Clade Forge" : `Clade ${quant!.split("-").map((part) => part[0]!.toUpperCase() + part.slice(1)).join(" ")}`;
  const services = [{ name: "x402", endpoint: endpoint.href, version: "2" }];
  if (ensName) {
    const name = normalize(ensName);
    if (!name.endsWith(".eth")) throw new Error("Use an ENS agent subname");
    services.push({ name: "ENS", endpoint: name, version: "v1" });
  }
  const registration = {
    type: registrationType,
    name,
    description: forge ? "Sells token-control inference for Hedera agents." : "Sells evidence-backed Hedera token-control assessments.",
    services,
    x402Support: true, active: true, registrations: [],
  };
  return { registration, uri: inlineJson + Buffer.from(JSON.stringify(registration)).toString("base64") };
}

export function registeredEndpoint(uri: string, expected?: URL, ensName?: string) {
  if (!uri.startsWith(inlineJson) || uri.length > 16_384) throw new Error("Expected inline Clade ERC-8004 registration metadata");
  const record = JSON.parse(Buffer.from(uri.slice(inlineJson.length), "base64").toString("utf8"));
  const services: unknown = record?.services;
  if (record?.type !== registrationType || record.active !== true || record.x402Support !== true || !Array.isArray(services)) {
    throw new Error("ERC-8004 registration has no active x402 metadata");
  }
  const routes = services.filter((service) => service?.name === "x402");
  if (routes.length !== 1 || typeof routes[0]?.endpoint !== "string") throw new Error("ERC-8004 registration must advertise one x402 endpoint");
  const endpoint = paymentEndpoint(routes[0].endpoint);
  cladeIdentity(endpoint);
  if (expected && endpoint.href !== expected.href) throw new Error("ENS x402 endpoint differs from the ERC-8004 registration");
  if (ensName && !services.some((service) => service?.name === "ENS" && service.endpoint === ensName)) {
    throw new Error("The ERC-8004 registration does not claim this ENS name");
  }
  return endpoint;
}

export async function verifyIdentityQuote(endpoint: URL, owner: Address, get = fetch) {
  const accountUrl = `https://testnet.mirrornode.hedera.com/api/v1/accounts/${owner}`;
  const headers = { Accept: "application/json", "Content-Type": "application/json" };
  const tokenId = "0.0.1183558";
  const payload = endpoint.pathname === "/a/forge/assess" ? { tokenId, status: "active", restrictions: [], controls: [] } : { tokenId };
  const [mirror, quote] = await Promise.all([
    get(accountUrl, { redirect: "error", signal: AbortSignal.timeout(5000) }),
    get(endpoint, { method: "POST", headers, body: JSON.stringify(payload), redirect: "error", signal: AbortSignal.timeout(7000) }),
  ]);
  if (!mirror.ok) throw new Error("Mirror Node could not verify the identity wallet's Hedera account");
  const account = await mirror.json();
  if (account.deleted !== false || typeof account.account !== "string" || !isEntityId(account.account) ||
      account.account === "0.0.0" || typeof account.evm_address !== "string" || getAddress(account.evm_address) !== owner) {
    throw new Error("Register the active Hedera account receiving x402 payments");
  }
  const challenge = quote.headers.get("payment-required");
  if (quote.status !== 402 || !challenge) throw new Error("The HTTPS endpoint did not advertise an x402 quote");
  const offer = decodePaymentRequiredHeader(challenge);
  const matching = offer.x402Version === 2 && offer.accepts.some((term) => term.scheme === "exact" &&
    term.network === "hedera:testnet" && term.asset === "0.0.0" && term.payTo === account.account &&
    /^[1-9]\d{0,17}$/.test(term.amount));
  if (!matching) throw new Error("The HTTPS x402 payment recipient differs from the agent identity wallet");
  return account.account as string;
}

export function registrationFromReceipt(
  receipt: Pick<TransactionReceipt, "status" | "logs">,
  transaction: Pick<Transaction, "to" | "from" | "input">,
) {
  if (receipt.status !== "success" || !transaction.to || getAddress(transaction.to) !== identityRegistry) {
    throw new Error("The transaction did not register an identity at the Hedera testnet registry");
  }
  const owner = getAddress(transaction.from);
  const call = decodeFunctionData({ abi: identityAbi, data: transaction.input });
  const [registered, extra] = parseEventLogs({
    abi: identityAbi, eventName: "Registered",
    logs: receipt.logs.filter((log) => getAddress(log.address) === identityRegistry),
  });
  if (call.functionName !== "register" || !registered || extra ||
      registered.args.agentURI !== call.args[0] || getAddress(registered.args.owner) !== owner) {
    throw new Error("Identity receipt does not match the registered owner and metadata");
  }
  return { owner, id: registered.args.agentId, uri: registered.args.agentURI };
}

export async function verifyIdentityWallet(id: bigint, expected: Address, endpoint?: URL, ensName?: string) {
  const client = identityClient();
  if (await client.getChainId() !== hederaTestnet.id) throw new Error("Use a Hedera testnet RPC");
  const [wallet, uri] = await Promise.all([
    client.readContract({ address: identityRegistry, abi: identityAbi, functionName: "getAgentWallet", args: [id] }),
    client.readContract({ address: identityRegistry, abi: identityAbi, functionName: "tokenURI", args: [id] }),
  ]);
  if (getAddress(wallet) !== getAddress(expected) || !uri) {
    throw new Error("ERC-8004 identity is not bound to the resolved Hedera wallet");
  }
  if (endpoint || ensName) registeredEndpoint(uri, endpoint, ensName);
  return uri;
}
