import type { EpochDecision } from "./selector.ts";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isEntityId } from "./token-report.ts";

const timestampPattern = /^\d{1,12}\.\d{9}$/;
const transactionPattern = /^(\d+\.\d+\.\d+)(?:@(\d{1,12})\.(\d{9})|-(\d{1,12})-(\d{9}))$/;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function normalizeTransactionId(value: string): string {
  const match = transactionPattern.exec(value);
  if (!match?.[1] || !isEntityId(match[1])) throw new Error("Invalid Hedera transaction ID");
  return `${match[1]}-${match[2] ?? match[4]}-${match[3] ?? match[5]}`;
}

export type Settlement = {
  transaction: string;
  from: string;
  to: string;
  amountTinybar: string;
  kind: "revenue" | "cost";
};

type LedgerEntry = Settlement & {
  classification: "team" | "independent" | "unclassified";
  consensusTimestamp: string | null;
};

export function verifyTransfer(body: unknown, receipt: Settlement): string | undefined {
  if (!record(body) || !Array.isArray(body.transactions)) return;
  const item = body.transactions.find((row: unknown) => record(row) &&
    row.transaction_id === receipt.transaction && row.result === "SUCCESS" &&
    row.name === "CRYPTOTRANSFER" && row.scheduled === false && row.nonce === 0);
  if (!record(item) || typeof item.consensus_timestamp !== "string" ||
      !timestampPattern.test(item.consensus_timestamp) || !Array.isArray(item.transfers) ||
      !Array.isArray(item.token_transfers) || item.token_transfers.length !== 0 ||
      !Array.isArray(item.nft_transfers) || item.nft_transfers.length !== 0) return;

  const amounts = new Map<string, bigint>();
  for (const transfer of item.transfers as unknown[]) {
    if (!record(transfer) || typeof transfer.account !== "string" || !isEntityId(transfer.account) ||
        typeof transfer.amount !== "number" || !Number.isSafeInteger(transfer.amount) ||
        transfer.is_approval !== false) return;
    amounts.set(transfer.account, (amounts.get(transfer.account) ?? 0n) + BigInt(transfer.amount));
  }

  const amount = BigInt(receipt.amountTinybar);
  const payer = receipt.transaction.split("-")[0];
  if (payer === receipt.from || payer === receipt.to) return;
  if (amounts.get(receipt.to) === amount && amounts.get(receipt.from) === -amount) {
    return item.consensus_timestamp;
  }
}

export function parseAccountList(value: string | undefined) {
  const ids = (value ?? "").split(",").map((id) => id.trim()).filter(Boolean);
  if (ids.some((id) => !isEntityId(id) || id === "0.0.0")) throw new Error("Invalid ledger account list");
  return new Set(ids);
}

