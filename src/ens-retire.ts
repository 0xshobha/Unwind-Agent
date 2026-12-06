import { pathToFileURL } from "node:url";
import { bytesToHex, encodeAbiParameters, encodeFunctionData, getAddress, keccak256, parseAbi, toHex, zeroAddress, type Address } from "viem";
import { sepolia } from "viem/chains";
import { packetToBytes, toCoinType } from "viem/ens";
import type { FleetRetirement } from "./contracts.ts";
import { getAgentName, networkClient, universalResolver } from "./ens.ts";
import { agentId, verificationKey } from "./identity.ts";
import { openLedger } from "./ledger.ts";

const registryAbi = parseAbi([
  "function findTokenId(string label) view returns (uint256)",
  "function getResolver(string label) view returns (address)",
  "function ROOT_RESOURCE() view returns (uint256)",
  "function roles(uint256 anyId, address account) view returns (uint256)",
  "function revokeRoles(uint256 anyId, uint256 roleBitmap, address account) returns (bool)",
  "function unregister(uint256 anyId)",
]);

const resolverAbi = parseAbi([
  "function ROOT_RESOURCE() view returns (uint256)",
  "function roles(uint256 resource, address account) view returns (uint256)",
  "function revokeRoles(uint256 resource, uint256 roleBitmap, address account) returns (bool)",
  "function revokeRootRoles(uint256 roleBitmap, address account) returns (bool)",
  "function multicall(bytes[] calls) returns (bytes[])",
  "function setText(bytes name, string key, string value)",
]);

const tombstoneKey = "eth.clade.retirement";
const hederaCoinType = toCoinType(296);
const resolverResources = [
  ...[60n, hederaCoinType].map((coinType) => BigInt(keccak256(encodeAbiParameters([{ type: "uint256" }], [coinType])))),
  ...["agent-context", "agent-endpoint[x402]", "eth.clade.price", "eth.clade.status",
    "eth.clade.agent-id", "eth.clade.hedera-account", "payment-preference", tombstoneKey]
    .map((key) => BigInt(keccak256(toHex(key)))),
];

export function nextEnsRetirementCall(input: {
  retirement: FleetRetirement; name: string; registry: Address; resolver: Address; agent: Address; token: bigint;
  status: string | null; tombstone: string | null; registryRoles: bigint; registryRootRoles: bigint;
  resolverRootRoles: bigint; scopedRoles: { resource: bigint; roles: bigint }[];
}) {
  const { retirement, name, registry, resolver, agent, token } = input;
  const evidence = retirement.transaction;
  if (input.tombstone && input.tombstone !== evidence) throw new Error("The existing ENS tombstone references a different retirement");
  if (input.registryRootRoles) throw new Error("Review the agent's shared registry root roles with the namespace admin");
  if (input.status !== "retired" || input.tombstone !== evidence) {
    const dnsName = bytesToHex(packetToBytes(name));
    const records = [["eth.clade.status", "retired"], [tombstoneKey, evidence]] as const;
    const calls = records.map(([key, value]) =>
      encodeFunctionData({ abi: resolverAbi, functionName: "setText", args: [dnsName, key, value] }));
    return { step: "tombstone", to: resolver, data: encodeFunctionData({ abi: resolverAbi, functionName: "multicall", args: [calls] }) };
  }

  const revocations = input.scopedRoles.filter(({ roles }) => roles !== 0n).map(({ resource, roles }) =>
    encodeFunctionData({ abi: resolverAbi, functionName: "revokeRoles", args: [resource, roles, agent] }));
  if (input.resolverRootRoles) revocations.push(encodeFunctionData({
    abi: resolverAbi, functionName: "revokeRootRoles", args: [input.resolverRootRoles, agent],
  }));
  if (revocations.length) {
    return { step: "revoke-resolver-roles", to: resolver, data: encodeFunctionData({ abi: resolverAbi, functionName: "multicall", args: [revocations] }) };
  }
  if (input.registryRoles) {
    return { step: "revoke-registry-roles", to: registry, data: encodeFunctionData({
      abi: registryAbi, functionName: "revokeRoles", args: [token, input.registryRoles, agent],
    }) };
  }
  return { step: "unregister", to: registry, data: encodeFunctionData({ abi: registryAbi, functionName: "unregister", args: [token] }) };
}

