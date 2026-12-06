import { bytesToHex, createPublicClient, decodeFunctionResult, encodeFunctionData, getAddress, http, parseAbi, zeroHash, type Address } from "viem";
import { sepolia } from "viem/chains";
import { normalize, packetToBytes, toCoinType } from "viem/ens";
import { agentId, paymentEndpoint, verificationKey, verifyIdentityWallet } from "./identity.ts";
import { isEntityId } from "./token-report.ts";

export const universalResolver = getAddress("0xeeeeeeeE14D718C2B47D9923Deab1335E144EeEe".toLowerCase());
const hederaCoinType = toCoinType(296);
const hbarPreference = "0x0001000002012800";

export function hasHbarPreference(value: string) {
  if (!/^0x(?:[a-f0-9]{2})*$/i.test(value)) return false;
  const record = Buffer.from(value.slice(2), "hex");
  let includesHbar = false;
  for (let i = 0; i < record.length;) {
    if (i + 6 > record.length || record.readUInt16BE(i) !== 1) return false;
    const chainLength = record[i + 4]!;
    const lengthOffset = i + 5 + chainLength;
    const addressLength = record[lengthOffset];
    if (addressLength === undefined || (chainLength === 0 && addressLength === 0)) return false;
    const end = lengthOffset + 1 + addressLength;
    if (end > record.length) return false;
    if (record.subarray(i, end).toString("hex") === hbarPreference.slice(2)) includesHbar = true;
    i = end;
  }
  return includesHbar;
}
const universalAbi = parseAbi(["function resolve(bytes name, bytes data) view returns (bytes result, address resolver)"]);
const dataAbi = parseAbi(["function data(bytes32 node, string key) view returns (bytes)"]);
const setterAbi = parseAbi([
  "function setText(bytes name, string key, string value)",
  "function setAddress(bytes name, uint256 coinType, bytes addr)",
  "function setData(bytes name, string key, bytes value)",
]);

export function getAgentName(input: string, namespace: string) {
  const name = normalize(input);
  const root = normalize(namespace);
  if (!root.endsWith(".eth") || name.split(".").length !== root.split(".").length + 1 || !name.endsWith(`.${root}`)) {
    throw new Error("Use a direct agent subname under the configured ENS namespace");
  }
  return name;
}

export function validPrice(input: string | null | undefined) {
  if (!input || !/^[1-9]\d{0,17}$/.test(input)) throw new Error("Invalid tinybar price");
  return input;
}

export function networkClient() {
  return createPublicClient({
    chain: sepolia, transport: http(process.env.CLADE_SEPOLIA_RPC, { timeout: 8000 }), ccipRead: false,
  });
}

async function hederaAccount(wallet: Address) {
  const response = await fetch(`https://testnet.mirrornode.hedera.com/api/v1/accounts/${wallet}`, {
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error("Hedera Mirror Node could not resolve the agent wallet");
  const item = await response.json();
  if (typeof item.account !== "string" || !isEntityId(item.account) || item.account === "0.0.0" ||
      item.deleted || typeof item.evm_address !== "string" || getAddress(item.evm_address) !== wallet) {
    throw new Error("No active matching Hedera account was found");
  }
  return item.account as string;
}

export async function discoverAgent(input: string, namespace: string, trustedOrigin: string) {
  const name = getAgentName(input, namespace);
  const client = networkClient();
  if (await client.getChainId() !== sepolia.id) throw new Error("Use a Sepolia RPC for ENS");
  const lookup = { name, universalResolverAddress: universalResolver, strict: true } as const;
  const text = (key: string) => client.getEnsText({ ...lookup, key });
  const [endpointRecord, priceRecord, accountRecord, status, idRecord, context, address, data] = await Promise.all([
    text("agent-endpoint[x402]"), text("eth.clade.price"), text("eth.clade.hedera-account"),
    text("eth.clade.status"), text("eth.clade.agent-id"), text("agent-context"),
    client.getEnsAddress({ ...lookup, coinType: hederaCoinType }),
    client.readContract({
      address: universalResolver, abi: universalAbi, functionName: "resolve",
      args: [bytesToHex(packetToBytes(name)), encodeFunctionData({ abi: dataAbi, functionName: "data", args: [zeroHash, "payment-preference"] })],
    }),
  ]);
  if (status !== "active" || !context || !address) throw new Error("Agent is inactive or missing ENS identity records");
  if (!hasHbarPreference(decodeFunctionResult({ abi: dataAbi, functionName: "data", data: data[0] }))) {
    throw new Error("Agent must advertise Clade's Hedera testnet HBAR payment preference");
  }
  const id = agentId(idRecord);
  const endpoint = paymentEndpoint(endpointRecord, new URL(trustedOrigin).origin);
  const [verified, recipient, registrationUri] = await Promise.all([
    text(verificationKey(id)), hederaAccount(getAddress(address)), verifyIdentityWallet(id, address, endpoint, name),
  ]);
  if (!verified || recipient !== accountRecord) throw new Error("ENS and Hedera account records do not agree");
  return {
    name, context, recipient, registrationUri, agentId: String(id),
    endpoint,
    priceTinybar: validPrice(priceRecord),
  };
}

// Builds the resolver setter calls for one agent from live, verified facts (Mirror Node account,
// ERC-8004 identity). It does not need the resolver to exist yet, so a new resolver can be
// initialized with these records in the same transaction that creates it.
export async function agentRecordCalls(input: {
  name: string; namespace: string; endpoint: string; price: string; wallet: Address;
  id: string; context: string; status: "active" | "paused";
}) {
  const name = getAgentName(input.name, input.namespace);
  const endpoint = paymentEndpoint(input.endpoint);
  const id = agentId(input.id);
  const price = validPrice(input.price);
  const wallet = getAddress(input.wallet);
  const [recipient] = await Promise.all([hederaAccount(wallet), verifyIdentityWallet(id, wallet, endpoint, name)]);
  const dnsName = bytesToHex(packetToBytes(name));
  const text: Record<string, string> = {
    "agent-context": input.context,
    "agent-endpoint[x402]": endpoint.href,
    "eth.clade.price": price,
    "eth.clade.status": input.status,
    "eth.clade.agent-id": String(id),
    "eth.clade.hedera-account": recipient,
    [verificationKey(id)]: "1",
  };
  const calls = Object.entries(text).map(([key, value]) =>
    encodeFunctionData({ abi: setterAbi, functionName: "setText", args: [dnsName, key, value] })
  );
  calls.push(
    encodeFunctionData({ abi: setterAbi, functionName: "setAddress", args: [dnsName, 60n, wallet] }),
    encodeFunctionData({ abi: setterAbi, functionName: "setAddress", args: [dnsName, hederaCoinType, wallet] }),
    encodeFunctionData({ abi: setterAbi, functionName: "setData", args: [dnsName, "payment-preference", hbarPreference] }),
  );
  return { name, recipient, text, calls };
}

export async function prepareAgentRecords(input: Parameters<typeof agentRecordCalls>[0]) {
  const client = networkClient();
  if (await client.getChainId() !== sepolia.id) throw new Error("Use a Sepolia RPC for ENS");
  const { name, calls } = await agentRecordCalls(input);
  const resolver = await client.getEnsResolver({ name, universalResolverAddress: universalResolver });
  return { chainId: sepolia.id, name, resolver, calls: calls.map((data) => ({ to: resolver, data, value: "0" })) };
}
