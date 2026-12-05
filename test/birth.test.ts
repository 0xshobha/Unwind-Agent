import assert from "node:assert/strict";
import { test } from "node:test";
import { birthFeeCap, checkBirthFunding, readBirthEvidence } from "../src/birth-policy.ts";
import type { EpochDecision } from "../src/contracts.ts";
import { openLedger } from "../src/ledger.ts";

const plan = {
  epoch: 100, label: "quant-c", parent: "0.0.71", wallet: "0x1234567890123456789012345678901234567890",
  seedTinybar: "400000000", priceTinybar: "4500000", transaction: "0.0.71-1796458561-908000387",
};
const account = "0.0.72";
const timestamp = "1796458572.065428595";
const total = BigInt(plan.seedTinybar) + birthFeeCap;
const epoch: EpochDecision = {
  epoch: plan.epoch,
  accounts: [{
    account: plan.parent, label: "quant-a", action: "keep", census: "active", reason: "Eligible", externalOrders: 4,
    nextPriceTinybar: "5000000", costTinybar: "10", revenueTinybar: String(total + 10n), balanceTinybar: String(total + 20n),
  }],
  childCandidate: { parent: plan.parent, seedTinybar: plan.seedTinybar, priceTinybar: plan.priceTinybar },
};

test("a birth requires verified earnings and enough balance to preserve runway after fees", () => {
  assert.equal(checkBirthFunding(epoch, total + 20n).parent, plan.parent);
  assert.throws(() => checkBirthFunding(epoch, total + 19n), /runway/);
  assert.throws(() => checkBirthFunding({
    ...epoch, accounts: [{ ...epoch.accounts[0]!, revenueTinybar: String(total + 9n) }],
  }, total + 100n), /earnings/);
  assert.throws(() => checkBirthFunding({ ...epoch, childCandidate: null }, total + 20n), /eligible/);
});

test("child creation evidence binds the parent transaction, child account and seed", () => {
  const tx = {
    transaction_id: plan.transaction, name: "CRYPTOCREATEACCOUNT", result: "SUCCESS", nonce: 0, scheduled: false,
    entity_id: account, consensus_timestamp: timestamp, transfers: [{ account, amount: 400_000_000 }],
  };
  assert.deepEqual(readBirthEvidence({ transactions: [tx] }, plan), { account, timestamp });
  assert.equal(readBirthEvidence({ transactions: [{ ...tx, result: "INSUFFICIENT_TX_FEE" }] }, plan), undefined);
  assert.equal(readBirthEvidence({ transactions: [tx] }, { ...plan, parent: "0.0.75" }), undefined);
  assert.equal(readBirthEvidence({ transactions: [tx] }, { ...plan, seedTinybar: "399999999" }), undefined);
});

test("a prepared epoch birth persists one signed transaction and only exposes public status", () => {
  const ledger = openLedger(":memory:", new Set(), new Set());
  try {
    assert.equal(ledger.prepareBirth(plan, Uint8Array.of(1)), false);
    ledger.recordEpoch(epoch);
    assert.equal(ledger.prepareBirth(plan, Uint8Array.of(1)), true);
    assert.equal(ledger.prepareBirth({ ...plan, label: "quant-d" }, Uint8Array.of(2)), false);
    assert.deepEqual(ledger.birth(epoch.epoch)?.signed, Uint8Array.of(1));
    assert.equal(ledger.confirmBirth(epoch.epoch, "0.0.71-1796458562-908000387", account, timestamp), false);
    assert.equal(ledger.confirmBirth(epoch.epoch, plan.transaction, account, timestamp), true);
    assert.deepEqual(ledger.births(), [{ ...plan, account, consensusTimestamp: timestamp }]);
    assert.equal(ledger.confirmBirth(epoch.epoch, plan.transaction, "0.0.75", timestamp), false);
  } finally {
    ledger.close();
  }
});