async function run() {
  const [account, dedicatedResolver, operator, extra] = process.argv.slice(2);
  const { CLADE_ENS_ROOT: namespace, CLADE_ENS_USER_REGISTRY: registryConfig } = process.env;
  if (!account || !dedicatedResolver || !operator || extra || !namespace || !registryConfig) {
    throw new Error("Set CLADE_ENS_ROOT and CLADE_ENS_USER_REGISTRY and run pnpm ens:retire <hedera-account> <dedicated-resolver> <sepolia-operator>");
  }
  const ledger = openLedger(process.env.CLADE_SELECTOR_PATH ?? process.env.CLADE_LEDGER_PATH ?? "data/ledger.sqlite", new Set(), new Set());
  let retirement: FleetRetirement | undefined;
  try {
    retirement = ledger.retirement(account);
  } finally {
    ledger.close();
  }
  if (!retirement) throw new Error("Record the verified Hedera retirement first");

  const name = getAgentName(`${retirement.label}.${namespace}`, namespace);
  const registry = getAddress(registryConfig);
  const resolver = getAddress(dedicatedResolver);
  const sender = getAddress(operator);
  const client = networkClient();
  if (await client.getChainId() !== sepolia.id) throw new Error("Use a Sepolia RPC for ENS");
  const label = name.split(".")[0]!;
  const lookup = { name, universalResolverAddress: universalResolver, strict: true } as const;
  const text = (key: string) => client.getEnsText({ ...lookup, key });
  const [configuredResolver, resolvedResolver, token, hederaAccount, agent, status, tombstone, id, resolverRoot, registryRoot] = await Promise.all([
    client.readContract({ address: registry, abi: registryAbi, functionName: "getResolver", args: [label] }),
    client.getEnsResolver(lookup),
    client.readContract({ address: registry, abi: registryAbi, functionName: "findTokenId", args: [label] }),
    text("eth.clade.hedera-account"),
    client.getEnsAddress({ ...lookup, coinType: hederaCoinType }),
    text("eth.clade.status"), text(tombstoneKey), text("eth.clade.agent-id"),
    client.readContract({ address: resolver, abi: resolverAbi, functionName: "ROOT_RESOURCE" }),
    client.readContract({ address: registry, abi: registryAbi, functionName: "ROOT_RESOURCE" }),
  ]);
  const mirrorResponse = await fetch(`https://testnet.mirrornode.hedera.com/api/v1/accounts/${retirement.account}`, {
    signal: AbortSignal.timeout(5000),
  });
  if (!mirrorResponse.ok) throw new Error("Mirror Node could not verify the retired account's wallet");
  const mirror = await mirrorResponse.json();
  if (resolver === zeroAddress || configuredResolver !== resolver || resolvedResolver !== resolver || token === registryRoot ||
      mirror.account !== retirement.account || mirror.deleted !== true || typeof mirror.evm_address !== "string" ||
      getAddress(mirror.evm_address) !== agent ||
      hederaAccount !== retirement.account || !agent || sender === agent || sender === zeroAddress) {
    throw new Error("The resolved ENS identity, dedicated resolver, and retirement must agree, with a separate operator");
  }
  const resources = new Set(resolverResources);
  resources.add(BigInt(keccak256(toHex(verificationKey(agentId(id))))));
  const [registryRoles, registryRootRoles, resolverRootRoles, scopedRoles] = await Promise.all([
    client.readContract({ address: registry, abi: registryAbi, functionName: "roles", args: [token, agent] }),
    client.readContract({ address: registry, abi: registryAbi, functionName: "roles", args: [registryRoot, agent] }),
    client.readContract({ address: resolver, abi: resolverAbi, functionName: "roles", args: [resolverRoot, agent] }),
    Promise.all([...resources].filter((resource) => resource !== resolverRoot).map(async (resource) => ({
      resource, roles: await client.readContract({ address: resolver, abi: resolverAbi, functionName: "roles", args: [resource, agent] }),
    }))),
  ]);
  const call = nextEnsRetirementCall({
    retirement, name, registry, resolver, agent, token, status, tombstone,
    registryRoles, registryRootRoles, resolverRootRoles, scopedRoles,
  });
  await client.call({ account: sender, to: call.to, data: call.data });
  console.log(JSON.stringify({ chainId: sepolia.id, name, sender, ...call, value: "0" }, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await run();
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Unable to prepare ENS retirement");
    process.exitCode = 1;
  }
}
