import { pathToFileURL } from "node:url";
import official from "@bloxchain/contracts/official-deployed-addresses.json" with { type: "json" };
import { BasicFactory, GuardController, SecureOwnable, getOfficialBasicMint, resolveOfficialNetwork, TxStatus, type TxRecord } from "@bloxchain/sdk";
import { concatHex, createPublicClient, createWalletClient, decodeFunctionData, decodeFunctionResult, encodeFunctionData, getAddress, http, isHash, isHex, parseAbi, parseEventLogs, size, sliceHex, toFunctionSelector, zeroAddress, type Address, type Hex, type Transaction, type TransactionReceipt } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";

const registryAbi = parseAbi([
  "function register(string label, address owner, address registry, address resolver, uint256 roleBitmap, uint64 expiry) returns (uint256)",
  "function findOwner(string label) view returns (address)",
  "function getResolver(string label) view returns (address)",
]);

const executionAbi = parseAbi([
  "function executeWithTimeLock(address target, uint256 value, bytes4 functionSelector, bytes params, uint256 gasLimit, bytes32 operationType) returns (uint256 txId)",
  "function approveTimeLockExecution(uint256 txId) returns (uint256)",
]);

const lifecycleAbi = parseAbi([
  "event TransactionEvent(uint256 indexed txId, bytes4 indexed functionHash, uint8 status, address indexed requester, address target, bytes32 operationType, bytes32 resultHash)",
]);
// EngineBlox emits TransactionEvent with functionHash = the governed execution selector (UserRegistry.register),
// not the GuardController handler, for both the PENDING request and the COMPLETED approval (seen on Sepolia).
const governedSelector = toFunctionSelector("register(string,address,address,address,uint256,uint64)");
type GovernancePolicy = { account: Address; requester: Address; registry: Address; operationType: Hex };
type ExecutionReceipt = Pick<TransactionReceipt, "status" | "logs">;

export function governedReceiptId(receipt: ExecutionReceipt, policy: GovernancePolicy, expected?: { id: bigint; resultHash: Hex }) {
  const [match, extra] = parseEventLogs({ abi: lifecycleAbi, eventName: "TransactionEvent",
    logs: receipt.logs.filter((log) => getAddress(log.address) === policy.account),
  }).filter(({ args }) =>
    args.functionHash === governedSelector &&
    args.status === (expected ? TxStatus.COMPLETED : TxStatus.PENDING) &&
    getAddress(args.requester) === policy.requester && getAddress(args.target) === policy.registry &&
    args.operationType.toLowerCase() === policy.operationType.toLowerCase() &&
    (!expected || (args.txId === expected.id && args.resultHash === expected.resultHash)));
  if (receipt.status !== "success" || !match || extra || match.args.txId === 0n) {
    throw new Error("The receipt does not prove one matching Bloxchain lifecycle event");
  }
  return match.args.txId;
}

function reviewedCall(transaction: Pick<Transaction, "to" | "from" | "value" | "input">,
  policy: GovernancePolicy, sender: Address) {
  if (!transaction.to || getAddress(transaction.to) !== policy.account || getAddress(transaction.from) !== sender || transaction.value !== 0n) {
    throw new Error("Bloxchain transaction sender, account, or attached value differs from the approved policy");
  }
  return decodeFunctionData({ abi: executionAbi, data: transaction.input });
}

const registrationSelector = toFunctionSelector(registryAbi[0]);
const registrationLifetime = 30n * 24n * 60n * 60n;
const registrationGas = 400_000n;

