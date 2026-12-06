// pnpm governance:setup [--send]
//
// Builds Clade's Bloxchain governed account on Sepolia from the official BasicFactory, so new agent ENS names can
// only be registered through a time-locked, role-checked request:
// 1. Generates (or reuses) four helper wallets: broadcaster, recovery, requester and approver. Their keys are stored
//    in .env (CLADE_BLOX_REQUESTER_KEY, CLADE_BLOX_HELPER_KEYS) and never printed.
// 2. Mints a BasicAccount clone owned by the namespace wallet (CLADE_SEPOLIA_PRIVATE_KEY), with a 1 day time lock.
// 3. Guard batch (owner-signed meta-transaction, sent by the broadcaster): registers exactly one external function,
//    UserRegistry.register, and allowlists exactly one target for it, CLADE_ENS_USER_REGISTRY.
// 4. Role batch: CLADE_REQUESTER may only request register (EXECUTE_TIME_DELAY_REQUEST); CLADE_APPROVER may only
//    approve it after the time lock (EXECUTE_TIME_DELAY_APPROVE). Neither gets meta-transaction rights, so the time
//    lock cannot be skipped.
// 5. Gives the governed account ROLE_REGISTRAR on the Clade UserRegistry, so a completed request can register.
// Every step is skipped when the chain already shows it done. Writes CLADE_BLOX_ACCOUNT, CLADE_BLOX_REQUESTER,
// CLADE_BLOX_APPROVER and CLADE_BLOX_OPERATION_TYPE.
import official from "@bloxchain/contracts/official-deployed-addresses.json" with { type: "json" };
import {
  BasicFactory, GuardController, GUARD_CONTROLLER_FUNCTION_SELECTORS, GUARD_CONTROLLER_OPERATION_TYPES, GuardConfigActionType,
  MetaTransactionSigner, RoleConfigActionType, RuntimeRBAC, RUNTIME_RBAC_FUNCTION_SELECTORS, RUNTIME_RBAC_OPERATION_TYPES, TxAction,
  basicFactorySendGasLimit, createBitmapFromActions, encodeAddFunctionToRole, encodeAddTargetToWhitelist, encodeAddWallet,
  encodeCreateRole, encodeRegisterFunction, getOfficialAddress, getOfficialBasicMint, guardConfigBatchExecutionParams,
  resolveOfficialNetwork, roleConfigBatchExecutionParams, type MetaTransaction,
} from "@bloxchain/sdk";
import {
  BaseError, createPublicClient, createWalletClient, getAddress, http, keccak256, parseAbi, parseEther, toFunctionSelector, toHex,
  type Address, type Hex,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import { registryRole } from "./ens-v2.ts";
import { setEnvValues, storeGeneratedSecrets } from "./env-file.ts";

export const registerSignature = "register(string,address,address,address,uint256,uint64)";
export const registerOperation = "CLADE_ENS_REGISTER";
const registerSelector = toFunctionSelector(registerSignature);
const timeLockSeconds = 86_400n; // BasicAccount minimum: 1 day
// The account catches a failed inner batch, so a gas estimate can come out too low for the batch itself to succeed.
// Config batches are sent with a fixed, generous limit (Sepolia fees are tiny) and the inner result is asserted.
const batchGas = 15_000_000n;
const roleHash = (name: string) => keccak256(toHex(name));
const registryAdminAbi = parseAbi([
  "function grantRootRoles(uint256 roleBitmap, address account) returns (uint256)",
  "function hasRootRoles(uint256 roleBitmap, address account) view returns (bool)",
]);
const etherscan = (hash: Hex) => `https://sepolia.etherscan.io/tx/${hash}`;

type Helpers = { broadcaster: Hex; recovery: Hex; approver: Hex };

async function wallets() {
  const stored = process.env.CLADE_BLOX_HELPER_KEYS?.trim();
  const helpers: Helpers = stored ? JSON.parse(stored) : { broadcaster: generatePrivateKey(), recovery: generatePrivateKey(), approver: generatePrivateKey() };
  const requesterKey = (process.env.CLADE_BLOX_REQUESTER_KEY?.trim() || generatePrivateKey()) as Hex;
  // Keys are written before anything is funded, so a later failure never strands test ETH.
  await storeGeneratedSecrets({ CLADE_BLOX_HELPER_KEYS: JSON.stringify(helpers), CLADE_BLOX_REQUESTER_KEY: requesterKey });
  return {
    broadcaster: privateKeyToAccount(helpers.broadcaster), recovery: privateKeyToAccount(helpers.recovery),
    approver: privateKeyToAccount(helpers.approver), requester: privateKeyToAccount(requesterKey),
  };
}

async function setup() {
  const [option, extra] = process.argv.slice(2);
  if ((option && option !== "--send") || extra) throw new Error("Usage: pnpm governance:setup [--send]");
  const ownerKey = process.env.CLADE_SEPOLIA_PRIVATE_KEY?.trim();
  const registryValue = process.env.CLADE_ENS_USER_REGISTRY;
  if (!ownerKey || !registryValue) throw new Error("Run pnpm ens:setup first (needs CLADE_SEPOLIA_PRIVATE_KEY and CLADE_ENS_USER_REGISTRY)");
  const registry = getAddress(registryValue);
  const owner = privateKeyToAccount(ownerKey as Hex);
  const transport = http(process.env.CLADE_SEPOLIA_RPC, { timeout: 20_000 });
  const client = createPublicClient({ chain: sepolia, transport, ccipRead: false });
  if (await client.getChainId() !== sepolia.id) throw new Error("CLADE_SEPOLIA_RPC must be Sepolia");
  const network = resolveOfficialNetwork(official as Parameters<typeof resolveOfficialNetwork>[0], sepolia.id);
  const { factory: factoryAddress } = getOfficialBasicMint(network);
  const guardDefinitions = getOfficialAddress(network, "GuardControllerDefinitions") as Address;
  const rbacDefinitions = getOfficialAddress(network, "RuntimeRBACDefinitions") as Address;
  const ownerWallet = createWalletClient({ chain: sepolia, account: owner, transport });
  const factory = new BasicFactory(client, ownerWallet, factoryAddress, sepolia, basicFactorySendGasLimit(network));
  const account = await factory.predictClone({ deployer: owner.address, initialOwner: owner.address, index: 0n });

  if (option !== "--send") {
    console.log(JSON.stringify({ owner: owner.address, factory: factoryAddress, predictedAccount: account, registry,
      register: { signature: registerSignature, selector: registerSelector, operation: registerOperation }, timeLockSeconds: String(timeLockSeconds) }, null, 2));
    return;
  }

  const { broadcaster, recovery, approver, requester } = await wallets();
  const proof: Record<string, unknown> = { owner: owner.address, account, broadcaster: broadcaster.address, recovery: recovery.address,
    requester: requester.address, approver: approver.address };

  // 1. Mint the governed account (CREATE2, so a rerun finds it at the same address).
  const code = await client.getCode({ address: account });
  if (!code || code === "0x") {
    const minted = await factory.cloneBloxDeterministic(
      { initialOwner: owner.address, broadcaster: broadcaster.address, recovery: recovery.address, timeLockPeriodSec: timeLockSeconds, index: 0n },
      { from: owner.address },
    );
    const receipt = await client.waitForTransactionReceipt({ hash: minted.hash });
    if (receipt.status !== "success") throw new Error(`Mint reverted: ${etherscan(minted.hash)}`);
    proof.mint = etherscan(minted.hash);
  } else proof.mint = "already minted";
  if (!await factory.isClone(account)) throw new Error("The predicted account is not an official BasicFactory clone");
  await setEnvValues({ CLADE_BLOX_ACCOUNT: account, CLADE_BLOX_REQUESTER: requester.address, CLADE_BLOX_APPROVER: approver.address,
    CLADE_BLOX_OPERATION_TYPE: keccak256(toHex(registerOperation)) });

  // 2. Gas for the helper wallets that send transactions.
  const funded: Record<string, string> = {};
  for (const [name, wallet] of [["broadcaster", broadcaster], ["requester", requester], ["approver", approver]] as const) {
    if (await client.getBalance({ address: wallet.address }) >= parseEther("0.002")) continue;
    const hash = await ownerWallet.sendTransaction({ to: wallet.address, value: parseEther("0.005") });
    await client.waitForTransactionReceipt({ hash });
    funded[name] = etherscan(hash);
  }
  proof.funding = Object.keys(funded).length ? funded : "already funded";

  const signer = new MetaTransactionSigner(client, ownerWallet, account, sepolia);
  const broadcasterWallet = createWalletClient({ chain: sepolia, account: broadcaster, transport });
  const ownerReader = new GuardController(client, ownerWallet, account, sepolia, owner.address);
  // An owner-signed meta-transaction, submitted by the broadcaster, for one configuration batch.
  async function ownerSigned(handlerSelector: Hex, operationType: Hex, executionSelector: Hex, executionParams: Hex) {
    const params = await ownerReader.createMetaTxParams(account, handlerSelector, TxAction.SIGN_META_REQUEST_AND_APPROVE, 3600n, 0n, owner.address);
    const unsigned = await ownerReader.generateUnsignedMetaTransactionForNew(
      owner.address, account, 0n, 8_000_000n, operationType, executionSelector, executionParams, params);
    return signer.signMetaTransaction(unsigned, owner.address, ownerKey as Hex) as Promise<MetaTransaction>;
  }

  // 3. Guard batch: one registered function, one allowlisted target.
  const targets = await ownerReader.getFunctionWhitelistTargets(registerSelector).catch(() => [] as Address[]);
  if (!targets.some((target) => getAddress(target) === registry)) {
    const actions = [
      { actionType: GuardConfigActionType.REGISTER_FUNCTION, data: encodeRegisterFunction(client, guardDefinitions, registerSignature, registerOperation,
        [TxAction.EXECUTE_TIME_DELAY_REQUEST, TxAction.EXECUTE_TIME_DELAY_APPROVE, TxAction.EXECUTE_TIME_DELAY_CANCEL]) },
      { actionType: GuardConfigActionType.ADD_TARGET_TO_WHITELIST, data: encodeAddTargetToWhitelist(client, guardDefinitions, registerSelector, registry) },
    ];
    const metaTx = await ownerSigned(GUARD_CONTROLLER_FUNCTION_SELECTORS.GUARD_CONFIG_BATCH_META_SELECTOR,
      GUARD_CONTROLLER_OPERATION_TYPES.CONTROLLER_CONFIG_BATCH, GUARD_CONTROLLER_FUNCTION_SELECTORS.GUARD_CONFIG_BATCH_EXECUTE_SELECTOR,
      guardConfigBatchExecutionParams(client, guardDefinitions, actions));
    const sent = await new GuardController(client, broadcasterWallet, account, sepolia).guardConfigBatchRequestAndApprove(metaTx, { from: broadcaster.address, gas: batchGas });
    await ownerReader.waitForTransactionAndAssertInner(sent);
    proof.guardBatch = etherscan(sent.hash);
  } else proof.guardBatch = "already configured";
  const allowlist = await ownerReader.getFunctionWhitelistTargets(registerSelector);
  if (allowlist.length !== 1 || getAddress(allowlist[0]!) !== registry) throw new Error("register must be allowlisted to exactly the Clade UserRegistry");
  proof.allowlist = { selector: registerSelector, targets: allowlist };

  // 4. Role batch: a requester that can only request, an approver that can only approve.
  const requesterRole = roleHash("CLADE_REQUESTER");
  const approverRole = roleHash("CLADE_APPROVER");
  const rbac = new RuntimeRBAC(client, ownerWallet, account, sepolia, owner.address);
  const hasRole = async (role: Hex, wallet: Address) => (await rbac.getWalletRoles(wallet).catch(() => [] as Hex[])).some((r) => r.toLowerCase() === role.toLowerCase());
  const request = createBitmapFromActions([TxAction.EXECUTE_TIME_DELAY_REQUEST]);
  const approve = createBitmapFromActions([TxAction.EXECUTE_TIME_DELAY_APPROVE]);
  const grant = (role: Hex, functionSelector: Hex, bitmap: number) => ({ actionType: RoleConfigActionType.ADD_FUNCTION_TO_ROLE,
    data: encodeAddFunctionToRole(client, rbacDefinitions, role, { functionSelector, grantedActionsBitmap: bitmap }) });
  // One batch per role keeps each inner execution well inside its gas limit.
  const roleBatches = [
    { name: "CLADE_REQUESTER", role: requesterRole, wallet: requester.address, handler: GUARD_CONTROLLER_FUNCTION_SELECTORS.EXECUTE_WITH_TIMELOCK_SELECTOR, bitmap: request },
    { name: "CLADE_APPROVER", role: approverRole, wallet: approver.address, handler: GUARD_CONTROLLER_FUNCTION_SELECTORS.APPROVE_TIMELOCK_EXECUTION_SELECTOR, bitmap: approve },
  ];
  const roleProof: Record<string, string> = {};
  for (const { name, role, wallet, handler, bitmap } of roleBatches) {
    if (await hasRole(role, wallet)) { roleProof[name] = "already configured"; continue; }
    const actions = [
      { actionType: RoleConfigActionType.CREATE_ROLE, data: encodeCreateRole(client, rbacDefinitions, name, 1n) },
      { actionType: RoleConfigActionType.ADD_WALLET, data: encodeAddWallet(client, rbacDefinitions, role, wallet) },
      grant(role, handler, bitmap),
      grant(role, registerSelector, bitmap),
    ];
    const metaTx = await ownerSigned(RUNTIME_RBAC_FUNCTION_SELECTORS.ROLE_CONFIG_BATCH_META_SELECTOR, RUNTIME_RBAC_OPERATION_TYPES.ROLE_CONFIG_BATCH,
      RUNTIME_RBAC_FUNCTION_SELECTORS.ROLE_CONFIG_BATCH_EXECUTE_SELECTOR, roleConfigBatchExecutionParams(client, rbacDefinitions, actions));
    const sent = await new RuntimeRBAC(client, broadcasterWallet, account, sepolia).roleConfigBatchRequestAndApprove(metaTx, { from: broadcaster.address, gas: batchGas });
    await ownerReader.waitForTransactionAndAssertInner(sent);
    roleProof[name] = etherscan(sent.hash);
  }
  proof.roleBatches = roleProof;
  proof.roles = { CLADE_REQUESTER: requesterRole, CLADE_APPROVER: approverRole };

  // 5. The governed account may register names in the Clade namespace; nothing else is granted.
  if (!await client.readContract({ address: registry, abi: registryAdminAbi, functionName: "hasRootRoles", args: [registryRole.registrar, account] })) {
    const { request } = await client.simulateContract({ account: owner, address: registry, abi: registryAdminAbi, functionName: "grantRootRoles",
      args: [registryRole.registrar, account] });
    const hash = await ownerWallet.writeContract(request);
    if ((await client.waitForTransactionReceipt({ hash })).status !== "success") throw new Error(`Registrar grant reverted: ${etherscan(hash)}`);
    proof.registrarGrant = etherscan(hash);
  } else proof.registrarGrant = "already granted";

  console.log(JSON.stringify(proof, null, 2));
  console.log("Updated .env: CLADE_BLOX_ACCOUNT, CLADE_BLOX_REQUESTER, CLADE_BLOX_APPROVER, CLADE_BLOX_OPERATION_TYPE (helper keys stored, not printed)");
}

try {
  await setup();
} catch (error) {
  console.error(error instanceof BaseError ? error.shortMessage : error instanceof Error ? error.message : "Bloxchain setup failed");
  process.exitCode = 1;
}
