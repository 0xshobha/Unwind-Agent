import assert from "node:assert/strict";
import { test } from "node:test";
import { TxStatus, type TxRecord } from "@bloxchain/sdk";
import { decodeAbiParameters, parseAbiParameters, toFunctionSelector, zeroAddress, zeroHash } from "viem";
import { assertRegistryWhitelist, inspectRegistration, registrationCall } from "../src/governance.ts";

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
