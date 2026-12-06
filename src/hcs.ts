import { Client, Hbar, PrivateKey, TopicMessageSubmitTransaction, Transaction } from "@hiero-ledger/sdk";
import { normalizeTransactionId, openLedger, parseAccountList } from "./ledger.ts";
import { mirrorReachedWatermark } from "./hedera-mirror.ts";
import { expiredPublicationWatermark, observedMessageSequence } from "./hcs-evidence.ts";
import { isEntityId } from "./token-report.ts";

function setting(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Set ${name} to publish a verified event`);
  return value;
}

function entity(name: string): string {
  const value = setting(name);
  if (!isEntityId(value) || value === "0.0.0") throw new Error(`Invalid ${name}`);
  return value;
}

async function publish() {
  const kind = process.argv[2] ?? "settlement";
  if (kind !== "settlement" && kind !== "birth" && kind !== "bootstrap" && kind !== "retirement" && kind !== "epoch" && kind !== "treasury" && kind !== "market") {
    throw new Error("Usage: pnpm publish:hcs [settlement|birth|bootstrap|retirement|epoch|treasury|market]");
  }
  const topic = entity(kind === "settlement" ? "CLADE_HCS_TOPIC" : kind === "treasury" || kind === "market" ? "CLADE_TREASURY_AUDIT_TOPIC" : "CLADE_GENEALOGY_TOPIC");
  const independentlyIndexed = kind !== "settlement";
  const account = entity("CLADE_HCS_OPERATOR");
  const feeTinybar = setting("CLADE_HCS_MAX_FEE_TINYBAR");
  if (!/^[1-9]\d{0,9}$/.test(feeTinybar)) throw new Error("Set a positive HCS fee cap in tinybars");
  const key = PrivateKey.fromStringECDSA(setting("CLADE_HCS_OPERATOR_KEY"));
  const submitKey = process.env.CLADE_HCS_SUBMIT_KEY;
  const team = parseAccountList(process.env.CLADE_TEAM_ACCOUNTS);
  if (process.env.CLADE_PAY_TO) team.add(entity("CLADE_PAY_TO"));
  const paymentPath = process.env.CLADE_LEDGER_PATH ?? "data/ledger.sqlite";
  const path = kind === "settlement" || kind === "treasury" || kind === "market" ? paymentPath : process.env.CLADE_SELECTOR_PATH ?? paymentPath;
  const ledger = openLedger(path, team, parseAccountList(process.env.CLADE_INDEPENDENT_ACCOUNTS));
  const queues = {
    birth: ledger.birthPublications,
    bootstrap: ledger.bootstrapPublications,
    retirement: ledger.retirementPublications,
    settlement: ledger.settlementPublications,
    epoch: ledger.epochPublications,
    treasury: ledger.treasuryPublications,
    market: ledger.marketPublications,
  };
  const events = { birth: "BIRTH", bootstrap: "BOOTSTRAP", retirement: "DEATH", epoch: "EPOCH", treasury: "TREASURY_SWAP", market: "MARKET" } as const;
  const queue = queues[kind];
  const client = Client.forTestnet().setOperator(account, key).setDefaultRegenerateTransactionId(false);

  try {
    const next = queue.next(topic);
    if (!next) {
      console.log(`No verified ${kind} is waiting for HCS publication`);
      return;
    }
    const message = JSON.stringify(kind === "settlement" || kind === "market"
      ? { v: 1, ...next.entry }
      : { v: 1, event: events[kind], ...next.entry });
    async function sign(payload: string | Uint8Array) {
      let candidate = new TopicMessageSubmitTransaction()
        .setTopicId(topic).setMessage(payload).setMaxChunks(1)
        .setMaxTransactionFee(Hbar.fromTinybars(feeTinybar))
        .freezeWith(client);
      candidate = await candidate.sign(key);
      if (submitKey) candidate = await candidate.sign(PrivateKey.fromStringECDSA(submitKey));
      if (!candidate.transactionId) throw new Error("No transaction ID was assigned");
      return { candidate, id: normalizeTransactionId(candidate.transactionId.toString()) };
    }

    if (!next.signed) {
      const { candidate, id } = await sign(message);
      queue.prepare(topic, next.source, id, candidate.toBytes());
    }

    const prepared = queue.next(topic);
    if (!prepared?.signed || !prepared.transaction || prepared.source !== next.source) {
      throw new Error("HCS queue changed during publication; rerun the command");
    }
    const queued = Transaction.fromBytes(prepared.signed);
    if (!(queued instanceof TopicMessageSubmitTransaction) ||
        !queued.transactionId || normalizeTransactionId(queued.transactionId.toString()) !== prepared.transaction ||
        queued.topicId?.toString() !== topic || !queued.message ||
        (independentlyIndexed && !Buffer.from(queued.message).equals(Buffer.from(message)))) {
      throw new Error("Stored HCS transaction does not match the queued event");
    }

    let current = queued;
    let id = prepared.transaction;
    const payload = queued.message;
    let observation = await observedMessageSequence(topic, id, payload);
    const validStart = queued.transactionId.validStart?.seconds.toNumber();
    if (validStart === undefined) throw new Error("The queued HCS transaction has no valid start time");
    const watermark = expiredPublicationWatermark(validStart, queued.transactionValidDuration);
    if (observation.state !== "published" && watermark !== undefined) {
      if (!await mirrorReachedWatermark(watermark)) throw new Error("Waiting for Mirror Node to index past the expired HCS transaction");
      observation = await observedMessageSequence(topic, id, payload);
      if (observation.state !== "published") {
        const replacement = await sign(payload);
        if (!queue.replace(topic, prepared.source, id, replacement.id, replacement.candidate.toBytes())) {
          throw new Error("HCS queue changed during replacement; rerun the command");
        }
        current = replacement.candidate;
        id = replacement.id;
        observation = { state: "missing" };
      }
    }
    if (observation.state !== "published" && id === prepared.transaction &&
        Date.now() >= (validStart + queued.transactionValidDuration + 1) * 1000) {
      throw new Error("Waiting for the expired HCS transaction to clear the indexing grace period");
    }
    if (observation.state === "failed") throw new Error(`Queued HCS transaction failed: ${observation.result}`);

    let sequence = observation.state === "published" ? observation.sequence : undefined;
    if (!sequence) {
      const submission = await current.execute(client);
      const receipt = await submission.getReceipt(client);
      if (!receipt.topicSequenceNumber) throw new Error("No HCS sequence number was returned");
      if (independentlyIndexed) {
        const verified = await observedMessageSequence(topic, id, payload);
        if (verified.state !== "published") throw new Error("HCS receipt is available; rerun after the message is indexed");
        sequence = verified.sequence;
      } else {
        sequence = receipt.topicSequenceNumber.toString();
      }
    }
    queue.complete(topic, prepared.source, id, sequence);
    console.log(JSON.stringify({ topic, sequence, transaction: id, [kind]: prepared.source }));
  } finally {
    client.close();
    ledger.close();
  }
}

try {
  await publish();
} catch (error) {
  console.error(error instanceof Error ? error.message : "Publication failed");
  process.exitCode = 1;
}
