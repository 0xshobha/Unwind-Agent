import assert from "node:assert/strict";
import { test } from "node:test";
import { guardTreasurySwap, treasuryGasBudget } from "../src/treasury-policy.ts";
import { openLedger } from "../src/ledger.ts";

const base = { amount: 8n, balance: 200n, reserve: 100n, fees: 2n, quote: 1000n, minimumFloor: 900n, slippageBps: 100n };

test("treasury uses the higher of the strategy floor and the slippage floor", () => {
  assert.equal(guardTreasurySwap(base).amountOutMin, 990n);
  assert.equal(guardTreasurySwap({ ...base, minimumFloor: 996n }).amountOutMin, 996n);
});

test("treasury protects its reserve, fee budget, quote floor and slippage cap", () => {
  assert.throws(() => guardTreasurySwap({ ...base, amount: 9n }));
  assert.throws(() => guardTreasurySwap({ ...base, quote: 899n }));
  assert.throws(() => guardTreasurySwap({ ...base, slippageBps: 101n }));
  assert.throws(() => guardTreasurySwap({ ...base, reserve: 201n }));
});

test("treasury rounds gas fees up to tinybars and reports separate cap and funding failures", () => {
  const input = { amount: 8n, balance: 200n, reserve: 100n, feeCap: 4n, gas: 1n, gasPrice: 25_000_000_000n };
  assert.deepEqual(treasuryGasBudget(input), { estimatedFee: 3n, availableFee: 2n, shortfall: 10n, overFeeCap: false });
  assert.deepEqual(treasuryGasBudget({ ...input, gasPrice: 20_000_000_000n, feeCap: 1n, balance: 209n }), {
    estimatedFee: 2n, availableFee: 2n, shortfall: 0n, overFeeCap: true,
  });
  assert.throws(() => treasuryGasBudget({ ...input, gasPrice: 0n }), /valid Hedera gas estimate/);
});

test("only a verified treasury swap enters the audit outbox once", () => {
  const state = openLedger(":memory:", new Set(), new Set());
  const topic = "0.0.10";
  const evidence = { hash: `0x${"12".repeat(32)}`, transaction: "0.0.11-1796479543-123723679",
    consensusTimestamp: "1796479547.337067097", treasury: "0.0.12", inputTinybar: "1000",
    receivedSauceAtomic: "550", chargedFeeTinybar: "2" };
  try {
    assert.throws(() => state.confirmTreasurySwap(evidence), /submitted treasury plan/);
    const advice = { epoch: 42, decision: { opinions: [], probabilityUp: 0.6, guard: "passed" } };
    assert.equal(state.noteTreasurySwap(evidence.hash, `0x${"34".repeat(20)}`, 1000n, 549n, 3n, advice), true);
    assert.equal(state.treasuryPublications.next(topic), undefined);
    assert.equal(state.marketPublications.next(topic), undefined);
    assert.throws(() => state.confirmTreasurySwap({ ...evidence, chargedFeeTinybar: "4" }), /submitted treasury plan/);
    assert.throws(() => state.confirmTreasurySwap({ ...evidence, receivedSauceAtomic: "548" }), /submitted treasury plan/);
    assert.equal(state.confirmTreasurySwap(evidence), true);
    assert.equal(state.confirmTreasurySwap(evidence), false);
    assert.deepEqual(state.treasuryPublications.next(topic)?.entry, evidence);
    assert.deepEqual(state.marketPublications.next(topic)?.entry,
      { event: "DECISION", ...advice.decision, epoch: advice.epoch, swap: evidence.hash });
    const hcsTransaction = "0.0.13-1796479544-123723679";
    assert.equal(state.treasuryPublications.prepare(topic, evidence.transaction, hcsTransaction, Uint8Array.of(1)), true);
    assert.equal(state.treasuryPublications.complete(topic, evidence.transaction, hcsTransaction, "1"), true);
    assert.equal(state.treasuryPublications.next(topic), undefined);
  } finally {
    state.close();
  }
});

test("an unresolved treasury submission blocks a second swap until independently observed failure", () => {
  const ledger = openLedger(":memory:", new Set(), new Set());
  const owner = `0x${"ab".repeat(20)}`;
  const hash = `0x${"12".repeat(32)}`;
  const nextHash = `0x${"78".repeat(32)}`;
  const topic = "0.0.10";
  const failure = { owner, hash, consensusTimestamp: "1796479547.337067097", result: "CONTRACT_REVERT_EXECUTED" };
  try {
    assert.equal(ledger.recordTreasurySwapFailure(failure), false);
    assert.equal(ledger.noteTreasurySwap(hash, owner, 1000n, 500n, 3n,
      { epoch: 42, decision: { guard: "passed", opinions: [] } }), true);
    assert.equal(ledger.hasPendingTreasurySwap(owner), true);
    assert.equal(ledger.noteTreasurySwap(nextHash, `0x${"AB".repeat(20)}`, 1000n, 500n, 3n), false);
    assert.equal(ledger.recordTreasurySwapFailure({ ...failure, owner: `0x${"cd".repeat(20)}` }), false);
    assert.throws(() => ledger.recordTreasurySwapFailure({ ...failure, result: "SUCCESS" }), /failure evidence/);
    assert.equal(ledger.recordTreasurySwapFailure(failure), true);
    assert.equal(ledger.recordTreasurySwapFailure(failure), false);
    assert.equal(ledger.hasPendingTreasurySwap(owner), false);
    assert.deepEqual(ledger.pendingTreasurySwaps(), []);
    assert.equal(ledger.treasuryPublications.next(topic), undefined);
    assert.deepEqual(ledger.marketPublications.next(topic)?.entry, {
      event: "DECISION", guard: "swap failed", opinions: [], epoch: 42, swap: hash, result: failure.result,
    });
    assert.equal(ledger.noteTreasurySwap(nextHash, owner, 1000n, 500n, 3n), true);
  } finally {
    ledger.close();
  }
});