export function registrationCall(label: string, owner: Address, resolver: Address, chainTime: bigint) {
  if (!/^[a-z][a-z0-9-]{0,30}$/.test(label)) throw new Error("Use a lowercase agent label");
  if (owner === zeroAddress || resolver === zeroAddress || chainTime <= 0n) throw new Error("Use active owner and resolver addresses");
  const expiry = chainTime + registrationLifetime;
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

export async function simulateEnsRegistration(
  call: (input: { account: Address; to: Address; data: Hex }) => Promise<{ data?: Hex }>,
  account: Address, registry: Address, parameters: Hex,
) {
  try {
    const { data } = await call({ account, to: registry, data: concatHex([registrationSelector, parameters]) });
    if (!data || decodeFunctionResult({ abi: registryAbi, functionName: "register", data }) === 0n) {
      throw new Error("ENS registry did not return a subname token ID");
    }
  } catch (cause) {
    throw new Error("The configured ENS registry did not accept the registration from the Bloxchain account", { cause });
  }
}

export function inspectRegistration(record: TxRecord, expected: {
  id: bigint; label: string; owner: Address; resolver: Address; registry: Address; requester: Address; operation: Hex;
}, chainTime: bigint) {
  const { params, payment, status } = record;
  if (record.txId !== expected.id || getAddress(params.requester) !== expected.requester ||
      getAddress(params.target) !== expected.registry || params.executionSelector !== registrationSelector ||
      params.operationType.toLowerCase() !== expected.operation.toLowerCase() || params.value !== 0n ||
      params.gasLimit !== registrationGas || payment.nativeTokenAmount !== 0n || payment.erc20TokenAmount !== 0n) {
    throw new Error("Bloxchain request does not match the zero-value Clade registration policy");
  }
  const decoded = decodeFunctionData({ abi: registryAbi, data: concatHex([params.executionSelector, params.executionParams]) });
  if (decoded.functionName !== "register") throw new Error("Unexpected registration selector");
  const expiry = decoded.args[5];
  const exact = registrationCall(expected.label, expected.owner, expected.resolver, expiry - registrationLifetime);
  if (exact.parameters !== params.executionParams || expiry > chainTime + registrationLifetime) {
    throw new Error("Bloxchain request does not match the reviewed name, owner, resolver, or expiry");
  }
  if (status === TxStatus.COMPLETED) return { state: "completed", expiry } as const;
  if (status !== TxStatus.PENDING) throw new Error("Bloxchain request is neither pending nor completed");
  if (expiry <= chainTime || expiry <= record.releaseTime) throw new Error("ENS registration expires before approval can succeed");
  return { state: chainTime < record.releaseTime ? "held" : "ready", expiry } as const;
}

export async function pendingRegistration(
  controller: Pick<GuardController, "getPendingTransactions" | "getTransaction">,
  expected: Omit<Parameters<typeof inspectRegistration>[1], "id">, chainTime: bigint,
) {
  let matching: { requestId: bigint; releaseTime: bigint; expiry: bigint; state: "held" | "ready" } | undefined;
  for (const id of await controller.getPendingTransactions()) {
    const record = await controller.getTransaction(id);
    const { params } = record;
    if (record.status !== TxStatus.PENDING || getAddress(params.target) !== expected.registry ||
        params.executionSelector !== registrationSelector) continue;
    const decoded = decodeFunctionData({ abi: registryAbi, data: concatHex([registrationSelector, params.executionParams]) });
    if (decoded.functionName !== "register" || decoded.args[0] !== expected.label || decoded.args[5] <= chainTime) continue;
    if (matching) throw new Error("Multiple pending Bloxchain requests already claim this ENS label");
    let inspected;
    try {
      inspected = inspectRegistration(record, { ...expected, id }, chainTime);
    } catch (cause) {
      throw new Error(`Pending Bloxchain request #${id} already claims this ENS label with different terms`, { cause });
    }
    if (inspected.state !== "completed") matching = { requestId: id, releaseTime: record.releaseTime, ...inspected };
  }
  return matching;
}

function setting(name: string) {
  const value = process.env[name];
  if (!value) throw new Error(`Set ${name} for governed Clade registrations`);
  return value;
}

async function governanceContext() {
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
  if (!await factory.isClone(account)) throw new Error("Governed account is not an official Sepolia BasicFactory clone");
  return { account, requester, registry, operationType, url, client, controller };
}

async function register(args: string[]) {
  const [label, owner, resolver, option, extra] = args;
  if (!label || !owner || !resolver || (option && option !== "--send") || extra) {
    throw new Error("Usage: pnpm governance:register <agent label> <owner address> <ENS resolver address> [--send]");
  }
  const { account, requester, registry, operationType, url, client, controller } = await governanceContext();
  const [block, resolverCode, registryCode, delay] = await Promise.all([
    client.getBlock(), client.getCode({ address: getAddress(resolver) }), client.getCode({ address: registry }),
    new SecureOwnable(client, undefined, account, sepolia).getTimeLockPeriodSec(),
  ]);
  if (!resolverCode || resolverCode === "0x" || !registryCode || registryCode === "0x") {
    throw new Error("Deploy the ENS registry and permissioned resolver first");
  }
  if (delay >= registrationLifetime) throw new Error("The Bloxchain release time must precede the ENS registration expiry");
  const ownerAddress = getAddress(owner);
  const resolverAddress = getAddress(resolver);
  const call = registrationCall(label, ownerAddress, resolverAddress, block.timestamp);
  assertRegistryWhitelist(await controller.getFunctionWhitelistTargets(call.selector), registry);
  const pending = await pendingRegistration(controller, {
    label, owner: ownerAddress, resolver: resolverAddress, registry, requester, operation: operationType,
  }, block.timestamp);
  if (pending) {
    console.log(JSON.stringify({
      chainId: sepolia.id, account, registry, label, owner: ownerAddress, resolver: resolverAddress,
      requestId: String(pending.requestId), releaseTime: String(pending.releaseTime),
      expiry: String(pending.expiry), state: pending.state,
    }, null, 2));
    return;
  }
  await simulateEnsRegistration(client.call, account, registry, call.parameters);

  const execution = [registry, 0n, call.selector, call.parameters, registrationGas, operationType] as const;
  const simulation = await client.simulateContract({
    account: requester, address: account, abi: executionAbi, functionName: "executeWithTimeLock", args: execution,
  });

  if (option !== "--send") {
    console.log(JSON.stringify({
      chainId: sepolia.id, sender: requester, to: account, registry,
      expiry: String(call.expiry), simulatedRequestId: String(simulation.result),
      data: encodeFunctionData({ abi: executionAbi, functionName: "executeWithTimeLock", args: execution }),
    }, null, 2));
    return;
  }
  const privateKey = setting("CLADE_BLOX_REQUESTER_KEY");
  if (!isHex(privateKey) || size(privateKey) !== 32) throw new Error("Invalid Bloxchain requester key");
  const signer = privateKeyToAccount(privateKey as Hex);
  if (signer.address !== requester) throw new Error("Signer must match the requester used in simulation");
  const wallet = createWalletClient({ account: signer, chain: sepolia, transport: http(url, { timeout: 8000 }) });
  const hash = await wallet.writeContract({ ...simulation.request, account: signer });
  console.log(JSON.stringify({ hash, state: "submitted" }));
  await client.waitForTransactionReceipt({ hash, timeout: 60_000 });
  console.log(JSON.stringify(await registrationProof(hash, label, ownerAddress, resolverAddress, undefined, {
    account, requester, registry, operationType, client, controller,
  }), null, 2));
}

type ProofContext = Omit<Awaited<ReturnType<typeof governanceContext>>, "url">;

async function assertCurrentRegistration(client: ProofContext["client"], registry: Address, label: string,
  owner: Address, resolver: Address) {
  const [currentOwner, currentResolver] = await Promise.all([
    client.readContract({ address: registry, abi: registryAbi, functionName: "findOwner", args: [label] }),
    client.readContract({ address: registry, abi: registryAbi, functionName: "getResolver", args: [label] }),
  ]);
  if (getAddress(currentOwner) !== owner || getAddress(currentResolver) !== resolver) {
    throw new Error("Bloxchain completed the request but the current ENS owner or resolver does not match");
  }
}


async function registrationProof(hash: Hex, label: string, owner: Address, resolver: Address, approval: Hex | undefined,
  policy: ProofContext) {
  const { client, controller, account, requester, registry, operationType } = policy;
  const [receipt, transaction, tip] = await Promise.all([
    client.getTransactionReceipt({ hash }), client.getTransaction({ hash }), client.getBlock(),
  ]);
  const id = governedReceiptId(receipt, policy);
  const record = await controller.getTransaction(id);
  const inspected = inspectRegistration(record, { id, label, owner, resolver, registry, requester, operation: operationType }, tip.timestamp);
  const request = reviewedCall(transaction, policy, requester);
  const params = record.params;
  if (request.functionName !== "executeWithTimeLock" || getAddress(request.args[0]) !== registry ||
      request.args[1] !== params.value || request.args[2] !== params.executionSelector ||
      request.args[3] !== params.executionParams || request.args[4] !== params.gasLimit ||
      request.args[5].toLowerCase() !== operationType.toLowerCase()) {
    throw new Error("The mined request calldata differs from the stored registration");
  }

  const details = { chainId: sepolia.id, account, registry, label, owner, resolver, requestId: String(id),
    releaseTime: String(record.releaseTime), state: inspected.state, requestHash: hash,
    requestExplorer: `https://sepolia.etherscan.io/tx/${hash}`,
  };
  if (inspected.state === "completed") await assertCurrentRegistration(client, registry, label, owner, resolver);
  if (!approval) return details;
  if (inspected.state !== "completed") throw new Error("Bloxchain has not executed the registration");
  const [approvalReceipt, approvalTx] = await Promise.all([
    client.getTransactionReceipt({ hash: approval }), client.getTransaction({ hash: approval }),
  ]);
  const sender = getAddress(setting("CLADE_BLOX_APPROVER"));
  if (sender === requester || sender === zeroAddress) throw new Error("Use a verified approver separate from the requester");
  governedReceiptId(approvalReceipt, policy, { id, resultHash: record.resultHash });
  const executed = reviewedCall(approvalTx, policy, sender);
  const block = await client.getBlock({ blockNumber: approvalReceipt.blockNumber });
  if (executed.functionName !== "approveTimeLockExecution" || executed.args[0] !== id ||
      block.timestamp < record.releaseTime || block.timestamp >= inspected.expiry) {
    throw new Error("The approval or resulting ENS registry state does not match the reviewed registration");
  }
  return { ...details, approvalHash: approval, approvalExplorer: `https://sepolia.etherscan.io/tx/${approval}`,
    approvalTime: String(block.timestamp) };
}

async function verify(args: string[]) {
  const [hash, label, owner, resolver, approval, extra] = args;
  if (!hash || !isHex(hash) || !isHash(hash) || !label || !owner || !resolver || extra ||
      (approval && (!isHex(approval) || !isHash(approval)))) {
    throw new Error("Usage: pnpm governance:verify <request-hash> <agent-label> <owner> <resolver> [approval-hash]");
  }
  console.log(JSON.stringify(await registrationProof(hash, label, getAddress(owner), getAddress(resolver),
    approval as Hex | undefined, await governanceContext()), null, 2));
}

async function approve(args: string[]) {
  const [requestId, label, ownerRaw, resolverRaw, extra] = args;
  if (!requestId || !/^[1-9]\d{0,77}$/.test(requestId) || !label || !ownerRaw || !resolverRaw || extra) {
    throw new Error("Usage: pnpm governance:approve <request-id> <agent-label> <owner-address> <resolver-address>");
  }
  const id = BigInt(requestId);
  const owner = getAddress(ownerRaw);
  const resolver = getAddress(resolverRaw);
  const { account, requester, registry, operationType, client, controller } = await governanceContext();
  const [record, block] = await Promise.all([controller.getTransaction(id), client.getBlock()]);
  const inspected = inspectRegistration(record, { id, label, owner, resolver, registry, requester, operation: operationType }, block.timestamp);
  const details = { chainId: sepolia.id, account, registry, requestId, label, owner, resolver,
    releaseTime: String(record.releaseTime), expiry: String(inspected.expiry) };

  if (inspected.state === "completed") {
    await assertCurrentRegistration(client, registry, label, owner, resolver);
    console.log(JSON.stringify({ ...details, state: "completed" }, null, 2));
    return;
  }
  assertRegistryWhitelist(await controller.getFunctionWhitelistTargets(registrationSelector), registry);
  if (inspected.state === "held") {
    console.log(JSON.stringify({ ...details, state: "held" }, null, 2));
    return;
  }

  const sender = getAddress(setting("CLADE_BLOX_APPROVER"));
  if (sender === requester || sender === zeroAddress) throw new Error("Use an approver wallet separate from the requester");
  // The outer approval can return an ID even when the target call fails.
  await simulateEnsRegistration(client.call, account, registry, record.params.executionParams);
  const execution = [id] as const;
  const simulation = await client.simulateContract({
    account: sender, address: account, abi: executionAbi, functionName: "approveTimeLockExecution", args: execution,
  });
  if (simulation.result !== id) throw new Error("Approval simulated a different Bloxchain request");
  console.log(JSON.stringify({ ...details, state: "ready", sender, to: account, value: "0",
    data: encodeFunctionData({ abi: executionAbi, functionName: "approveTimeLockExecution", args: execution }),
  }, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const args = process.argv.slice(2);
    if (args[0] === "--approve") await approve(args.slice(1));
    else if (args[0] === "--verify") await verify(args.slice(1));
    else await register(args);
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Bloxchain request failed");
    process.exitCode = 1;
  }
}
