import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { TokenReport } from "../src/contracts.ts";
import { csvCell, ledgerCsv } from "../src/ledger-csv.ts";
import { normalizeTransactionId, openLedger, summarizeLedgers, verifyTransfer } from "../src/ledger.ts";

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
    assert.equal(init.snapshot().externalPayerCount, 0);
    init.close();

    const reopened = openLedger(path, team, independent);
    await reopened.reconcile(async (url) => {
      assert.match(String(url), /\/transactions\/0\.0\.3-1796458561-908000387$/);
      return Response.json({ transactions: [mirror] });
    });
    await reopened.reconcile(async () => assert.fail("verified entry must stay verified"));
    assert.equal(reopened.snapshot().externalRevenueTinybar, "5000000");
    assert.deepEqual(reopened.snapshot().entries, [{ ...receipt, classification: "independent", consensusTimestamp: timestamp }]);
    const repeatedSale = { ...receipt, transaction: "0.0.3-1796458562-908000387" };
    reopened.record(repeatedSale);
    reopened.record({ ...receipt, from: "0.0.21", transaction: "0.0.3-1796458563-908000387" });
    await reopened.reconcile(async (url) => String(url).endsWith(repeatedSale.transaction)
      ? Response.json({ transactions: [{ ...mirror, transaction_id: repeatedSale.transaction }] })
      : new Response(null, { status: 404 }));
    assert.equal(reopened.snapshot().externalRevenueTinybar, "10000000");
    assert.equal(reopened.snapshot().externalPayerCount, 1);
    reopened.close();

    const unclassified = openLedger(path, team, new Set());
    assert.equal(unclassified.snapshot().externalRevenueTinybar, "0");
    assert.equal(unclassified.snapshot().externalPayerCount, 0);
    assert.equal(unclassified.snapshot().entries[0]?.classification, "unclassified");
    unclassified.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("verified wallet evidence stays origin-bound after private report expiry and database reopen", async () => {
  const directory = mkdtempSync(join(tmpdir(), "clade-checkout-proof-"));
  const path = join(directory, "ledger.sqlite");
  const origin = "https://clade.example";
  const sessionHash = "a".repeat(64);
  const report = { tokenId: "0.0.1234", name: "Private fixture" } as TokenReport;
  const now = Math.floor(Date.now() / 1000);
  const payment = { ...receipt, validStart: now, validThrough: now + 120 };
  try {
    const ledger = openLedger(path, new Set(), new Set());
    try {
      ledger.saveWalletReport(payment, sessionHash, report, 86_400_000, origin);
      ledger.record(receipt);
      assert.equal(ledger.hasVerifiedWalletCheckout(receipt.transaction, origin), false);
      assert.deepEqual(ledger.recoverWalletReport(receipt.transaction, sessionHash), { report: null });
      await ledger.reconcileTransactions([receipt.transaction], async () => Response.json({ transactions: [mirror] }));
      assert.equal(ledger.hasVerifiedWalletCheckout(receipt.transaction, origin), true);
      assert.equal(ledger.hasVerifiedWalletCheckout(receipt.transaction, "https://other.example"), false);
    } finally {
      ledger.close();
    }

    const oldSchema = new DatabaseSync(path);
    try {
      oldSchema.exec("DROP TRIGGER verify_wallet_checkout; DROP TABLE verified_wallet_checkouts");
    } finally {
      oldSchema.close();
    }
    const migrated = openLedger(path, new Set(), new Set());
    try {
      assert.equal(migrated.hasVerifiedWalletCheckout(receipt.transaction, origin), true);
      assert.deepEqual(migrated.recoverWalletReport(receipt.transaction, sessionHash), { report });
    } finally {
      migrated.close();
    }

    const expire = new DatabaseSync(path);
    try {
      expire.exec("UPDATE wallet_reports SET expires_at = 0");
    } finally {
      expire.close();
    }
    const restarted = openLedger(path, new Set(), new Set());
    try {
      restarted.saveWalletReport({ ...payment, transaction: "0.0.3-1796458562-908000387" }, sessionHash, report, 86_400_000, origin);
      assert.equal(restarted.recoverWalletReport(receipt.transaction, sessionHash), undefined);
      assert.equal(restarted.hasSettledWalletReport(receipt.transaction, origin), false);
      assert.equal(restarted.hasVerifiedWalletCheckout(receipt.transaction, origin), true);
    } finally {
      restarted.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("HCS outbox only queues verified receipts and keeps the original transaction on retry", async () => {
  const ledger = openLedger(":memory:", new Set(), new Set());
  const topic = "0.0.880";
  const hcsTx = "0.0.11@1796458581.908000387";
  try {
    ledger.record(receipt);
    assert.equal(ledger.settlementPublications.next(topic), undefined);
    assert.equal(ledger.settlementPublications.prepare(topic, receipt.transaction, hcsTx, Uint8Array.of(1)), false);
    await ledger.reconcile(async () => Response.json({ transactions: [mirror] }));
    assert.equal(ledger.settlementPublications.next(topic)?.transaction, null);
    assert.equal(ledger.settlementPublications.prepare(topic, receipt.transaction, hcsTx, Uint8Array.of(1)), true);
    assert.equal(ledger.settlementPublications.prepare(topic, receipt.transaction, "0.0.11@1796458582.908000387", Uint8Array.of(2)), false);
    assert.deepEqual(ledger.settlementPublications.next(topic)?.signed, Uint8Array.of(1));
    assert.equal(ledger.settlementPublications.complete(topic, receipt.transaction, hcsTx, "3"), true);
    assert.equal(ledger.settlementPublications.next(topic), undefined);
    assert.equal(ledger.snapshot(topic).entries[0]?.hcsSequence, "3");
    assert.equal(ledger.snapshot("0.0.881").entries[0]?.hcsSequence, undefined);
    assert.equal(ledgerCsv(ledger.snapshot(topic).entries),
      `transaction,kind,amount_tinybar,classification,consensus_timestamp,hcs_sequence\r\n${receipt.transaction},revenue,5000000,unclassified,${timestamp},3\r\n`);
  } finally {
    ledger.close();
  }
});

test("epoch verification holds a late indexed independent receipt across the epoch boundary", async () => {
  const teamAccount = "0.0.12";
  const ledger = openLedger(":memory:", new Set([teamAccount]), new Set([receipt.from]));
  const accounts = new Set([receipt.to]);
  const start = 1796458570;
  const close = start + 10800;
  try {
    ledger.record(receipt);
    ledger.record({ ...receipt, transaction: "0.0.3-1796458200-908000387" });
    ledger.record({ ...receipt, transaction: `0.0.3-${close}-908000387` });
    ledger.record({ ...receipt, transaction: "0.0.3-1796458571-908000387", from: teamAccount });
    const pending = await ledger.reconcileEpoch(start, close, accounts, async () => new Response(null, { status: 404 }));
    assert.deepEqual(pending, [receipt.transaction]);
    assert.equal(ledger.settledInWindow(start, close).length, 0);
    assert.deepEqual(await ledger.reconcileEpoch(start, close, accounts,
      async () => Response.json({ transactions: [mirror] })), []);
    assert.deepEqual(ledger.settledInWindow(start, close).map(({ transaction }) => transaction), [receipt.transaction]);
  } finally {
    ledger.close();
  }
});

test("CSV doubles quotation marks and quotes commas or line breaks", () => {
  assert.equal(csvCell('with,"quote"'), '"with,""quote"""');
  assert.equal(csvCell("first\r\nsecond"), '"first\r\nsecond"');
  assert.equal(csvCell("0.0.11"), "0.0.11");
});

test("the fleet ledger counts each buyer and internal transfer once across agent databases", () => {
  const sale = { ...receipt, classification: "independent" as const, consensusTimestamp: timestamp };
  const secondSale = { ...sale, transaction: "0.0.3-1796458562-908000387", to: "0.0.12" };
  const pendingSale = { ...sale, transaction: "0.0.3-1796458563-908000387", from: "0.0.13", consensusTimestamp: null };
  const spend = { ...sale, transaction: "0.0.3-1796458564-908000387", from: "0.0.11", to: "0.0.12",
    kind: "cost" as const, classification: "team" as const, consensusTimestamp: null };
  const forgeReceipt = { ...spend, kind: "revenue" as const, consensusTimestamp: timestamp, hcsSequence: "7" };
  const result = summarizeLedgers([[sale, spend], [secondSale, pendingSale, forgeReceipt]]);
  assert.equal(result.externalPayerCount, 1);
  assert.equal(result.externalRevenueTinybar, "10000000");
  assert.equal(result.externalCostTinybar, "0");
  assert.equal(result.entries.length, 4);
  assert.deepEqual(result.entries.find((row) => row.transaction === spend.transaction),
    { ...spend, consensusTimestamp: timestamp, hcsSequence: "7" });
  assert.throws(() => summarizeLedgers([[sale], [{ ...sale, amountTinybar: "1" }]]), /conflicting/i);
});

test("a treasury abstention keeps its advice receipts on disk and waits for Mirror Node before HCS", async () => {
  const ledger = openLedger(":memory:", new Set(), new Set());
  const event = { event: "DECISION" as const, guard: "advice indexing timed out", payments: [receipt.transaction] };
  const topic = "0.0.880";
  try {
    assert.throws(() => ledger.recordMarketEvent("decision:8", timestamp, event, event.payments), /unknown payment/);
    ledger.record({ ...receipt, kind: "cost" });
    assert.equal(ledger.recordMarketEvent("decision:8", timestamp, event, event.payments), true);
    assert.equal(ledger.marketPublications.next(topic), undefined);
    const publishTx = "0.0.11-1796458581-908000387";
    assert.equal(ledger.marketPublications.prepare(topic, "decision:8", publishTx, Uint8Array.of(1)), false);
    await ledger.reconcile(async () => Response.json({ transactions: [mirror] }));
    assert.deepEqual(ledger.marketPublications.next(topic)?.entry, event);
    assert.equal(ledger.marketPublications.prepare(topic, "decision:8", publishTx, Uint8Array.of(1)), true);
  } finally {
    ledger.close();
  }
});

test("an unconfirmed wallet relay holds the accounting window until an indexed expiry", async () => {
  const directory = mkdtempSync(join(tmpdir(), "clade-wallet-relay-"));
  const path = join(directory, "ledger.sqlite");
  const open = () => openLedger(path, new Set(), new Set([receipt.from]));
  let ledger = open();
  const start = Math.floor(Date.now() / 1000) - 600;
  const transaction = `0.0.3-${start}-908000387`;
  const candidate = { ...receipt, transaction, validStart: start, validThrough: start + 120 };
  const accounts = new Set([receipt.to]);
  let indexTip = start - 1;
  const mirrorFetch: typeof fetch = async (url) => String(url).includes("limit=1")
    ? Response.json({ transactions: [{ consensus_timestamp: `${indexTip}.000000000` }] })
    : new Response(null, { status: 404 });
  try {
    ledger.noteWalletRelay(candidate);
    ledger.noteWalletRelay(candidate);
    assert.throws(() => ledger.noteWalletRelay({ ...candidate, amountTinybar: "1" }), /Conflicting wallet relay/);
    ledger.close();
    ledger = open();
    assert.equal(ledger.snapshot().entries.length, 0);
    assert.equal(ledger.settlement(transaction)?.consensusTimestamp, null);
    assert.deepEqual(await ledger.reconcileEpoch(start, start + 60, accounts, mirrorFetch), [transaction]);
    indexTip = start + 300;
    assert.deepEqual(await ledger.reconcileEpoch(start, start + 60, accounts, mirrorFetch), []);
    assert.equal(ledger.settlement(transaction), null);
  } finally {
    ledger.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