export function openLedger(path: string, team: ReadonlySet<string>, independent: ReadonlySet<string>) {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS settlements (
      tx TEXT PRIMARY KEY,
      sender TEXT NOT NULL,
      recipient TEXT NOT NULL,
      tinybar TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('revenue', 'cost')),
      consensus_timestamp TEXT,
      attempted_at INTEGER NOT NULL DEFAULT 0
    ) STRICT;
    CREATE TABLE IF NOT EXISTS publications (
      topic TEXT NOT NULL,
      settlement TEXT NOT NULL REFERENCES settlements(tx),
      tx TEXT NOT NULL,
      signed_transaction BLOB NOT NULL,
      sequence TEXT,
      PRIMARY KEY (topic, settlement)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS selector_epochs (
      epoch INTEGER PRIMARY KEY,
      decision TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS daily_budget (
      bucket TEXT NOT NULL,
      day TEXT NOT NULL,
      used INTEGER NOT NULL,
      PRIMARY KEY (bucket, day)
    ) STRICT;
  `);

  const getOne = db.prepare("SELECT * FROM settlements WHERE tx = ?");
  const add = db.prepare("INSERT INTO settlements (tx, sender, recipient, tinybar, kind) VALUES (?, ?, ?, ?, ?) ON CONFLICT(tx) DO NOTHING");
  const mark = db.prepare("UPDATE settlements SET consensus_timestamp = ? WHERE tx = ? AND consensus_timestamp IS NULL");
  const attempt = db.prepare("UPDATE settlements SET attempted_at = ? WHERE tx = ?");
  const pending = db.prepare("SELECT * FROM settlements WHERE consensus_timestamp IS NULL ORDER BY attempted_at LIMIT 10");
  const all = db.prepare("SELECT * FROM settlements ORDER BY consensus_timestamp DESC, tx LIMIT 100");
  const totals = db.prepare("SELECT sender, recipient, tinybar, kind FROM settlements WHERE consensus_timestamp IS NOT NULL");

  const reserve = db.prepare(`
    INSERT INTO daily_budget (bucket, day, used) VALUES (?, ?, ?)
    ON CONFLICT(bucket, day) DO UPDATE SET used = used + excluded.used
    WHERE used <= ? - excluded.used
  `);

  const nextPublication = db.prepare(`
    SELECT s.*, p.tx AS publication_tx, p.signed_transaction
    FROM settlements AS s
    LEFT JOIN publications AS p ON p.settlement = s.tx AND p.topic = ?
    WHERE s.consensus_timestamp IS NOT NULL AND p.sequence IS NULL
    ORDER BY p.tx IS NULL, s.consensus_timestamp, s.tx
    LIMIT 1
  `);
  const preparePublication = db.prepare(`
    INSERT INTO publications (topic, settlement, tx, signed_transaction)
    SELECT ?, tx, ?, ? FROM settlements WHERE tx = ? AND consensus_timestamp IS NOT NULL
    ON CONFLICT(topic, settlement) DO NOTHING
  `);
  const completePublication = db.prepare(`
    UPDATE publications SET sequence = ? WHERE topic = ? AND settlement = ? AND tx = ? AND sequence IS NULL
  `);

  const windowed = db.prepare(`
    SELECT * FROM settlements WHERE consensus_timestamp >= ? AND consensus_timestamp < ?
  `);
  const latestEpoch = db.prepare("SELECT decision FROM selector_epochs ORDER BY epoch DESC LIMIT 1");
  const recordEpoch = db.prepare("INSERT INTO selector_epochs VALUES (?, ?) ON CONFLICT(epoch) DO NOTHING");

  function classify(from: string, to: string, kind: Settlement["kind"]): LedgerEntry["classification"] {
    const counterparty = kind === "revenue" ? from : to;
    return team.has(counterparty) ? "team" : independent.has(counterparty) ? "independent" : "unclassified";
  }

  function entry(row: Record<string, unknown>): LedgerEntry {
    const from = row.sender as string;
    const to = row.recipient as string;
    const kind = row.kind as Settlement["kind"];
    return {
      transaction: row.tx as string, from, to, kind, amountTinybar: row.tinybar as string,
      classification: classify(from, to, kind),
      consensusTimestamp: row.consensus_timestamp as string | null,
    };
  }

  return {
    settledInWindow(from: number, until: number) {
      return windowed.all(`${from}.000000000`, `${until}.000000000`).map(entry);
    },
    latestEpoch() {
      const row = latestEpoch.get();
      return row ? JSON.parse(row.decision as string) as EpochDecision : undefined;
    },
    recordEpoch(decision: EpochDecision) {
      return recordEpoch.run(decision.epoch, JSON.stringify(decision)).changes === 1;
    },
    reserveBudget(bucket: string, units: bigint, limit: bigint, now = new Date()) {
      if (units <= 0n || units > limit || limit > 1_000_000_000_000_000_000n) return false;
      return reserve.run(bucket, now.toISOString().slice(0, 10), units, limit).changes === 1;
    },
    record(settlement: Settlement) {
      const tx = normalizeTransactionId(settlement.transaction);
      const { from, to, amountTinybar, kind } = settlement;
      if (!isEntityId(from) || !isEntityId(to) || from === to || !/^[1-9]\d{0,17}$/.test(amountTinybar)) {
        throw new Error("Invalid settlement parties or amount");
      }
      if (add.run(tx, from, to, amountTinybar, kind).changes) return;
      const existing = getOne.get(tx);
      if (existing?.sender !== from || existing.recipient !== to || existing.tinybar !== amountTinybar || existing.kind !== kind) {
        throw new Error("Conflicting settlement receipt for an existing transaction");
      }
    },
    async reconcile(get = fetch) {
      for (const row of pending.all()) {
        const receipt = entry(row);
        attempt.run(Date.now(), receipt.transaction);
        const url = `https://testnet.mirrornode.hedera.com/api/v1/transactions/${receipt.transaction}`;
        const response = await get(url, { signal: AbortSignal.timeout(5000) }).catch(() => undefined);
        if (!response?.ok) continue;
        const timestamp = verifyTransfer(await response.json().catch(() => null), receipt);
        if (timestamp) mark.run(timestamp, receipt.transaction);
      }
    },
    snapshot() {
      let externalRevenue = 0n;
      let externalCost = 0n;
      let unclassifiedCost = 0n;
      for (const row of totals.iterate()) {
        const kind = row.kind as Settlement["kind"];
        const classification = classify(row.sender as string, row.recipient as string, kind);
        const amount = BigInt(row.tinybar as string);
        if (kind === "revenue" && classification === "independent") externalRevenue += amount;
        if (kind === "cost" && classification === "independent") externalCost += amount;
        if (kind === "cost" && classification === "unclassified") unclassifiedCost += amount;
      }
      return {
        externalRevenueTinybar: String(externalRevenue),
        externalCostTinybar: String(externalCost),
        unclassifiedCostTinybar: String(unclassifiedCost),
        entries: all.all().map(entry),
      };
    },
    nextPublication(topic: string) {
      const row = nextPublication.get(topic);
      if (!row) return;
      return {
        settlement: entry(row),
        transaction: row.publication_tx as string | null,
        signed: row.signed_transaction as Uint8Array | null,
      };
    },
    preparePublication(topic: string, settlementId: string, transaction: string, signed: Uint8Array) {
      return preparePublication.run(topic, normalizeTransactionId(transaction), signed, settlementId).changes === 1;
    },
    completePublication(topic: string, settlementId: string, transaction: string, sequence: string) {
      if (!/^[1-9]\d*$/.test(sequence)) throw new Error("Invalid HCS sequence");
      return completePublication.run(sequence, topic, settlementId, normalizeTransactionId(transaction)).changes === 1;
    },
    close() {
      db.close();
    },
  };
}
