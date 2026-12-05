import type { EpochDecision, FleetBirth, FleetRetirement, LedgerEntry, LedgerSnapshot, Settlement } from "./contracts.ts";
import { createHash } from "node:crypto";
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

  const windowed = db.prepare(`
    SELECT * FROM settlements WHERE consensus_timestamp >= ? AND consensus_timestamp < ?
  `);
  const latestEpoch = db.prepare("SELECT decision FROM selector_epochs ORDER BY epoch DESC LIMIT 1");
  const recordEpoch = db.prepare("INSERT INTO selector_epochs VALUES (?, ?) ON CONFLICT(epoch) DO NOTHING");

  const epochById = db.prepare("SELECT decision FROM selector_epochs WHERE epoch = ?");
  const epochPublication = db.prepare("SELECT sequence FROM epoch_publications WHERE epoch = ? AND topic = ? AND sequence IS NOT NULL");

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
    };
  }

  function publicationQueue<Entry>(
    table: "settlements" | "fleet_births" | "fleet_retirements" | "selector_epochs",
    outbox: "publications" | "birth_publications" | "retirement_publications" | "epoch_publications",
    reference: "settlement" | "birth" | "retirement" | "epoch",
    read: (row: Record<string, unknown>) => Entry,
  ) {
    const epoch = reference === "epoch";
    const key = epoch ? "epoch" : "tx";
    const eligible = epoch ? "1" : "consensus_timestamp IS NOT NULL";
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
      SELECT ?, ${key}, ?, ? FROM ${table} WHERE ${key} = ? AND ${eligible}
      ON CONFLICT(topic, ${reference}) DO NOTHING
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
      complete(topic: string, source: string | number, transaction: string, sequence: string) {
        if (!/^[1-9]\d*$/.test(sequence)) throw new Error("Invalid HCS sequence");
        return complete.run(sequence, topic, source, normalizeTransactionId(transaction)).changes === 1;
      },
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
    epoch(id: number) {
      const decision = epochJson(id);
      return decision ? JSON.parse(decision) as EpochDecision : undefined;
    },
    epochJson,
    epochPublication(epoch: number, topic: string) {
      const row = epochPublication.get(epoch, topic);
      return row ? { topic, sequence: row.sequence as string } : null;
    },
    birth(id: number) {
      const row = getBirth.get(id);
      return row ? { ...birth(row), signed: row.signed as Uint8Array } : undefined;
    },
    births() {
      return listBirths.all().map(birth);
    },
    prepareBirth(item: Omit<FleetBirth, "account" | "consensusTimestamp">, signed: Uint8Array) {
      return addBirth.run(item.epoch, item.label, item.parent, item.wallet, item.seedTinybar, item.priceTinybar,
        normalizeTransactionId(item.transaction), signed, item.epoch).changes === 1;
    },
    confirmBirth(epoch: number, tx: string, account: string, timestamp: string) {
      if (!isEntityId(account) || account === "0.0.0" || !timestampPattern.test(timestamp)) throw new Error("Invalid account birth evidence");
      return confirmBirth.run(account, timestamp, epoch, normalizeTransactionId(tx)).changes === 1;
    },
    retirements() {
      return retirements.all().map(retirement);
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
    snapshot(): LedgerSnapshot {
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
    settlementPublications: publicationQueue("settlements", "publications", "settlement", entry),
    birthPublications: publicationQueue("fleet_births", "birth_publications", "birth", birth),
    retirementPublications: publicationQueue("fleet_retirements", "retirement_publications", "retirement", retirement),
    epochPublications: publicationQueue("selector_epochs", "epoch_publications", "epoch", (row) => ({
      epoch: row.epoch as number,
      decisionSha256: createHash("sha256").update(row.decision as string, "utf8").digest("hex"),
    })),
    close() {
      db.close();
    },
  };
}
