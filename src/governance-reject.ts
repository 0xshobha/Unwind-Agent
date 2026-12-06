// pnpm governance:reject [--send]
//
// Proves what Clade's Bloxchain account refuses. Each attempt below is checked with eth_call from the wallet that
// would send it, and must revert with a Bloxchain error. With --send, the first attempt (the requester trying to
// point the governed register call at the .eth registry instead of the Clade UserRegistry) is also sent for real
// with a fixed gas limit, so the failed transaction is visible on Etherscan.
import { ALL_ERROR_ABI } from "@bloxchain/sdk";
import {
  BaseError, createPublicClient, createWalletClient, decodeErrorResult, encodeFunctionData, getAddress, http, keccak256, parseAbi,
  sliceHex, toFunctionSelector, toHex, zeroAddress, type Address, type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import { ensV2, registryRole } from "./ens-v2.ts";
import { registrationCall } from "./governance.ts";

const accountAbi = parseAbi([
  "function executeWithTimeLock(address target, uint256 value, bytes4 functionSelector, bytes params, uint256 gasLimit, bytes32 operationType) returns (uint256 txId)",
  "function approveTimeLockExecution(uint256 txId) returns (uint256)",
]);
const grantAbi = parseAbi(["function grantRootRoles(uint256 roleBitmap, address account) returns (uint256)"]);

function errorName(error: unknown) {
  let data: Hex | undefined;
  if (error instanceof BaseError) error.walk((cause) => { const value = (cause as { data?: unknown }).data; if (typeof value === "string" && value.startsWith("0x")) data = value as Hex; return false; });
  if (!data || data === "0x") return error instanceof BaseError ? error.shortMessage : "reverted";
  try {
    const decoded = decodeErrorResult({ abi: ALL_ERROR_ABI, data });
    return `${decoded.errorName}(${(decoded.args ?? []).map(String).join(", ")})`;
  } catch { return `reverted ${sliceHex(data, 0, 4)}`; }
}

async function reject() {
  const [option, extra] = process.argv.slice(2);
  if ((option && option !== "--send") || extra) throw new Error("Usage: pnpm governance:reject [--send]");
  const need = (name: string) => { const value = process.env[name]?.trim(); if (!value) throw new Error(`Run pnpm governance:setup first (${name})`); return value; };
  const account = getAddress(need("CLADE_BLOX_ACCOUNT"));
  const registry = getAddress(need("CLADE_ENS_USER_REGISTRY"));
  const resolver = getAddress(need("CLADE_ENS_QUANT_RESOLVER"));
  const operation = need("CLADE_BLOX_OPERATION_TYPE") as Hex;
  const requester = privateKeyToAccount(need("CLADE_BLOX_REQUESTER_KEY") as Hex);
  const helpers = JSON.parse(need("CLADE_BLOX_HELPER_KEYS")) as { broadcaster: Hex; approver: Hex };
  const broadcaster = privateKeyToAccount(helpers.broadcaster);
  const approver = privateKeyToAccount(helpers.approver);
  const owner = privateKeyToAccount(need("CLADE_SEPOLIA_PRIVATE_KEY") as Hex).address;
  const pendingId = BigInt(process.env.CLADE_BLOX_PENDING_REQUEST ?? "0");
  const transport = http(process.env.CLADE_SEPOLIA_RPC, { timeout: 20_000 });
  const client = createPublicClient({ chain: sepolia, transport, ccipRead: false });
  const now = (await client.getBlock()).timestamp;
  const call = registrationCall("attacker", requester.address, resolver, now);
  const request = (target: Address, selector: Hex, params: Hex) => encodeFunctionData({ abi: accountAbi, functionName: "executeWithTimeLock",
    args: [target, 0n, selector, params, 400_000n, operation] });
  const grantData = encodeFunctionData({ abi: grantAbi, functionName: "grantRootRoles", args: [registryRole.registrar, requester.address] });

  const attempts: { name: string; from: Address; data: Hex }[] = [
    { name: "requester sends register to a target that is not allowlisted (the .eth registry)", from: requester.address,
      data: request(ensV2.ethRegistry, call.selector, call.parameters) },
    { name: "requester calls a function that is not registered (UserRegistry.grantRootRoles to itself)", from: requester.address,
      data: request(registry, toFunctionSelector(grantAbi[0]), sliceHex(grantData, 4)) },
    { name: "a wallet without the requester role (the broadcaster) requests register", from: broadcaster.address,
      data: request(registry, call.selector, call.parameters) },
  ];
  if (pendingId > 0n) {
    attempts.push(
      { name: `requester tries to approve its own request #${pendingId}`, from: requester.address,
        data: encodeFunctionData({ abi: accountAbi, functionName: "approveTimeLockExecution", args: [pendingId] }) },
      { name: `approver tries to approve request #${pendingId} before the 1 day time lock`, from: approver.address,
        data: encodeFunctionData({ abi: accountAbi, functionName: "approveTimeLockExecution", args: [pendingId] }) },
    );
  }

  const results: Record<string, string>[] = [];
  for (const attempt of attempts) {
    try {
      await client.call({ account: attempt.from, to: account, data: attempt.data });
      throw new Error(`NOT REJECTED: ${attempt.name}`);
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("NOT REJECTED")) throw error;
      results.push({ attempt: attempt.name, from: attempt.from, rejectedWith: errorName(error) });
    }
  }

  const proof: Record<string, unknown> = { account, allowlistedTarget: registry, owner, rejected: results };
  if (option === "--send") {
    const wallet = createWalletClient({ chain: sepolia, account: requester, transport });
    // A fixed gas limit skips the client-side estimate, so the transaction is mined and reverts on chain.
    const hash = await wallet.sendTransaction({ to: account, data: attempts[0]!.data, gas: 500_000n });
    const receipt = await client.waitForTransactionReceipt({ hash });
    if (receipt.status !== "reverted") throw new Error(`The hijack attempt did not revert: https://sepolia.etherscan.io/tx/${hash}`);
    proof.onChainRejection = { attempt: attempts[0]!.name, status: receipt.status, tx: `https://sepolia.etherscan.io/tx/${hash}` };
  }
  // The attacker name must not exist after any of this.
  const attackerOwner = await client.readContract({ address: registry, abi: parseAbi(["function findOwner(string label) view returns (address)"]),
    functionName: "findOwner", args: ["attacker"] }).catch(() => zeroAddress);
  proof.attackerNameOwner = attackerOwner;
  proof.operationType = { value: operation, isKeccakOf: "CLADE_ENS_REGISTER", matches: operation.toLowerCase() === keccak256(toHex("CLADE_ENS_REGISTER")) };
  console.log(JSON.stringify(proof, null, 2));
}

try {
  await reject();
} catch (error) {
  console.error(error instanceof BaseError ? error.shortMessage : error instanceof Error ? error.message : "Bloxchain rejection proof failed");
  process.exitCode = 1;
}
