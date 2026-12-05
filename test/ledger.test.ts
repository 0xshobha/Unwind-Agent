import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { normalizeTransactionId, openLedger, verifyTransfer } from "../src/ledger.ts";

const receipt = {
  transaction: "0.0.3-1796458561-908000387",
  from: "0.0.10", to: "0.0.11", amountTinybar: "5000000", kind: "revenue" as const,
};
const timestamp = "1796458572.065428595";
const mirror = {
  transaction_id: receipt.transaction, consensus_timestamp: timestamp, result: "SUCCESS",
  name: "CRYPTOTRANSFER", scheduled: false, nonce: 0, token_transfers: [], nft_transfers: [],
  transfers: [
    { account: "0.0.10", amount: -5_000_000, is_approval: false },
    { account: "0.0.11", amount: 5_000_000, is_approval: false },
    { account: "0.0.3", amount: -100, is_approval: false },
    { account: "0.0.802", amount: 100, is_approval: false },
  ],
};

test("Hedera mirror proof requires the exact receipt parties and successful HBAR transfer", () => {
  assert.equal(normalizeTransactionId("0.0.3@1796458561.908000387"), receipt.transaction);
  assert.throws(() => normalizeTransactionId("../accounts"));
  assert.equal(verifyTransfer({ transactions: [mirror] }, receipt), timestamp);
  assert.equal(verifyTransfer({ transactions: [{ ...mirror, result: "INVALID_SIGNATURE" }] }, receipt), undefined);
  assert.equal(verifyTransfer({ transactions: [{ ...mirror, token_transfers: [{}] }] }, receipt), undefined);
  assert.equal(verifyTransfer({ transactions: [mirror] }, { ...receipt, from: "0.0.12" }), undefined);
  assert.equal(verifyTransfer({ transactions: [mirror] }, { ...receipt, amountTinybar: "4" }), undefined);
});

test("pending receipts persist, reconcile idempotently and count only identified external revenue", async () => {
  const directory = mkdtempSync(join(tmpdir(), "clade-ledger-"));
  try {
    const path = join(directory, "ledger.sqlite");
    const team = new Set([receipt.to]);
    const independent = new Set([receipt.from]);
    const init = openLedger(path, team, independent);
    init.record(receipt);
    init.record({ ...receipt, transaction: "0.0.3@1796458561.908000387" });
    assert.throws(() => init.record({ ...receipt, amountTinybar: "1" }));
    await init.reconcile(async () => new Response(null, { status: 404 }));
    assert.equal(init.snapshot().externalRevenueTinybar, "0");
    init.close();

    const reopened = openLedger(path, team, independent);
    await reopened.reconcile(async (url) => {
      assert.match(String(url), /\/transactions\/0\.0\.3-1796458561-908000387$/);
      return Response.json({ transactions: [mirror] });
    });
    await reopened.reconcile(async () => assert.fail("verified entry must stay verified"));
    assert.equal(reopened.snapshot().externalRevenueTinybar, "5000000");
    assert.deepEqual(reopened.snapshot().entries, [{ ...receipt, classification: "independent", consensusTimestamp: timestamp }]);
    reopened.close();

    const unclassified = openLedger(path, team, new Set());
    assert.equal(unclassified.snapshot().externalRevenueTinybar, "0");
    assert.equal(unclassified.snapshot().entries[0]?.classification, "unclassified");
    unclassified.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
