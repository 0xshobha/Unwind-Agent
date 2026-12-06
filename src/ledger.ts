import type { EpochDecision, FleetBirth, FleetBootstrap, FleetRetirement, LedgerEntry, LedgerSnapshot, Settlement, TokenReport, TreasuryAuditDecision, TreasurySettlement, TreasurySwapFailure, WalletRelay } from "./contracts.ts";
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { marketSource, type Forecast, type GradedForecast } from "./forecast.ts";
import { mirrorIndexingGraceSeconds, mirrorReachedWatermark, testnetMirror } from "./hedera-mirror.ts";
import { isEntityId } from "./token-report.ts";

const timestampPattern = /^\d{1,12}\.\d{9}$/;
const transactionPattern = /^(\d+\.\d+\.\d+)(?:@(\d{1,12})\.(\d{9})|-(\d{1,12})-(\d{9}))$/;
const maxHederaValidDurationSeconds = 180;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function normalizeTransactionId(value: string): string {
  const match = transactionPattern.exec(value);
  if (!match?.[1] || !isEntityId(match[1])) throw new Error("Invalid Hedera transaction ID");
  return `${match[1]}-${match[2] ?? match[4]}-${match[3] ?? match[5]}`;
}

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

export type LedgerEntries = (topic?: string) => Iterable<LedgerEntry>;

