import assert from "node:assert/strict";
import { test } from "node:test";
import { TxStatus, type TxRecord } from "@bloxchain/sdk";
import { concatHex, decodeAbiParameters, encodeAbiParameters, encodeEventTopics, parseAbi, parseAbiParameters, toFunctionSelector, zeroAddress, zeroHash } from "viem";
import { assertRegistryWhitelist, governedReceiptId, inspectRegistration, pendingRegistration, registrationCall, simulateEnsRegistration } from "../src/governance.ts";

const owner = "0x1111111111111111111111111111111111111111";
const resolver = "0x2222222222222222222222222222222222222222";

test("governance creates a bounded direct subname registration", () => {
  const call = registrationCall("quant-1", owner, resolver, 1000n);
  assert.equal(call.selector, toFunctionSelector("register(string,address,address,address,uint256,uint64)"));
  assert.deepEqual(decodeAbiParameters(
    parseAbiParameters("string, address, address, address, uint256, uint64"), call.parameters,
  ), ["quant-1", owner, zeroAddress, resolver, 0n, 2_593_000n]);
  assert.throws(() => registrationCall("clade.eth", owner, resolver, 1000n));
});

test("governance requires the one configured namespace target", () => {
  assert.doesNotThrow(() => assertRegistryWhitelist([resolver], resolver));
  assert.throws(() => assertRegistryWhitelist([owner], resolver));
  assert.throws(() => assertRegistryWhitelist([resolver, owner], resolver));
});

const operation = `0x${"11".repeat(32)}` as `0x${string}`;
const registry = "0x3333333333333333333333333333333333333333";
const requester = "0x4444444444444444444444444444444444444444";
const expected = { id: 7n, label: "quant-1", owner, resolver, registry, requester, operation };
const call = registrationCall(expected.label, owner, resolver, 1_000n);
const record: TxRecord = {
  txId: expected.id, releaseTime: 1_900n, status: TxStatus.PENDING,
  params: {
    requester, target: registry, value: 0n, gasLimit: 400_000n, operationType: operation,
    executionSelector: call.selector, executionParams: call.parameters,
  },
  message: zeroHash, resultHash: zeroHash,
  payment: { recipient: zeroAddress, nativeTokenAmount: 0n, erc20TokenAddress: zeroAddress, erc20TokenAmount: 0n },
};

