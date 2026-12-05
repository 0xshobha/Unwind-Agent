import { createPublicClient, getAddress, http, parseAbi, type Address } from "viem";
import { hederaTestnet } from "viem/chains";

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

export async function verifyIdentityWallet(id: bigint, expected: Address) {
  const client = identityClient();
  if (await client.getChainId() !== hederaTestnet.id) throw new Error("Use a Hedera testnet RPC");
  const [wallet, uri] = await Promise.all([
    client.readContract({ address: identityRegistry, abi: identityAbi, functionName: "getAgentWallet", args: [id] }),
    client.readContract({ address: identityRegistry, abi: identityAbi, functionName: "tokenURI", args: [id] }),
  ]);
  if (getAddress(wallet) !== getAddress(expected) || !uri) {
    throw new Error("ERC-8004 identity is not bound to the resolved Hedera wallet");
  }
  return uri;
}
