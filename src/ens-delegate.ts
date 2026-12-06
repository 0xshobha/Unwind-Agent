// pnpm ens:delegate <agent label> [--send]
//
// Gives one agent a scoped ENS price delegate: a fresh Sepolia wallet that may write exactly one text record,
// eth.clade.price, on that agent's own PermissionedResolver, and nothing else. The namespace wallet
// (CLADE_SEPOLIA_PRIVATE_KEY, the resolver admin from pnpm ens:setup) funds it with a little Sepolia ETH and grants the
// role. The script then proves both sides on-chain: the delegate's price write succeeds, while writing the endpoint
// record, or the price on another agent's resolver, reverts. The delegate key fills CLADE_ENS_PRICE_DELEGATES.
import { parseArgs } from "node:util";
import {
  BaseError, createWalletClient, encodeFunctionData, getAddress, http, keccak256, parseAbi, parseEther, toHex,
  type Hex,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import { packetToBytes } from "viem/ens";
import { networkClient, universalResolver } from "./ens.ts";
import { resolverRole } from "./ens-v2.ts";
import { setEnvValues, storeGeneratedSecrets } from "./env-file.ts";

const resolverAbi = parseAbi([
  "function setText(bytes name, string key, string value)",
  // The resolver blocks plain grantRoles; a grant names an example setter call, and the role is scoped to that record key.
  "function grantSetterRoles(bytes setter, address account) returns (bool)",
  "function roles(uint256 resource, address account) view returns (uint256)",
]);
const priceKey = "eth.clade.price";
const etherscan = (hash: Hex) => `https://sepolia.etherscan.io/tx/${hash}`;
const textResource = (key: string) => BigInt(keccak256(toHex(key)));

async function reverts(call: () => Promise<unknown>) {
  try { await call(); return undefined; } catch (error) {
    return error instanceof BaseError ? error.shortMessage : "reverted";
  }
}

async function delegate() {
  const { positionals, values } = parseArgs({ args: process.argv.slice(2), allowPositionals: true, options: { send: { type: "boolean" } } });
  const [label, extra] = positionals;
  if (!label || extra || !/^(quant|forge)$/.test(label)) throw new Error("Usage: pnpm ens:delegate quant|forge [--send]");
  const root = process.env.CLADE_ENS_ROOT;
  const resolverValue = process.env[label === "quant" ? "CLADE_ENS_QUANT_RESOLVER" : "CLADE_ENS_FORGE_RESOLVER"];
  const otherValue = process.env[label === "quant" ? "CLADE_ENS_FORGE_RESOLVER" : "CLADE_ENS_QUANT_RESOLVER"];
  const adminKey = process.env.CLADE_SEPOLIA_PRIVATE_KEY?.trim();
  if (!root || !resolverValue || !otherValue || !adminKey) throw new Error("Run pnpm ens:setup first (needs CLADE_ENS_ROOT, both resolvers and CLADE_SEPOLIA_PRIVATE_KEY)");
  const resolver = getAddress(resolverValue);
  const other = getAddress(otherValue);
  const name = `${label}.${root}`;
  const dnsName = toHex(packetToBytes(name));
  const otherName = toHex(packetToBytes(`${label === "quant" ? "forge" : "quant"}.${root}`));

  const client = networkClient();
  if (await client.getChainId() !== sepolia.id) throw new Error("CLADE_SEPOLIA_RPC must be Sepolia");
  // Only the record value this agent already publishes, so the proof write changes nothing a buyer relies on.
  const currentPrice = await client.getEnsText({ name, key: priceKey, universalResolverAddress: universalResolver });
  if (!currentPrice || !/^[1-9]\d{0,17}$/.test(currentPrice)) throw new Error(`${name} has no valid ${priceKey} record`);
  if (!values.send) {
    console.log(JSON.stringify({ name, resolver, grant: { resource: priceKey, role: "ROLE_SET_TEXT" }, fundEth: "0.01", currentPrice }, null, 2));
    return;
  }

  const admin = privateKeyToAccount(adminKey as Hex);
  const adminWallet = createWalletClient({ chain: sepolia, account: admin, transport: http(process.env.CLADE_SEPOLIA_RPC, { timeout: 15_000 }) });
  // Reuse this agent's delegate if an earlier run already created it; otherwise create and store one first,
  // so a later failure never loses a funded wallet.
  const existing = process.env.CLADE_ENS_PRICE_DELEGATES?.trim()
    ? (JSON.parse(process.env.CLADE_ENS_PRICE_DELEGATES) as { label: string; resolver: string; privateKey: Hex }[]) : [];
  if (existing.length && !existing.some((entry) => entry.label === label)) throw new Error("CLADE_ENS_PRICE_DELEGATES holds another agent's delegate");
  const found = existing.find((entry) => entry.label === label);
  if (found && getAddress(found.resolver) !== resolver) throw new Error("Stored delegate points at a different resolver");
  const delegateKey = found?.privateKey ?? generatePrivateKey();
  if (!found) await storeGeneratedSecrets({ CLADE_ENS_PRICE_DELEGATES: JSON.stringify([{ label, resolver, privateKey: delegateKey }]) });
  const delegateAccount = privateKeyToAccount(delegateKey);
  const proof: Record<string, unknown> = { name, resolver, delegate: delegateAccount.address };

  if (await client.getBalance({ address: delegateAccount.address }) < parseEther("0.005")) {
    const fund = await adminWallet.sendTransaction({ to: delegateAccount.address, value: parseEther("0.01") });
    await client.waitForTransactionReceipt({ hash: fund });
    proof.funding = etherscan(fund);
  } else proof.funding = "already funded by an earlier run";

  const { request: grantRequest } = await client.simulateContract({
    account: admin, address: resolver, abi: resolverAbi, functionName: "grantSetterRoles",
    args: [encodeFunctionData({ abi: resolverAbi, functionName: "setText", args: [dnsName, priceKey, ""] }), delegateAccount.address],
  });
  const grant = await adminWallet.writeContract(grantRequest);
  if ((await client.waitForTransactionReceipt({ hash: grant })).status !== "success") throw new Error(`Grant reverted: ${etherscan(grant)}`);
  proof.grant = etherscan(grant);
  proof.delegateRoleOnPriceKey = String(await client.readContract({ address: resolver, abi: resolverAbi, functionName: "roles", args: [textResource(priceKey), delegateAccount.address] }));
  if (BigInt(proof.delegateRoleOnPriceKey as string) !== resolverRole.setText) throw new Error("Delegate role is not exactly ROLE_SET_TEXT on the price key");

  const delegateWallet = createWalletClient({ chain: sepolia, account: delegateAccount, transport: http(process.env.CLADE_SEPOLIA_RPC, { timeout: 15_000 }) });
  const { request: priceRequest } = await client.simulateContract({
    account: delegateAccount, address: resolver, abi: resolverAbi, functionName: "setText", args: [dnsName, priceKey, currentPrice],
  });
  const write = await delegateWallet.writeContract(priceRequest);
  if ((await client.waitForTransactionReceipt({ hash: write })).status !== "success") throw new Error(`Delegate price write reverted: ${etherscan(write)}`);
  proof.allowedPriceWrite = { tx: etherscan(write), key: priceKey, value: currentPrice };

  // Both forbidden writes are checked with eth_call from the delegate: the resolver must reject them.
  proof.forbiddenEndpointWrite = await reverts(() => client.simulateContract({
    account: delegateAccount, address: resolver, abi: resolverAbi, functionName: "setText",
    args: [dnsName, "agent-endpoint[x402]", "https://attacker.example/pay"],
  })) ?? "NOT REJECTED";
  proof.forbiddenOtherAgentWrite = await reverts(() => client.simulateContract({
    account: delegateAccount, address: other, abi: resolverAbi, functionName: "setText", args: [otherName, priceKey, "1"],
  })) ?? "NOT REJECTED";
  proof.forbiddenCalldata = encodeFunctionData({ abi: resolverAbi, functionName: "setText", args: [dnsName, "agent-endpoint[x402]", "https://attacker.example/pay"] });
  if (proof.forbiddenEndpointWrite === "NOT REJECTED" || proof.forbiddenOtherAgentWrite === "NOT REJECTED") {
    throw new Error(`The delegate is broader than intended: ${JSON.stringify(proof)}`);
  }
  await setEnvValues({ CLADE_ENS_PRICE_MAX_FEE_WEI: "1000000000000000" });
  console.log(JSON.stringify(proof, null, 2));
  console.log("Updated .env: CLADE_ENS_PRICE_DELEGATES (key, not printed) and CLADE_ENS_PRICE_MAX_FEE_WEI");
}

try {
  await delegate();
} catch (error) {
  console.error(error instanceof BaseError ? error.shortMessage : error instanceof Error ? error.message : "ENS delegate setup failed");
  process.exitCode = 1;
}