test("request preparation reuses a matching pending registration and rejects conflicting terms", async () => {
  const other = registrationCall("quant-other", owner, resolver, 1_000n);
  const records = new Map([
    [7n, record],
    [8n, { ...record, txId: 8n, params: { ...record.params, executionParams: other.parameters } }],
  ]);
  const controller = {
    async getPendingTransactions() { return [...records.keys()]; },
    async getTransaction(id: bigint) { return records.get(id)!; },
  };
  assert.deepEqual(await pendingRegistration(controller, expected, 1_899n), {
    requestId: 7n, releaseTime: 1_900n, expiry: call.expiry, state: "held",
  });
  assert.equal((await pendingRegistration(controller, expected, 1_900n))?.state, "ready");
  await assert.rejects(pendingRegistration(controller, { ...expected, owner: requester }, 1_900n), /request #7 already claims/);
  assert.equal(await pendingRegistration(controller, expected, call.expiry), undefined);
  records.set(9n, { ...record, txId: 9n });
  await assert.rejects(pendingRegistration(controller, expected, 1_900n), /Multiple pending Bloxchain requests/);
});

test("governance requires the exact ENS registry call to succeed as the Bloxchain account", async () => {
  const account = "0x5555555555555555555555555555555555555555";
  await simulateEnsRegistration(async (request) => {
    assert.deepEqual(request, { account, to: registry, data: concatHex([call.selector, call.parameters]) });
    return { data: encodeAbiParameters(parseAbiParameters("uint256"), [42n]) };
  }, account, registry, call.parameters);
  await assert.rejects(simulateEnsRegistration(async () => {
    throw new Error("The registry rejected the registration");
  }, account, registry, call.parameters), /ENS registry did not accept/);
  await assert.rejects(simulateEnsRegistration(
    async () => ({ data: "0x" }), account, registry, call.parameters,
  ), /ENS registry did not accept/);
});

test("governed approvals use the chain release boundary and current Bloxchain status", () => {
  assert.equal(inspectRegistration(record, expected, 1_899n).state, "held");
  assert.equal(inspectRegistration(record, expected, 1_900n).state, "ready");
  assert.equal(inspectRegistration({ ...record, status: TxStatus.COMPLETED }, expected, 1_901n).state, "completed");
  assert.throws(() => inspectRegistration({ ...record, status: TxStatus.CANCELLED }, expected, 1_900n), /neither pending nor completed/);
  assert.throws(() => inspectRegistration(record, expected, call.expiry), /expires before approval/);
  assert.throws(() => inspectRegistration({ ...record, releaseTime: call.expiry }, expected, 1_900n), /expires before approval/);
});

test("governed approval rejects a different subname, owner, resolver, target, or payment", () => {
  assert.throws(() => inspectRegistration(record, { ...expected, label: "quant-2" }, 1_900n), /reviewed name/);
  assert.throws(() => inspectRegistration(record, { ...expected, owner: requester }, 1_900n), /reviewed name/);
  assert.throws(() => inspectRegistration(record, { ...expected, resolver: requester }, 1_900n), /reviewed name/);
  assert.throws(() => inspectRegistration({ ...record, params: { ...record.params, target: requester } }, expected, 1_900n), /zero-value/);
  assert.throws(() => inspectRegistration({ ...record, payment: { ...record.payment, erc20TokenAmount: 1n } }, expected, 1_900n), /zero-value/);
});

test("Bloxchain proof takes the request ID from the expected account's receipt", () => {
  const policy = { account: "0x5555555555555555555555555555555555555555", requester, registry, operationType: operation } as const;
  const abi = parseAbi(["event TransactionEvent(uint256 indexed txId, bytes4 indexed functionHash, uint8 status, address indexed requester, address target, bytes32 operationType, bytes32 resultHash)"]);
  // On chain the event carries the governed execution selector, not the GuardController handler.
  const handler = toFunctionSelector("executeWithTimeLock(address,uint256,bytes4,bytes,uint256,bytes32)");
  const governed = toFunctionSelector("register(string,address,address,address,uint256,uint64)");
  function log(functionHash: `0x${string}`, status: number, resultHash = zeroHash) {
    return {
      address: policy.account,
      topics: encodeEventTopics({ abi, eventName: "TransactionEvent", args: { txId: 7n, functionHash, requester } }),
      data: encodeAbiParameters(parseAbiParameters("uint8, address, bytes32, bytes32"), [status, registry, operation, resultHash]),
    } as Parameters<typeof governedReceiptId>[0]["logs"][number];
  }
  const request = log(governed, TxStatus.PENDING);
  assert.throws(() => governedReceiptId({ status: "success", logs: [log(handler, TxStatus.PENDING)] }, policy), /lifecycle event/);
  const receipt = { status: "success" as const, logs: [request] };
  assert.equal(governedReceiptId(receipt, policy), 7n);
  assert.throws(() => governedReceiptId({ ...receipt, logs: [{ ...request, address: owner }] }, policy), /lifecycle event/);
  assert.throws(() => governedReceiptId({ ...receipt, logs: [request, request] }, policy), /lifecycle event/);
  const completion = log(governed, TxStatus.COMPLETED, operation);
  assert.equal(governedReceiptId({ ...receipt, logs: [completion] }, policy, { id: 7n, resultHash: operation }), 7n);
  assert.throws(() => governedReceiptId({ ...receipt, logs: [completion] }, policy, { id: 7n, resultHash: zeroHash }), /lifecycle event/);
});
