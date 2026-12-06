import assert from "node:assert/strict";
import { test } from "node:test";
import { AccountDeleteTransaction, AccountId, Client, Transaction, TransactionId } from "@hiero-ledger/sdk";
import type { EpochDecision } from "../src/contracts.ts";
import { openLedger } from "../src/ledger.ts";
import { confirmedRetirement, retirementTarget } from "../src/retirement-policy.ts";

const account = "0.0.71";
const treasury = "0.0.75";
const transaction = "0.0.71-1796458561-908000387";
const timestamp = "1796458572.065428595";
const epoch: EpochDecision = {
  epoch: 100,
  accounts: ["0.0.71", "0.0.72", "0.0.73"].map((id, index) => ({
    account: id, label: `quant-${index}`, action: index ? "keep" : "pause", census: "active",
    reason: "Fixture", nextPriceTinybar: "50", revenueTinybar: "0", costTinybar: "0",
    balanceTinybar: "100", externalOrders: 0,
  })),
  childCandidate: null,
};
const { label, memo } = retirementTarget(epoch, account, treasury);
const evidence = {
  transaction_id: transaction, entity_id: account, name: "CRYPTODELETE", result: "SUCCESS",
  nonce: 0, scheduled: false, memo_base64: Buffer.from(memo).toString("base64"),
  charged_tx_fee: 5, consensus_timestamp: timestamp,
  transfers: [
    { account, amount: -100, is_approval: false }, { account: treasury, amount: 95, is_approval: false },
    { account: "0.0.802", amount: 5, is_approval: false },
  ],
};

test("retirement is limited to a paused quant with a separate treasury and two remaining active agents", () => {
  assert.equal(label, "quant-0");
  assert.throws(() => retirementTarget(epoch, "0.0.72", treasury));
  assert.throws(() => retirementTarget({ ...epoch, accounts: epoch.accounts.slice(0, 2) }, account, treasury));
  assert.throws(() => retirementTarget(epoch, account, "0.0.73"));
});

test("retirement proof requires the exact HBAR sweep from a successful deletion", () => {
  const input = { account, treasury, transaction, memo };
  assert.deepEqual(confirmedRetirement({ transactions: [evidence] }, input), {
    consensusTimestamp: timestamp, sweptTinybar: "95",
  });
  assert.equal(confirmedRetirement({ transactions: [evidence] }, { ...input, treasury: "0.0.802" }), undefined);
  assert.equal(confirmedRetirement({ transactions: [evidence] }, { ...input, memo: "different epoch" }), undefined);
  assert.equal(confirmedRetirement({ transactions: [{ ...evidence, result: "INSUFFICIENT_TX_FEE" }] }, input), undefined);
});

test("verified retirement queues an isolated HCS record once", () => {
  const ledger = openLedger(":memory:", new Set(), new Set());
  const proof = { epoch: epoch.epoch, account, treasury, label, transaction, consensusTimestamp: timestamp, sweptTinybar: "95" };
  try {
    ledger.recordEpoch(epoch);
    assert.equal(ledger.recordRetirement(proof), true);
    assert.equal(ledger.recordRetirement(proof), false);
    assert.deepEqual(ledger.retirement(account), proof);
    assert.deepEqual(ledger.retirementPublications.next("0.0.90")?.entry, proof);
    assert.equal(ledger.birthPublications.next("0.0.90"), undefined);
  } finally {
    ledger.close();
  }
});

test("a prepared testnet retirement transaction preserves the account and beneficiary without a signer", () => {
  const client = Client.forTestnet();
  try {
    const tx = new AccountDeleteTransaction().setAccountId(account).setTransferAccountId(treasury)
      .setTransactionId(TransactionId.generate(AccountId.fromString(account))).setTransactionMemo(memo)
      .freezeWith(client);
    const decoded = Transaction.fromBytes(tx.toBytes());
    assert.ok(decoded instanceof AccountDeleteTransaction);
    assert.equal(decoded.accountId?.toString(), account);
    assert.equal(decoded.transferAccountId?.toString(), treasury);
    assert.equal(decoded.transactionId?.accountId?.toString(), account);
  } finally {
    client.close();
  }
});