export function summarizeLedgers(ledgers: Iterable<Iterable<LedgerEntry>>): LedgerSnapshot {
  const transfers = new Map<string, LedgerEntry>();
  for (const entries of ledgers) {
    for (const row of entries) {
      const earlier = transfers.get(row.transaction);
      if (!earlier) {
        transfers.set(row.transaction, row);
        continue;
      }
      if (earlier.from !== row.from || earlier.to !== row.to || earlier.amountTinybar !== row.amountTinybar ||
          earlier.classification !== row.classification ||
          (earlier.kind !== row.kind && row.classification !== "team") ||
          (earlier.consensusTimestamp && row.consensusTimestamp && earlier.consensusTimestamp !== row.consensusTimestamp)) {
        throw new Error("Conflicting records for the same fleet settlement");
      }
      const preferred = earlier.kind === "cost" ? earlier : row;
      const hcsSequence = earlier.hcsSequence ?? row.hcsSequence;
      transfers.set(row.transaction, { ...preferred, consensusTimestamp: earlier.consensusTimestamp ?? row.consensusTimestamp,
        ...(hcsSequence ? { hcsSequence } : {}),
      });
    }
  }

  const payers = new Set<string>();
  let externalRevenue = 0n;
  let externalCost = 0n;
  let unclassifiedCost = 0n;
  for (const row of transfers.values()) {
    if (!row.consensusTimestamp) continue;
    const amount = BigInt(row.amountTinybar);
    if (row.kind === "revenue" && row.classification === "independent") {
      externalRevenue += amount;
      payers.add(row.from);
    }
    if (row.kind === "cost" && row.classification === "independent") externalCost += amount;
    if (row.kind === "cost" && row.classification === "unclassified") unclassifiedCost += amount;
  }
  return {
    externalPayerCount: payers.size, externalRevenueTinybar: String(externalRevenue), externalCostTinybar: String(externalCost),
    unclassifiedCostTinybar: String(unclassifiedCost),
    entries: [...transfers.values()].sort((a, b) =>
      (b.consensusTimestamp ?? "").localeCompare(a.consensusTimestamp ?? "") || a.transaction.localeCompare(b.transaction)
    ).slice(0, 100),
  };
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
    CREATE TABLE IF NOT EXISTS wallet_relays (
      tx TEXT PRIMARY KEY,
      sender TEXT NOT NULL,
      recipient TEXT NOT NULL,
      tinybar TEXT NOT NULL,
      valid_start INTEGER NOT NULL,
      valid_through INTEGER NOT NULL,
      attempted_at INTEGER NOT NULL DEFAULT 0
    ) STRICT;
    CREATE TABLE IF NOT EXISTS wallet_reports (
      tx TEXT PRIMARY KEY,
      session_hash TEXT NOT NULL,
      sender TEXT NOT NULL,
      recipient TEXT NOT NULL,
      tinybar TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      report TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS wallet_reports_expiry ON wallet_reports(expires_at);
    CREATE TABLE IF NOT EXISTS wallet_report_origins (
      tx TEXT PRIMARY KEY REFERENCES wallet_reports(tx) ON DELETE CASCADE,
      origin TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS verified_wallet_checkouts (
      tx TEXT PRIMARY KEY REFERENCES settlements(tx) ON DELETE CASCADE,
      origin TEXT NOT NULL
    ) STRICT;
    CREATE TRIGGER IF NOT EXISTS verify_wallet_checkout AFTER UPDATE OF consensus_timestamp ON settlements
    WHEN OLD.consensus_timestamp IS NULL AND NEW.consensus_timestamp IS NOT NULL AND NEW.kind = 'revenue'
    BEGIN
      INSERT OR IGNORE INTO verified_wallet_checkouts (tx, origin)
      SELECT r.tx, o.origin FROM wallet_reports r JOIN wallet_report_origins o ON o.tx = r.tx
      WHERE r.tx = NEW.tx AND r.sender = NEW.sender AND r.recipient = NEW.recipient AND r.tinybar = NEW.tinybar;
    END;
    INSERT OR IGNORE INTO verified_wallet_checkouts (tx, origin)
    SELECT r.tx, o.origin FROM wallet_reports r
    JOIN wallet_report_origins o ON o.tx = r.tx
    JOIN settlements s ON s.tx = r.tx AND s.sender = r.sender AND s.recipient = r.recipient
      AND s.tinybar = r.tinybar AND s.kind = 'revenue'
    WHERE s.consensus_timestamp IS NOT NULL;
    CREATE TABLE IF NOT EXISTS selector_epochs (
      epoch INTEGER PRIMARY KEY,
      decision TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS epoch_publications (
      topic TEXT NOT NULL,
      epoch INTEGER NOT NULL REFERENCES selector_epochs(epoch),
      tx TEXT NOT NULL,
      signed_transaction BLOB NOT NULL,
      sequence TEXT,
      PRIMARY KEY (topic, epoch)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS fleet_births (
      epoch INTEGER PRIMARY KEY REFERENCES selector_epochs(epoch),
      label TEXT NOT NULL UNIQUE,
      parent TEXT NOT NULL,
      wallet TEXT NOT NULL UNIQUE,
      seed TEXT NOT NULL,
      price TEXT NOT NULL,
      tx TEXT NOT NULL UNIQUE,
      signed BLOB NOT NULL,
      account TEXT UNIQUE,
      consensus_timestamp TEXT
    ) STRICT;
    CREATE TABLE IF NOT EXISTS birth_publications (
      topic TEXT NOT NULL,
      birth TEXT NOT NULL REFERENCES fleet_births(tx),
      tx TEXT NOT NULL,
      signed_transaction BLOB NOT NULL,
      sequence TEXT,
      PRIMARY KEY (topic, birth)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS fleet_bootstraps (
      tx TEXT PRIMARY KEY,
      label TEXT NOT NULL UNIQUE,
      account TEXT NOT NULL UNIQUE,
      consensus_timestamp TEXT NOT NULL,
      evidence TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS bootstrap_publications (
      topic TEXT NOT NULL,
      bootstrap TEXT NOT NULL REFERENCES fleet_bootstraps(tx),
      tx TEXT NOT NULL,
      signed_transaction BLOB NOT NULL,
      sequence TEXT,
      PRIMARY KEY (topic, bootstrap)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS fleet_retirements (
      account TEXT PRIMARY KEY,
      epoch INTEGER NOT NULL REFERENCES selector_epochs(epoch),
      label TEXT NOT NULL,
      treasury TEXT NOT NULL,
      tx TEXT NOT NULL UNIQUE,
      consensus_timestamp TEXT NOT NULL,
      swept TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS retirement_publications (
      topic TEXT NOT NULL,
      retirement TEXT NOT NULL REFERENCES fleet_retirements(tx),
      tx TEXT NOT NULL,
      signed_transaction BLOB NOT NULL,
      sequence TEXT,
      PRIMARY KEY (topic, retirement)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS daily_budget (
      bucket TEXT NOT NULL,
      day TEXT NOT NULL,
      used INTEGER NOT NULL,
      PRIMARY KEY (bucket, day)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS market_events (
      tx TEXT PRIMARY KEY,
      consensus_timestamp TEXT NOT NULL,
      evidence TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS ens_price_attempts (
      label TEXT NOT NULL,
      epoch INTEGER NOT NULL,
      hash TEXT NOT NULL UNIQUE,
      resolver TEXT NOT NULL,
      delegate TEXT NOT NULL,
      signed TEXT NOT NULL,
      outcome TEXT,
      PRIMARY KEY (label, epoch)
    ) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS ens_price_pending_label ON ens_price_attempts(label) WHERE outcome IS NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS ens_price_pending_delegate ON ens_price_attempts(delegate) WHERE outcome IS NULL;
    CREATE TABLE IF NOT EXISTS market_event_payments (
      market TEXT NOT NULL REFERENCES market_events(tx),
      settlement TEXT NOT NULL REFERENCES settlements(tx),
      PRIMARY KEY (market, settlement)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS market_publications (
      topic TEXT NOT NULL,
      market TEXT NOT NULL REFERENCES market_events(tx),
      tx TEXT NOT NULL,
      signed_transaction BLOB NOT NULL,
      sequence TEXT,
      PRIMARY KEY (topic, market)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS hbar_forecasts (
      account TEXT NOT NULL,
      target INTEGER NOT NULL,
      forecast TEXT NOT NULL,
      target_usd REAL,
      brier REAL,
      PRIMARY KEY (account, target)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS hbar_forecast_payments (
      tx TEXT PRIMARY KEY REFERENCES settlements(tx),
      account TEXT NOT NULL,
      target INTEGER NOT NULL,
      FOREIGN KEY (account, target) REFERENCES hbar_forecasts(account, target)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS hbar_forecast_payment_target ON hbar_forecast_payments(account, target);
    CREATE TABLE IF NOT EXISTS treasury_swaps (
      hash TEXT PRIMARY KEY,
      owner TEXT NOT NULL,
      input_tinybar TEXT NOT NULL,
      minimum_sauce TEXT NOT NULL,
      fee_cap TEXT NOT NULL,
      tx TEXT UNIQUE,
      consensus_timestamp TEXT,
      evidence TEXT
    ) STRICT;
    CREATE TABLE IF NOT EXISTS treasury_swap_failures (
      hash TEXT PRIMARY KEY REFERENCES treasury_swaps(hash),
      consensus_timestamp TEXT NOT NULL,
      result TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS treasury_swap_dispatch (
      hash TEXT PRIMARY KEY REFERENCES treasury_swaps(hash),
      deadline INTEGER NOT NULL,
      claimed_at INTEGER,
      expired_at INTEGER
    ) STRICT;
    CREATE TABLE IF NOT EXISTS treasury_advice (
      hash TEXT PRIMARY KEY REFERENCES treasury_swaps(hash),
      epoch INTEGER NOT NULL,
      decision TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS treasury_advice_runs (
      epoch INTEGER PRIMARY KEY,
      owner TEXT NOT NULL,
      treasury_account TEXT NOT NULL,
      token_id TEXT NOT NULL,
      advisers TEXT NOT NULL,
      started_at INTEGER NOT NULL,
      outcome TEXT,
      guard TEXT
    ) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS treasury_collecting_owner ON treasury_advice_runs(owner) WHERE outcome IS NULL;
    CREATE TABLE IF NOT EXISTS treasury_advice_payments (
      tx TEXT PRIMARY KEY,
      epoch INTEGER NOT NULL REFERENCES treasury_advice_runs(epoch),
      sender TEXT NOT NULL,
      recipient TEXT NOT NULL,
      tinybar TEXT NOT NULL,
      valid_start INTEGER,
      valid_through INTEGER,
      expired INTEGER NOT NULL DEFAULT 0,
      opinion TEXT
    ) STRICT;
    CREATE TABLE IF NOT EXISTS treasury_publications (
      topic TEXT NOT NULL,
      swap TEXT NOT NULL REFERENCES treasury_swaps(tx),
      tx TEXT NOT NULL,
      signed_transaction BLOB NOT NULL,
      sequence TEXT,
      PRIMARY KEY (topic, swap)
    ) STRICT;
  `);

  const saveForecast = db.prepare("INSERT INTO hbar_forecasts (account, target, forecast) VALUES (?, ?, ?) ON CONFLICT DO NOTHING");
  const getForecast = db.prepare("SELECT forecast FROM hbar_forecasts WHERE account = ? AND target = ?");
  const noteForecastPayment = db.prepare("INSERT INTO hbar_forecast_payments VALUES (?, ?, ?) ON CONFLICT DO NOTHING");
  const eligibleForecastPayments = `FROM hbar_forecast_payments p JOIN settlements s ON s.tx = p.tx
    WHERE p.account = f.account AND p.target = f.target AND s.consensus_timestamp IS NOT NULL
      AND CAST(s.consensus_timestamp AS INTEGER) >= json_extract(f.forecast, '$.baselineAt')
      AND CAST(s.consensus_timestamp AS INTEGER) < f.target`;
  const eligibleForecast = `EXISTS (SELECT 1 ${eligibleForecastPayments})`;
  const ungradedForecasts = db.prepare(`SELECT account, forecast FROM hbar_forecasts f
    WHERE brier IS NULL AND target <= ? AND ${eligibleForecast}`);
  const grade = db.prepare(`UPDATE hbar_forecasts AS f SET target_usd = ?, brier = ?
    WHERE account = ? AND target = ? AND brier IS NULL AND ${eligibleForecast}`);
  const trackRecord = db.prepare(`SELECT COUNT(brier) AS count, AVG(brier) AS brier FROM hbar_forecasts f
    WHERE account = ? AND target <= ? AND ${eligibleForecast}`);
  const latestGradedForecast = db.prepare(`
    SELECT f.forecast, f.target_usd, f.brier, s.tx, s.consensus_timestamp
    FROM hbar_forecasts f JOIN hbar_forecast_payments p ON p.tx = (
      SELECT p.tx ${eligibleForecastPayments} ORDER BY s.consensus_timestamp, p.tx LIMIT 1
    ) JOIN settlements s ON s.tx = p.tx
    WHERE f.account = ? AND f.target <= ? AND f.brier IS NOT NULL
    ORDER BY f.target DESC LIMIT 1
  `);

  const linkMarketPayment = db.prepare("INSERT INTO market_event_payments (market, settlement) VALUES (?, ?)");
  const saveMarketEvent = db.prepare("INSERT INTO market_events VALUES (?, ?, ?) ON CONFLICT DO NOTHING");
  const publishedDecisions = db.prepare(`
    SELECT e.tx, e.evidence, p.sequence, s.evidence AS swap_evidence
    FROM market_events e JOIN market_publications p ON p.market = e.tx
    LEFT JOIN treasury_swaps s ON s.hash = lower(json_extract(e.evidence, '$.swap'))
    WHERE p.topic = ? AND p.sequence IS NOT NULL AND json_extract(e.evidence, '$.event') = 'DECISION'
      AND json_type(e.evidence, '$.epoch') = 'integer' AND json_type(e.evidence, '$.guard') = 'text'
    ORDER BY e.consensus_timestamp DESC, e.tx DESC LIMIT 30
  `);
  const verifiedMarketPayments = db.prepare(`
    SELECT r.tx, r.recipient, r.tinybar
    FROM market_event_payments p JOIN settlements r ON r.tx = p.settlement
    WHERE p.market = ? AND r.consensus_timestamp IS NOT NULL ORDER BY r.recipient, r.tx
  `);
  const getOne = db.prepare("SELECT * FROM settlements WHERE tx = ?");
  const add = db.prepare("INSERT INTO settlements (tx, sender, recipient, tinybar, kind) VALUES (?, ?, ?, ?, ?) ON CONFLICT(tx) DO NOTHING");
  const mark = db.prepare("UPDATE settlements SET consensus_timestamp = ? WHERE tx = ? AND consensus_timestamp IS NULL");
  const attempt = db.prepare("UPDATE settlements SET attempted_at = ? WHERE tx = ?");
  const pending = db.prepare("SELECT * FROM settlements WHERE consensus_timestamp IS NULL ORDER BY attempted_at LIMIT 10");
  const verifiedReport = db.prepare(`
    SELECT s.*, p.sequence AS hcs_sequence
    FROM settlements s LEFT JOIN publications p ON p.settlement = s.tx AND p.topic = ?
    WHERE s.consensus_timestamp IS NOT NULL
  `);
  const pendingReport = db.prepare("SELECT * FROM settlements WHERE consensus_timestamp IS NULL ORDER BY tx LIMIT 100");
  const noteRelay = db.prepare(`INSERT INTO wallet_relays (tx, sender, recipient, tinybar, valid_start, valid_through)
    VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(tx) DO NOTHING`);
  const relayColumns = "*, 'revenue' AS kind, NULL AS consensus_timestamp";
  const getRelay = db.prepare(`SELECT ${relayColumns} FROM wallet_relays WHERE tx = ?`);
  const pendingRelays = db.prepare(`SELECT ${relayColumns} FROM wallet_relays ORDER BY attempted_at LIMIT 10`);
  const windowRelays = db.prepare(`SELECT ${relayColumns} FROM wallet_relays
    WHERE valid_start < ? AND valid_through >= ? ORDER BY attempted_at`);
  const checkRelay = db.prepare("UPDATE wallet_relays SET attempted_at = ? WHERE tx = ?");
  const clearRelay = db.prepare("DELETE FROM wallet_relays WHERE tx = ?");
  const saveWalletReport = db.prepare("INSERT INTO wallet_reports VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING");
  const saveWalletReportOrigin = db.prepare("INSERT INTO wallet_report_origins VALUES (?, ?)");
  const pruneWalletReports = db.prepare("DELETE FROM wallet_reports WHERE expires_at <= ?");
  const getWalletReport = db.prepare(`
    SELECT r.report, s.consensus_timestamp FROM wallet_reports r
    LEFT JOIN settlements s ON s.tx = r.tx AND s.sender = r.sender AND s.recipient = r.recipient
      AND s.tinybar = r.tinybar AND s.kind = 'revenue'
    WHERE r.tx = ? AND r.session_hash = ? AND r.expires_at > ?
  `);
  const hasSettledWalletReport = db.prepare(`
    SELECT 1 FROM wallet_reports r
    JOIN wallet_report_origins o ON o.tx = r.tx
    JOIN settlements s ON s.tx = r.tx AND s.sender = r.sender AND s.recipient = r.recipient
      AND s.tinybar = r.tinybar AND s.kind = 'revenue'
    WHERE r.tx = ? AND o.origin = ? AND r.expires_at > ? AND s.consensus_timestamp IS NOT NULL
  `);

  const getVerifiedWalletCheckout = db.prepare("SELECT 1 FROM verified_wallet_checkouts WHERE tx = ? AND origin = ?");

  const reserve = db.prepare(`
    INSERT INTO daily_budget (bucket, day, used) VALUES (?, ?, ?)
    ON CONFLICT(bucket, day) DO UPDATE SET used = used + excluded.used
    WHERE used <= ? - excluded.used
  `);

  const windowed = db.prepare(`
    SELECT * FROM settlements WHERE consensus_timestamp >= ? AND consensus_timestamp < ?
  `);
  const pendingInWindow = db.prepare(`
    SELECT * FROM settlements WHERE consensus_timestamp IS NULL
      AND CAST(substr(tx, instr(tx, '-') + 1) AS INTEGER) >= ?
      AND CAST(substr(tx, instr(tx, '-') + 1) AS INTEGER) < ?
    ORDER BY attempted_at, tx
  `);
  const latestEpoch = db.prepare("SELECT decision FROM selector_epochs ORDER BY epoch DESC LIMIT 1");
  const recentEpochs = db.prepare("SELECT decision FROM selector_epochs ORDER BY epoch DESC LIMIT 30");
  const recordEpoch = db.prepare("INSERT INTO selector_epochs VALUES (?, ?) ON CONFLICT(epoch) DO NOTHING");

  const epochById = db.prepare("SELECT decision FROM selector_epochs WHERE epoch = ?");
  const epochPublication = db.prepare("SELECT sequence FROM epoch_publications WHERE epoch = ? AND topic = ? AND sequence IS NOT NULL");
  const birthPublication = db.prepare("SELECT sequence FROM birth_publications WHERE birth = ? AND topic = ? AND sequence IS NOT NULL");
  const bootstrapPublication = db.prepare("SELECT sequence FROM bootstrap_publications WHERE bootstrap = ? AND topic = ? AND sequence IS NOT NULL");
  const retirementPublication = db.prepare("SELECT sequence FROM retirement_publications WHERE retirement = ? AND topic = ? AND sequence IS NOT NULL");

  function confirmedPublication(query: StatementSync, reference: number | string, topic?: string) {
    if (!topic) return null;
    const row = query.get(reference, topic);
    return row ? { topic, sequence: row.sequence as string } : null;
  }
  const publishedEpoch = (epoch: number, topic?: string) => confirmedPublication(epochPublication, epoch, topic);

  function epochJson(id: number): string | undefined {
    return epochById.get(id)?.decision as string | undefined;
  }
  const addBirth = db.prepare(`
    INSERT INTO fleet_births (epoch, label, parent, wallet, seed, price, tx, signed)
    SELECT ?, ?, ?, ?, ?, ?, ?, ? FROM selector_epochs WHERE epoch = ?
    ON CONFLICT(epoch) DO NOTHING
  `);
  const getBirth = db.prepare("SELECT * FROM fleet_births WHERE epoch = ?");
  const listBirths = db.prepare("SELECT * FROM fleet_births ORDER BY epoch DESC LIMIT 30");
  const pendingBirths = db.prepare("SELECT * FROM fleet_births WHERE account IS NULL ORDER BY epoch DESC LIMIT 10");
  const listBootstraps = db.prepare("SELECT evidence FROM fleet_bootstraps ORDER BY consensus_timestamp DESC LIMIT 30");
  const existingBootstrap = db.prepare("SELECT evidence FROM fleet_bootstraps WHERE tx = ? OR label = ? OR account = ?");
  const saveBootstrap = db.prepare("INSERT INTO fleet_bootstraps VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING");
  const birthByAgent = db.prepare("SELECT label, account, consensus_timestamp, price FROM fleet_births WHERE label = ? OR account = ?");
  const confirmBirth = db.prepare(`
    UPDATE fleet_births SET account = ?, consensus_timestamp = ?
    WHERE epoch = ? AND tx = ? AND account IS NULL
  `);

  function birth(row: Record<string, unknown>): FleetBirth {
    return {
      epoch: row.epoch as number, label: row.label as string, parent: row.parent as string,
      wallet: row.wallet as string, seedTinybar: row.seed as string, priceTinybar: row.price as string,
      transaction: row.tx as string, account: row.account as string | null,
      consensusTimestamp: row.consensus_timestamp as string | null,
    };
  }

  const retiredAccounts = db.prepare("SELECT label, account FROM fleet_retirements");
  const retirements = db.prepare("SELECT * FROM fleet_retirements ORDER BY consensus_timestamp DESC");
  const getRetirement = db.prepare("SELECT * FROM fleet_retirements WHERE account = ?");
  const insertRetirement = db.prepare(`
    INSERT INTO fleet_retirements (account, epoch, label, treasury, tx, consensus_timestamp, swept)
    SELECT ?, ?, ?, ?, ?, ?, ? FROM selector_epochs WHERE epoch = ?
    ON CONFLICT(account) DO NOTHING
  `);

  function retirement(row: Record<string, unknown>): FleetRetirement {
    return {
      epoch: row.epoch as number, account: row.account as string, label: row.label as string,
      treasury: row.treasury as string, transaction: row.tx as string,
      consensusTimestamp: row.consensus_timestamp as string, sweptTinybar: row.swept as string,
    };
  }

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
      ...(typeof row.hcs_sequence === "string" ? { hcsSequence: row.hcs_sequence } : {}),
    };
  }

  function* reportEntries(topic?: string) {
    for (const row of verifiedReport.iterate(topic ?? null)) yield entry(row);
    for (const row of pendingReport.iterate()) yield entry(row);
  }

  async function reconcileReceipts(receipts: LedgerEntry[], get: typeof fetch) {
    for (const receipt of receipts) {
      attempt.run(Date.now(), receipt.transaction);
      const url = `https://testnet.mirrornode.hedera.com/api/v1/transactions/${receipt.transaction}`;
      const response = await get(url, { signal: AbortSignal.timeout(5000) }).catch(() => undefined);
      if (!response?.ok) continue;
      const timestamp = verifyTransfer(await response.json().catch(() => null), receipt);
      if (timestamp) mark.run(timestamp, receipt.transaction);
    }
  }

  function publicationQueue<Entry>(
    table: "settlements" | "fleet_births" | "fleet_bootstraps" | "fleet_retirements" | "selector_epochs" | "treasury_swaps" | "market_events",
    outbox: "publications" | "birth_publications" | "bootstrap_publications" | "retirement_publications" | "epoch_publications" | "treasury_publications" | "market_publications",
    reference: "settlement" | "birth" | "bootstrap" | "retirement" | "epoch" | "swap" | "market",
    read: (row: Record<string, unknown>) => Entry,
  ) {
    const epoch = reference === "epoch";
    const key = epoch ? "epoch" : "tx";
    const eligible = reference === "market" ? `NOT EXISTS (
      SELECT 1 FROM market_event_payments p JOIN settlements r ON r.tx = p.settlement
      WHERE p.market = s.tx AND r.consensus_timestamp IS NULL
    )` : epoch ? "1" : "s.consensus_timestamp IS NOT NULL";
    const order = epoch ? "s.epoch" : "s.consensus_timestamp, s.tx";
    const next = db.prepare(`
      SELECT s.*, p.tx AS publication_tx, p.signed_transaction
      FROM ${table} AS s
      LEFT JOIN ${outbox} AS p ON p.${reference} = s.${key} AND p.topic = ?
      WHERE ${eligible} AND p.sequence IS NULL
      ORDER BY p.tx IS NULL, ${order}
      LIMIT 1
    `);
    const prepare = db.prepare(`
      INSERT INTO ${outbox} (topic, ${reference}, tx, signed_transaction)
      SELECT ?, s.${key}, ?, ? FROM ${table} s WHERE s.${key} = ? AND ${eligible}
      ON CONFLICT(topic, ${reference}) DO NOTHING
    `);
    const replace = db.prepare(`
      UPDATE ${outbox} SET tx = ?, signed_transaction = ?
      WHERE topic = ? AND ${reference} = ? AND tx = ? AND sequence IS NULL
    `);
    const complete = db.prepare(`
      UPDATE ${outbox} SET sequence = ? WHERE topic = ? AND ${reference} = ? AND tx = ? AND sequence IS NULL
    `);
    return {
      next(topic: string) {
        const row = next.get(topic);
        return row ? {
          entry: read(row),
          source: row[key] as string | number,
          transaction: row.publication_tx as string | null,
          signed: row.signed_transaction as Uint8Array | null,
        } : undefined;
      },
      prepare(topic: string, source: string | number, transaction: string, signed: Uint8Array) {
        return prepare.run(topic, normalizeTransactionId(transaction), signed, source).changes === 1;
      },
      replace(topic: string, source: string | number, previous: string, transaction: string, signed: Uint8Array) {
        return replace.run(normalizeTransactionId(transaction), signed, topic, source, normalizeTransactionId(previous)).changes === 1;
      },
      complete(topic: string, source: string | number, transaction: string, sequence: string) {
        if (!/^[1-9]\d*$/.test(sequence)) throw new Error("Invalid HCS sequence");
        return complete.run(sequence, topic, source, normalizeTransactionId(transaction)).changes === 1;
      },
    };
  }

  const unresolvedSwap = `tx IS NULL
    AND NOT EXISTS (SELECT 1 FROM treasury_swap_failures WHERE hash = treasury_swaps.hash)
    AND NOT EXISTS (SELECT 1 FROM treasury_swap_dispatch WHERE hash = treasury_swaps.hash AND expired_at IS NOT NULL)`;
  const pendingSwaps = db.prepare(`SELECT hash, owner FROM treasury_swaps WHERE ${unresolvedSwap} ORDER BY rowid LIMIT 10`);
  const pendingSwapFor = db.prepare(`SELECT hash FROM treasury_swaps WHERE lower(owner) = ? AND ${unresolvedSwap} LIMIT 1`);
  const failSwap = db.prepare(`INSERT INTO treasury_swap_failures (hash, consensus_timestamp, result)
    SELECT hash, ?, ? FROM treasury_swaps WHERE hash = ? AND lower(owner) = ? AND ${unresolvedSwap}`);
  const noteSwap = db.prepare(`INSERT INTO treasury_swaps (hash, owner, input_tinybar, minimum_sauce, fee_cap)
    VALUES (?, ?, ?, ?, ?) ON CONFLICT(hash) DO NOTHING`);
  const prepareSwapDispatch = db.prepare("INSERT INTO treasury_swap_dispatch (hash, deadline) VALUES (?, ?)");
  const claimSwapDispatch = db.prepare(`
    UPDATE treasury_swap_dispatch SET claimed_at = ?
    WHERE hash = ? AND claimed_at IS NULL AND expired_at IS NULL AND deadline > ?
      AND EXISTS (SELECT 1 FROM treasury_swaps WHERE hash = treasury_swap_dispatch.hash AND ${unresolvedSwap})
  `);
  const expireSwapDispatches = db.prepare(`
    UPDATE treasury_swap_dispatch SET expired_at = ?
    WHERE claimed_at IS NULL AND expired_at IS NULL AND deadline <= ?
      AND EXISTS (SELECT 1 FROM treasury_swaps WHERE hash = treasury_swap_dispatch.hash AND ${unresolvedSwap})
    RETURNING hash
  `);
  const noteAdvice = db.prepare("INSERT INTO treasury_advice VALUES (?, ?, ?)");
  const getAdvice = db.prepare("SELECT epoch, decision FROM treasury_advice WHERE hash = ?");
  const startAdviceRun = db.prepare("INSERT INTO treasury_advice_runs VALUES (?, ?, ?, ?, ?, ?, NULL, NULL) ON CONFLICT DO NOTHING");
  const openAdviceRun = db.prepare("SELECT * FROM treasury_advice_runs WHERE epoch = ? AND outcome IS NULL");
  const openAdviceForOwner = db.prepare("SELECT epoch FROM treasury_advice_runs WHERE owner = ? AND outcome IS NULL");
  const unresolvedAbstentions = `outcome = 'abstained' AND NOT EXISTS (
    SELECT 1 FROM market_events WHERE tx = 'decision:' || treasury_advice_runs.epoch
  )`;
  const pendingAbstentions = db.prepare(`SELECT * FROM treasury_advice_runs WHERE ${unresolvedAbstentions}`);
  const listAdviceWork = db.prepare(`SELECT epoch FROM treasury_advice_runs WHERE outcome IS NULL OR (${unresolvedAbstentions}) LIMIT 1`);
  const expiredAdviceRuns = db.prepare("SELECT epoch FROM treasury_advice_runs WHERE outcome IS NULL AND started_at <= ?");
  const closeAdviceRun = db.prepare("UPDATE treasury_advice_runs SET outcome = ?, guard = ? WHERE epoch = ? AND outcome IS NULL");
  const linkAdvicePayment = db.prepare(`INSERT INTO treasury_advice_payments (tx, epoch, sender, recipient, tinybar, valid_start, valid_through)
    VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`);
  const advicePaymentRun = db.prepare("SELECT * FROM treasury_advice_payments WHERE tx = ?");
  const saveAdviceOpinion = db.prepare("UPDATE treasury_advice_payments SET opinion = ? WHERE epoch = ? AND tx = ? AND opinion IS NULL");
  const advicePayments = db.prepare(`SELECT p.*, s.tx AS recorded_tx, s.consensus_timestamp FROM treasury_advice_payments p
    LEFT JOIN settlements s ON s.tx = p.tx WHERE p.epoch = ? ORDER BY p.rowid`);
  const pendingAdviceRelays = db.prepare(`SELECT p.*, 'cost' AS kind, NULL AS consensus_timestamp FROM treasury_advice_payments p
    LEFT JOIN settlements s ON s.tx = p.tx WHERE p.expired = 0 AND p.valid_through IS NOT NULL AND s.tx IS NULL ORDER BY p.valid_through LIMIT 10`);
  const unresolvedAdviceForOwner = db.prepare(`SELECT p.tx FROM treasury_advice_payments p
    JOIN treasury_advice_runs r ON p.epoch = r.epoch LEFT JOIN settlements s ON s.tx = p.tx
    WHERE r.owner = ? AND p.expired = 0 AND s.consensus_timestamp IS NULL LIMIT 1`);
  const expireAdviceRelay = db.prepare("UPDATE treasury_advice_payments SET expired = 1 WHERE tx = ?");
  function atomic<Result>(work: () => Result) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  function enqueueMarketEvent(id: string, observedAt: string, event: Record<string, unknown>, payments: ReadonlyArray<string>) {
    const evidence = JSON.stringify(event);
    if (Buffer.byteLength(evidence) > 950) throw new Error("Market event exceeds one HCS message");
    if (!saveMarketEvent.run(id, observedAt, evidence).changes) return false;
    for (const transaction of new Set(payments.map(normalizeTransactionId))) {
      if (!getOne.get(transaction)) throw new Error("The audit event references an unknown payment");
      linkMarketPayment.run(id, transaction);
    }
    return true;
  }

  function adviceSnapshot(epoch: number) {
    const rows = advicePayments.all(epoch);
    return {
      rows, payments: rows.filter((row) => row.recorded_tx).map((row) => row.tx as string),
      opinions: rows.flatMap((row) => typeof row.opinion === "string" ? [JSON.parse(row.opinion)] : []),
      pendingRelay: rows.some((row) => !row.recorded_tx && row.expired !== 1),
    };
  }

  function enqueueAbstention(run: Record<string, unknown>, now: Date) {
    const epoch = run.epoch as number;
    const { opinions, payments, pendingRelay } = adviceSnapshot(epoch);
    if (pendingRelay) return;
    const seconds = Math.floor(now.getTime() / 1000);
    const nanos = String(now.getTime() % 1000).padStart(3, "0") + "000000";
    enqueueMarketEvent(`decision:${epoch}`, `${seconds}.${nanos}`, {
      event: "DECISION", epoch, tokenId: run.token_id, advisers: JSON.parse(run.advisers as string),
      opinions, payments, guard: run.guard, swap: null,
    }, payments);
  }

  function stopAdviceRun(epoch: number, guard: string, now: Date) {
    const run = openAdviceRun.get(epoch);
    if (!run) return false;
    const message = guard.slice(0, 90);
    if (!closeAdviceRun.run("abstained", message, epoch).changes) return false;
    enqueueAbstention({ ...run, guard: message }, now);
    return true;
  }

  function noteAdvicePayment(epoch: number, payment: Settlement, relay?: WalletRelay) {
    const tx = normalizeTransactionId(payment.transaction);
    const run = openAdviceRun.get(epoch);
    if (!run || payment.kind !== "cost" || payment.from !== run.treasury_account ||
        !(JSON.parse(run.advisers as string) as string[]).includes(payment.to)) throw new Error("Advice payment does not match an open treasury decision");
    if (advicePayments.all(epoch).some((row) => row.recipient === payment.to && row.tx !== tx)) {
      throw new Error("This Quant already received payment for the decision");
    }
    linkAdvicePayment.run(tx, epoch, payment.from, payment.to, payment.amountTinybar, relay?.validStart ?? null, relay?.validThrough ?? null);
    const saved = advicePaymentRun.get(tx);
    if (saved?.epoch !== epoch || saved.sender !== payment.from || saved.recipient !== payment.to || saved.tinybar !== payment.amountTinybar ||
        (relay && (saved.valid_start !== relay.validStart || saved.valid_through !== relay.validThrough))) {
      throw new Error("Advice payment does not match its recorded transaction");
    }
  }
  const getSwap = db.prepare("SELECT * FROM treasury_swaps WHERE hash = ?");
  const verifySwap = db.prepare(`UPDATE treasury_swaps SET tx = ?, consensus_timestamp = ?, evidence = ?
    WHERE hash = ? AND ${unresolvedSwap}`);

  const ensPrices = db.prepare("SELECT label, epoch, hash, resolver, delegate, signed FROM ens_price_attempts WHERE outcome IS NULL");
  const saveEnsPrice = db.prepare(`INSERT INTO ens_price_attempts (label, epoch, hash, resolver, delegate, signed)
    VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`);
  const finishEnsPrice = db.prepare("UPDATE ens_price_attempts SET outcome = ?, signed = '' WHERE hash = ? AND outcome IS NULL");
  function settlement(transaction: string) {
    const tx = normalizeTransactionId(transaction);
    const row = getOne.get(tx) ?? getRelay.get(tx);
    return row ? entry(row) : null;
  }

  function recordSettlement(settlement: Settlement) {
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
  }

  async function checkRelayOutcome(receipt: LedgerEntry, row: Record<string, unknown>, get: typeof fetch) {
    const url = `${testnetMirror}/transactions/${receipt.transaction}`;
    async function observe() {
      const response = await get(url, { signal: AbortSignal.timeout(5000), redirect: "error" }).catch(() => undefined);
      if (response?.status === 404) return { indexed: true };
      if (!response?.ok) return { indexed: false };
      const body: unknown = await response.json().catch(() => null);
      if (!record(body) || !Array.isArray(body.transactions)) return { indexed: false };
      const timestamp = verifyTransfer(body, receipt);
      const second = timestamp ? Number(timestamp.split(".")[0]) : NaN;
      return { indexed: true, timestamp: second >= Number(row.valid_start) && second <= Number(row.valid_through)
        ? timestamp : undefined };
    }
    let observation = await observe();
    let expired = false;
    const watermark = Number(row.valid_through) + mirrorIndexingGraceSeconds + 1;
    if (observation.indexed && !observation.timestamp && Math.floor(Date.now() / 1000) >= watermark &&
        await mirrorReachedWatermark(watermark, get).catch(() => false)) {
      observation = await observe();
      expired = observation.indexed && !observation.timestamp;
    }
    return { timestamp: observation.timestamp, expired };
  }

  async function reconcileRelays(rows: Record<string, unknown>[], get: typeof fetch) {
    for (const row of rows) {
      const receipt = entry(row);
      const tx = receipt.transaction;
      if (getOne.get(tx)) {
        clearRelay.run(tx);
        continue;
      }
      checkRelay.run(Date.now(), tx);
      const { timestamp, expired } = await checkRelayOutcome(receipt, row, get);
      if (timestamp) {
        atomic(() => {
          recordSettlement(receipt);
          mark.run(timestamp, tx);
          clearRelay.run(tx);
        });
      } else if (expired) clearRelay.run(tx);
    }
  }
  return {
    beginTreasuryAdvice(epoch: number, owner: string, treasury: string, tokenId: string, advisers: string[], now = new Date()) {
      if (advisers.length !== 2 || new Set(advisers).size !== 2 || advisers.includes(treasury)) throw new Error("Treasury advice requires two distinct Quants");
      const address = owner.toLowerCase();
      return atomic(() => !pendingSwapFor.get(address) && !unresolvedAdviceForOwner.get(address) &&
        startAdviceRun.run(epoch, address, treasury, tokenId, JSON.stringify(advisers), now.getTime()).changes === 1);
    },
    recordTreasuryAdviceIntent(epoch: number, relay: WalletRelay) {
      return atomic(() => noteAdvicePayment(epoch, relay, relay));
    },
    recordTreasuryAdvicePayment(epoch: number, payment: Settlement) {
      return atomic(() => {
        noteAdvicePayment(epoch, payment);
        recordSettlement(payment);
      });
    },
    recordTreasuryAdviceOpinion(epoch: number, transaction: string, opinion: Record<string, unknown>) {
      const tx = normalizeTransactionId(transaction);
      return atomic(() => {
        if (!openAdviceRun.get(epoch) || !saveAdviceOpinion.run(JSON.stringify(opinion), epoch, tx).changes) {
          throw new Error("Advice opinion does not match a recorded paid request");
        }
      });
    },
    hasTreasuryAdviceWork() {
      return listAdviceWork.get() !== undefined;
    },
    stopTreasuryAdvice(epoch: number, guard: string, now = new Date()) {
      return atomic(() => stopAdviceRun(epoch, guard, now));
    },
    recoverTreasuryAdvice(now = new Date()) {
      return atomic(() => expiredAdviceRuns.all(now.getTime() - 300_000).filter(({ epoch }) =>
        stopAdviceRun(epoch as number, "Decision interrupted before a swap was prepared", now)).length);
    },
    async reconcileTreasuryAdviceRelays(get = fetch) {
      for (const row of pendingAdviceRelays.all()) {
        const receipt = entry(row);
        const { timestamp, expired } = await checkRelayOutcome(receipt, row, get);
        if (timestamp) {
          atomic(() => {
            recordSettlement(receipt);
            mark.run(timestamp, receipt.transaction);
          });
        } else if (expired) expireAdviceRelay.run(receipt.transaction);
      }
      atomic(() => { for (const run of pendingAbstentions.all()) enqueueAbstention(run, new Date()); });
    },
    async reconcileTransactions(transactions: string[], get = fetch) {
      const pending = transactions.flatMap((transaction) => {
        const receipt = settlement(transaction);
        return receipt && !receipt.consensusTimestamp ? [receipt] : [];
      });
      await reconcileReceipts(pending, get);
    },
    noteWalletRelay(item: WalletRelay) {
      const tx = normalizeTransactionId(item.transaction);
      if (getOne.get(tx)) return;
      if (noteRelay.run(tx, item.from, item.to, item.amountTinybar, item.validStart, item.validThrough).changes) return;
      const existing = getRelay.get(tx);
      if (!existing || existing.sender !== item.from || existing.recipient !== item.to || existing.tinybar !== item.amountTinybar ||
          existing.valid_start !== item.validStart || existing.valid_through !== item.validThrough) {
        throw new Error("Conflicting wallet relay details for an existing transaction");
      }
    },
    saveWalletReport(payment: WalletRelay, sessionHash: string, report: TokenReport, lifetimeMs: number, origin?: string) {
      atomic(() => {
        const now = Date.now();
        if (getOne.get(payment.transaction) || Math.floor(now / 1000) > payment.validThrough) return;
        pruneWalletReports.run(now);
        const inserted = saveWalletReport.run(payment.transaction, sessionHash, payment.from, payment.to, payment.amountTinybar,
          now + lifetimeMs, JSON.stringify(report)).changes;
        if (inserted && origin) saveWalletReportOrigin.run(payment.transaction, origin);
      });
    },
    recoverWalletReport(transaction: string, sessionHash: string, now = Date.now()) {
      const row = getWalletReport.get(transaction, sessionHash, now);
      if (!row) return;
      return row.consensus_timestamp ? { report: JSON.parse(row.report as string) as TokenReport } : { report: null };
    },
    hasSettledWalletReport(transaction: string, origin: string, now = Date.now()) {
      return Boolean(hasSettledWalletReport.get(transaction, origin, now));
    },
    hasVerifiedWalletCheckout(transaction: string, origin: string) {
      return Boolean(getVerifiedWalletCheckout.get(transaction, origin));
    },
    pendingEnsPrices() {
      return ensPrices.all().map((row) => ({
        label: row.label as string, epoch: row.epoch as number, hash: row.hash as `0x${string}`,
        resolver: row.resolver as `0x${string}`, delegate: row.delegate as `0x${string}`, signed: row.signed as `0x${string}`,
      }));
    },
    prepareEnsPrice(tryPrice: { label: string; epoch: number; hash: string; resolver: string; delegate: string; signed: string }) {
      return saveEnsPrice.run(tryPrice.label, tryPrice.epoch, tryPrice.hash, tryPrice.resolver, tryPrice.delegate, tryPrice.signed).changes === 1;
    },
    finishEnsPrice(hash: string, outcome: "verified" | "reverted" | "late" | "replaced") {
      return finishEnsPrice.run(outcome, hash).changes === 1;
    },
    noteTreasurySwap(hash: string, owner: string, input: bigint, minimum: bigint, feeCap: bigint,
      advice?: { epoch: number; decision: Record<string, unknown> }, deadline?: number) {
      if (!/^0x[a-f0-9]{64}$/i.test(hash) || !/^0x[a-f0-9]{40}$/i.test(owner) || input <= 0n || minimum <= 0n || feeCap <= 0n) {
        throw new Error("Invalid submitted treasury swap");
      }
      if (deadline !== undefined && (!Number.isSafeInteger(deadline) || deadline <= 0)) throw new Error("Invalid treasury swap deadline");
      return atomic(() => {
        const address = owner.toLowerCase();
        if (pendingSwapFor.get(address) || (!advice && (openAdviceForOwner.get(address) || unresolvedAdviceForOwner.get(address)))) return false;
        const run = advice && openAdviceRun.get(advice.epoch);
        const batch = advice && adviceSnapshot(advice.epoch);
        if (advice && (!run || run.owner !== address || batch?.rows.length !== 2 ||
            batch.opinions.length !== 2 || batch.rows.some((row) => !row.consensus_timestamp))) return false;
        const saved = noteSwap.run(hash.toLowerCase(), owner, String(input), String(minimum), String(feeCap)).changes === 1;
        if (saved && deadline !== undefined) prepareSwapDispatch.run(hash.toLowerCase(), deadline);
        if (saved && advice && batch) {
          const event = JSON.stringify({ event: "DECISION", ...advice.decision, epoch: advice.epoch, swap: hash,
            opinions: batch.opinions, payments: batch.payments });
          if (Buffer.byteLength(event) > 950) throw new Error("Market event exceeds one HCS message");
          noteAdvice.run(hash.toLowerCase(), advice.epoch, event);
          closeAdviceRun.run("swap prepared", null, advice.epoch);
        }
        return saved;
      });
    },
    claimTreasurySwapDispatch(hash: string, now = new Date()) {
      const seconds = Math.floor(now.getTime() / 1000);
      return claimSwapDispatch.run(seconds, hash.toLowerCase(), seconds).changes === 1;
    },
    expireUnsentTreasurySwaps(now = new Date()) {
      const seconds = Math.floor(now.getTime() / 1000);
      return atomic(() => {
        const expired = expireSwapDispatches.all(seconds, seconds);
        for (const { hash } of expired) {
          const advice = getAdvice.get(hash as string);
          if (!advice) continue;
          const decision = JSON.parse(advice.decision as string);
          const timestamp = `${seconds}.${String(now.getTime() % 1000).padStart(3, "0")}000000`;
          enqueueMarketEvent(`decision:${advice.epoch}`, timestamp, {
            ...decision, swap: null, guard: "Prepared swap expired before relay",
          }, decision.payments ?? []);
        }
        return expired.length;
      });
    },
    hasPendingTreasurySwap(owner: string) {
      return Boolean(pendingSwapFor.get(owner.toLowerCase()));
    },
    recordTreasurySwapFailure(failure: TreasurySwapFailure) {
      if (!timestampPattern.test(failure.consensusTimestamp) || failure.result === "SUCCESS" ||
          !/^[A-Z0-9_]{2,60}$/.test(failure.result)) throw new Error("Invalid treasury failure evidence");
      const hash = failure.hash.toLowerCase();
      return atomic(() => {
        if (!failSwap.run(failure.consensusTimestamp, failure.result, hash, failure.owner.toLowerCase()).changes) return false;
        const advice = getAdvice.get(hash);
        if (advice) {
          const attempted = JSON.parse(advice.decision as string);
          enqueueMarketEvent(`decision:${advice.epoch}`, failure.consensusTimestamp,
            { ...attempted, guard: "swap failed", result: failure.result }, attempted.payments ?? []);
        }
        return true;
      });
    },
    pendingTreasurySwaps() {
      return pendingSwaps.all().map((row) => ({ hash: row.hash as string, owner: row.owner as string }));
    },
    confirmTreasurySwap(settlement: TreasurySettlement) {
      const hash = settlement.hash.toLowerCase();
      const row = getSwap.get(hash);
      if (!row || settlement.inputTinybar !== row.input_tinybar || !timestampPattern.test(settlement.consensusTimestamp) ||
          !isEntityId(settlement.treasury) || settlement.treasury === "0.0.0" ||
          !/^[1-9]\d{0,17}$/.test(settlement.receivedSauceAtomic) || !/^\d{1,18}$/.test(settlement.chargedFeeTinybar) ||
          BigInt(settlement.receivedSauceAtomic) < BigInt(row.minimum_sauce as string) ||
          BigInt(settlement.chargedFeeTinybar) > BigInt(row.fee_cap as string)) {
        throw new Error("Verified transfers do not match the submitted treasury plan");
      }
      return atomic(() => {
        const verified = verifySwap.run(normalizeTransactionId(settlement.transaction), settlement.consensusTimestamp,
          JSON.stringify(settlement), hash).changes === 1;
        const advice = getAdvice.get(hash);
        if (verified && advice) {
          const event = JSON.parse(advice.decision as string);
          enqueueMarketEvent(`decision:${advice.epoch}`, settlement.consensusTimestamp, event, event.payments ?? []);
        }
        return verified;
      });
    },
    verifiedSettlement(transaction: string) {
      const receipt = settlement(transaction);
      return receipt?.consensusTimestamp ? receipt : undefined;
    },
    settlement,
    settledInWindow(from: number, until: number) {
      return windowed.all(`${from}.000000000`, `${until}.000000000`).map(entry);
    },
    async reconcileEpoch(from: number, until: number, accounts: ReadonlySet<string>, get = fetch) {
      const relevant = () => pendingInWindow.all(from - maxHederaValidDurationSeconds, until).map(entry).filter((receipt) =>
        receipt.kind === "cost" ? accounts.has(receipt.from) : receipt.classification === "independent" && accounts.has(receipt.to));
      const relevantRelays = () => windowRelays.all(until, from).filter((row) =>
        typeof row.recipient === "string" && accounts.has(row.recipient) && typeof row.sender === "string" &&
        classify(row.sender, row.recipient, "revenue") === "independent");
      await reconcileReceipts(relevant().slice(0, 10), get);
      await reconcileRelays(relevantRelays().slice(0, 10), get);
      return [...relevant().map(({ transaction }) => transaction), ...relevantRelays().map((row) => row.tx as string)];
    },
    recordMarketEvent(id: string, observedAt: string, event: { event: "PRICE" | "DECISION" } & Record<string, unknown>,
      payments: ReadonlyArray<string> = []) {
      return atomic(() => enqueueMarketEvent(id, observedAt, event, payments));
    },
    publishedTreasuryDecisions(topic: string): TreasuryAuditDecision[] {
      return publishedDecisions.all(topic).map((row) => {
        const event = JSON.parse(row.evidence as string);
        const swap = typeof row.swap_evidence === "string" ? JSON.parse(row.swap_evidence) as TreasurySettlement : null;
        const swapHash = /^0x[0-9a-f]{64}$/i.test(event.swap ?? "") ? event.swap as string : null;
        const payments = verifiedMarketPayments.all(row.tx as string).map((payment) => ({
          transaction: payment.tx as string, recipient: payment.recipient as string, amountTinybar: payment.tinybar as string,
        }));
        return {
          epoch: event.epoch, guard: event.guard, action: swap ? "swap" : swapHash ? "failed" : "abstained",
          swapHash, swap, payments, publication: { topic, sequence: row.sequence as string },
        };
      });
    },
    recordForecast(account: string, forecast: Forecast, transaction: string) {
      const id = normalizeTransactionId(transaction);
      const receipt = getOne.get(id);
      if (receipt?.kind !== "revenue" || receipt.recipient !== account) return false;
      return atomic(() => {
        const data = JSON.stringify(forecast);
        saveForecast.run(account, forecast.targetAt, data);
        if (getForecast.get(account, forecast.targetAt)?.forecast !== data) return false;
        return noteForecastPayment.run(id, account, forecast.targetAt).changes === 1;
      });
    },
    forecastFor(account: string, target: number) {
      const row = getForecast.get(account, target);
      return row ? JSON.parse(row.forecast as string) as Forecast : undefined;
    },
    ungradedForecasts(through: number) {
      return ungradedForecasts.all(through).map((row) => ({
        account: row.account as string, forecast: JSON.parse(row.forecast as string) as Forecast,
      }));
    },
    gradeForecast(account: string, target: number, targetUsd: number, brier: number) {
      return grade.run(targetUsd, brier, account, target).changes === 1;
    },
    forecastRecord(account: string, through: number) {
      const row = trackRecord.get(account, through)!;
      return { count: row.count as number, brier: row.brier as number | null };
    },
    forecastEvidence(account: string, through: number): GradedForecast | undefined {
      const row = latestGradedForecast.get(account, through);
      if (!row) return;
      return {
        ...JSON.parse(row.forecast as string) as Forecast,
        observedUsd: row.target_usd as number, brier: row.brier as number,
        settlement: row.tx as string, settlementTimestamp: row.consensus_timestamp as string, source: marketSource,
      };
    },
    latestEpoch() {
      const row = latestEpoch.get();
      return row ? JSON.parse(row.decision as string) as EpochDecision : undefined;
    },
    epoch(id: number) {
      const decision = epochJson(id);
      return decision ? JSON.parse(decision) as EpochDecision : undefined;
    },
    epochJson,
    epochPublication: publishedEpoch,
    epochs(topic?: string) {
      return recentEpochs.all().map((row) => {
        const decision = JSON.parse(row.decision as string) as EpochDecision;
        return { decision, publication: publishedEpoch(decision.epoch, topic) };
      });
    },
    birth(id: number) {
      const row = getBirth.get(id);
      return row ? { ...birth(row), signed: row.signed as Uint8Array } : undefined;
    },
    births(topic?: string) {
      return listBirths.all().map(birth).map((item) => ({
        ...item, publication: confirmedPublication(birthPublication, item.transaction, topic),
      }));
    },
    pendingBirths() {
      return pendingBirths.all().map(birth);
    },
    hostedQuantBirthPrice(label: string, account: string) {
      const records = birthByAgent.all(label, account);
      if (records.some((item) => item.label !== label || item.account !== account || !item.consensus_timestamp)) {
        throw new Error("Hosted Quant does not match a confirmed parent-funded birth");
      }
      const bootstraps = existingBootstrap.all("", label, account);
      if (bootstraps.some((row) => {
        const item = JSON.parse(row.evidence as string) as FleetBootstrap;
        return item.label !== label || item.account !== account;
      })) throw new Error("Hosted Quant does not match its recorded team-funded addition");
      return records[0]?.price as string | undefined;
    },
    bootstraps(topic?: string) {
      return listBootstraps.all().map((row) => {
        const item = JSON.parse(row.evidence as string) as FleetBootstrap;
        return { ...item, publication: confirmedPublication(bootstrapPublication, item.transaction, topic) };
      });
    },
    recordBootstrap(item: FleetBootstrap) {
      const { label, account, consensusTimestamp } = item;
      const tx = normalizeTransactionId(item.transaction);
      return atomic(() => {
        if (birthByAgent.get(label, account)) throw new Error("This agent already has a parent-funded birth");
        const evidence = JSON.stringify({ ...item, transaction: tx });
        if (saveBootstrap.run(tx, label, account, consensusTimestamp, evidence).changes === 1) return true;
        if (existingBootstrap.get(tx, label, account)?.evidence !== evidence) throw new Error("This fleet bootstrap conflicts with an existing record");
        return false;
      });
    },
    prepareBirth(item: Omit<FleetBirth, "account" | "consensusTimestamp">, signed: Uint8Array) {
      const tx = normalizeTransactionId(item.transaction);
      return atomic(() => {
        if (existingBootstrap.get(tx, item.label, "")) throw new Error("This child label already belongs to a bootstrapped agent");
        return addBirth.run(item.epoch, item.label, item.parent, item.wallet, item.seedTinybar, item.priceTinybar,
          tx, signed, item.epoch).changes === 1;
      });
    },
    confirmBirth(epoch: number, tx: string, account: string, timestamp: string) {
      if (!isEntityId(account) || account === "0.0.0" || !timestampPattern.test(timestamp)) throw new Error("Invalid account birth evidence");
      return confirmBirth.run(account, timestamp, epoch, normalizeTransactionId(tx)).changes === 1;
    },
    retiredAccounts() {
      return retiredAccounts.all().map((row) => ({ label: row.label as string, account: row.account as string }));
    },
    retirements(topic?: string) {
      return retirements.all().map(retirement).map((item) => ({
        ...item, publication: confirmedPublication(retirementPublication, item.transaction, topic),
      }));
    },
    retirement(account: string) {
      const row = getRetirement.get(account);
      return row ? retirement(row) : undefined;
    },
    recordRetirement(item: FleetRetirement) {
      const tx = normalizeTransactionId(item.transaction);
      if (!timestampPattern.test(item.consensusTimestamp) || !/^\d{1,18}$/.test(item.sweptTinybar)) {
        throw new Error("Invalid fleet retirement evidence");
      }
      return insertRetirement.run(item.account, item.epoch, item.label, item.treasury, tx,
        item.consensusTimestamp, item.sweptTinybar, item.epoch).changes === 1;
    },
    recordEpoch(decision: EpochDecision) {
      return recordEpoch.run(decision.epoch, JSON.stringify(decision)).changes === 1;
    },
    reserveBudget(bucket: string, units: bigint, limit: bigint, now = new Date()) {
      if (units <= 0n || units > limit || limit > 1_000_000_000_000_000_000n) return false;
      return reserve.run(bucket, now.toISOString().slice(0, 10), units, limit).changes === 1;
    },
    record: recordSettlement,
    async reconcile(get = fetch) {
      await reconcileReceipts(pending.all().map(entry), get);
      await reconcileRelays(pendingRelays.all(), get);
    },
    reportEntries,
    snapshot(topic?: string) {
      return summarizeLedgers([reportEntries(topic)]);
    },
    settlementPublications: publicationQueue("settlements", "publications", "settlement", entry),
    birthPublications: publicationQueue("fleet_births", "birth_publications", "birth", birth),
    bootstrapPublications: publicationQueue("fleet_bootstraps", "bootstrap_publications", "bootstrap",
      (row) => JSON.parse(row.evidence as string) as FleetBootstrap),
    retirementPublications: publicationQueue("fleet_retirements", "retirement_publications", "retirement", retirement),
    marketPublications: publicationQueue("market_events", "market_publications", "market",
      (row) => JSON.parse(row.evidence as string) as Record<string, unknown>),
    treasuryPublications: publicationQueue("treasury_swaps", "treasury_publications", "swap", (row) =>
      JSON.parse(row.evidence as string) as TreasurySettlement),
    epochPublications: publicationQueue("selector_epochs", "epoch_publications", "epoch", (row) => ({
      epoch: row.epoch as number,
      decisionSha256: createHash("sha256").update(row.decision as string, "utf8").digest("hex"),
    })),
    close() {
      db.close();
    },
  };
}
