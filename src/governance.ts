import { pathToFileURL } from "node:url";
import official from "@bloxchain/contracts/official-deployed-addresses.json" with { type: "json" };
import { BasicFactory, GuardController, getOfficialBasicMint, resolveOfficialNetwork, TxStatus } from "@bloxchain/sdk";
import { createPublicClient, createWalletClient, encodeFunctionData, getAddress, http, isHex, parseAbi, size, sliceHex, zeroAddress, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";

const registryAbi = parseAbi([
  "function register(string label, address owner, address registry, address resolver, uint256 roleBitmap, uint64 expiry) returns (uint256)",
]);

const executionAbi = parseAbi([
  "function executeWithTimeLock(address target, uint256 value, bytes4 functionSelector, bytes params, uint256 gasLimit, bytes32 operationType) returns (uint256 txId)",
]);

export function registrationCall(label: string, owner: Address, resolver: Address, chainTime: bigint) {
  if (!/^[a-z][a-z0-9-]{0,30}$/.test(label)) throw new Error("Use a lowercase agent label");
  if (owner === zeroAddress || resolver === zeroAddress || chainTime <= 0n) throw new Error("Use active owner and resolver addresses");
  const expiry = chainTime + 30n * 24n * 60n * 60n;
  const data = encodeFunctionData({
    abi: registryAbi, functionName: "register",
    args: [label, owner, zeroAddress, resolver, 0n, expiry],
  });
  return { selector: sliceHex(data, 0, 4), parameters: sliceHex(data, 4), expiry };
}

export function assertRegistryWhitelist(targets: Address[], registry: Address) {
  if (targets.length !== 1 || getAddress(targets[0]!) !== registry) {
    throw new Error("Bloxchain registration must be allowlisted exclusively to the configured Clade registry");
  }
}

function setting(name: string) {
  const value = process.env[name];
  if (!value) throw new Error(`Set ${name} to prepare a governed registration`);
  return value;
}

async function run() {
  const [label, owner, resolver, option] = process.argv.slice(2);
  if (!label || !owner || !resolver || (option && option !== "--send")) {
    throw new Error("Usage: pnpm governance:register <agent label> <owner address> <ENS resolver address> [--send]");
  }
  const account = getAddress(setting("CLADE_BLOX_ACCOUNT"));
  const requester = getAddress(setting("CLADE_BLOX_REQUESTER"));
  const registry = getAddress(setting("CLADE_ENS_USER_REGISTRY"));
  const operationType = setting("CLADE_BLOX_OPERATION_TYPE");
  if (!isHex(operationType) || size(operationType) !== 32) throw new Error("Use the configured bytes32 Bloxchain operation type");

  const network = resolveOfficialNetwork(official as Parameters<typeof resolveOfficialNetwork>[0], sepolia.id);
  const addresses = getOfficialBasicMint(network);
  const url = process.env.CLADE_SEPOLIA_RPC;
  const client = createPublicClient({ chain: sepolia, transport: http(url, { timeout: 8000 }), ccipRead: false });
  if (await client.getChainId() !== sepolia.id) throw new Error("Bloxchain must use a Sepolia RPC");
  const factory = new BasicFactory(client, undefined, addresses.factory, sepolia);
  const controller = new GuardController(client, undefined, account, sepolia, requester);
  const [isClone, block, resolverCode, registryCode] = await Promise.all([
    factory.isClone(account), client.getBlock(),
    client.getCode({ address: getAddress(resolver) }), client.getCode({ address: registry }),
  ]);
  if (!isClone) throw new Error("Governed account is not an official Sepolia BasicFactory clone");
  if (!resolverCode || resolverCode === "0x" || !registryCode || registryCode === "0x") {
    throw new Error("Deploy the ENS registry and permissioned resolver first");
  }
  const call = registrationCall(label, getAddress(owner), getAddress(resolver), block.timestamp);
  assertRegistryWhitelist(await controller.getFunctionWhitelistTargets(call.selector), registry);

  const gasLimit = 400_000n;
  const args = [registry, 0n, call.selector, call.parameters, gasLimit, operationType] as const;
  const simulation = await client.simulateContract({
    account: requester, address: account, abi: executionAbi, functionName: "executeWithTimeLock", args,
  });

  if (option !== "--send") {
    console.log(JSON.stringify({
      chainId: sepolia.id, sender: requester, to: account, registry,
      expiry: String(call.expiry), simulatedRequestId: String(simulation.result),
      data: encodeFunctionData({ abi: executionAbi, functionName: "executeWithTimeLock", args }),
    }, null, 2));
    return;
  }
  const privateKey = setting("CLADE_BLOX_REQUESTER_KEY");
  if (!isHex(privateKey) || size(privateKey) !== 32) throw new Error("Invalid Bloxchain requester key");
  const signer = privateKeyToAccount(privateKey as Hex);
  if (signer.address !== requester) throw new Error("Signer must match the requester used in simulation");
  const wallet = createWalletClient({ account: signer, chain: sepolia, transport: http(url, { timeout: 8000 }) });
  const knownPending = new Set(await controller.getPendingTransactions());
  const hash = await wallet.writeContract({ ...simulation.request, account: signer });
  console.log(JSON.stringify({ hash, state: "submitted" }));
  const receipt = await client.waitForTransactionReceipt({ hash, timeout: 60_000 });
  if (receipt.status !== "success") throw new Error("Governed request reverted");
  const pending = (await controller.getPendingTransactions()).filter((id) => !knownPending.has(id));
  const matches = (await Promise.all(pending.map((id) => controller.getTransaction(id)))).filter(({ params, status }) =>
    status === TxStatus.PENDING && getAddress(params.requester) === requester && getAddress(params.target) === registry &&
    params.executionSelector === call.selector && params.executionParams === call.parameters
  );
  if (matches.length !== 1 || !matches[0]) throw new Error("Request is mined but could not be matched to one pending operation");
  console.log(JSON.stringify({ hash, state: "pending", requestId: String(matches[0].txId), releaseTime: String(matches[0].releaseTime) }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await run();
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Bloxchain request failed");
    process.exitCode = 1;
  }
}
