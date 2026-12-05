import { Client, Hbar, PrivateKey, TopicMessageSubmitTransaction, Transaction } from "@hiero-ledger/sdk";
import { normalizeTransactionId, openLedger, parseAccountList } from "./ledger.ts";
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

async function observedMessageSequence(topic: string, transaction: string, payload: Uint8Array) {
  const root = "https://testnet.mirrornode.hedera.com/api/v1";
  const response = await fetch(`${root}/transactions/${transaction}`, { signal: AbortSignal.timeout(5000) });
  if (response.status === 404) return;
  if (!response.ok) throw new Error("Could not check the queued HCS transaction");
  const body = await response.json();
  const row = body?.transactions?.find((item: { transaction_id: string; nonce: number }) =>
    item.transaction_id === transaction && item.nonce === 0
  );
  if (!row) return;
  if (row.result !== "SUCCESS") throw new Error(`Queued HCS transaction failed: ${row.result}`);
  if (row.name !== "CONSENSUSSUBMITMESSAGE" || row.entity_id !== topic ||
      typeof row.consensus_timestamp !== "string" || !/^\d{1,12}\.\d{9}$/.test(row.consensus_timestamp)) {
    throw new Error("Queued transaction does not match the expected HCS topic");
  }

  const message = await fetch(`${root}/topics/messages/${row.consensus_timestamp}`, { signal: AbortSignal.timeout(5000) });
  if (!message.ok) throw new Error("HCS transaction confirmed; message indexing is still pending");
  const item = await message.json();
  if (item.topic_id !== topic || !Number.isSafeInteger(item.sequence_number) || item.sequence_number < 1 ||
      typeof item.message !== "string" || item.message !== Buffer.from(payload).toString("base64")) {
    throw new Error("Mirror Node returned an invalid HCS message reference");
  }
  return String(item.sequence_number);
}

async function publish() {
  const kind = process.argv[2] ?? "settlement";
  if (kind !== "settlement" && kind !== "birth" && kind !== "retirement" && kind !== "epoch") {
    throw new Error("Usage: pnpm publish:hcs [settlement|birth|retirement|epoch]");
  }
  const topic = entity(kind === "settlement" ? "CLADE_HCS_TOPIC" : "CLADE_GENEALOGY_TOPIC");
  const account = entity("CLADE_HCS_OPERATOR");
  const feeTinybar = setting("CLADE_HCS_MAX_FEE_TINYBAR");
  if (!/^[1-9]\d{0,9}$/.test(feeTinybar)) throw new Error("Set a positive HCS fee cap in tinybars");
  const key = PrivateKey.fromStringECDSA(setting("CLADE_HCS_OPERATOR_KEY"));
  const submitKey = process.env.CLADE_HCS_SUBMIT_KEY;
  const team = parseAccountList(process.env.CLADE_TEAM_ACCOUNTS);
  if (process.env.CLADE_PAY_TO) team.add(entity("CLADE_PAY_TO"));
  const paymentPath = process.env.CLADE_LEDGER_PATH ?? "data/ledger.sqlite";
  const path = kind === "settlement" ? paymentPath : process.env.CLADE_SELECTOR_PATH ?? paymentPath;
  const ledger = openLedger(path, team, parseAccountList(process.env.CLADE_INDEPENDENT_ACCOUNTS));
  const queues = {
    birth: ledger.birthPublications,
    retirement: ledger.retirementPublications,
    settlement: ledger.settlementPublications,
    epoch: ledger.epochPublications,
  };
  const events = { birth: "BIRTH", retirement: "DEATH", epoch: "EPOCH" } as const;
  const queue = queues[kind];
  const client = Client.forTestnet().setOperator(account, key);

  try {
    const next = queue.next(topic);
    if (!next) {
      console.log(`No verified ${kind} is waiting for HCS publication`);
      return;
    }
    const message = JSON.stringify(kind === "settlement"
      ? { v: 1, ...next.entry }
      : { v: 1, event: events[kind], ...next.entry });
    if (!next.signed) {
      let transaction = new TopicMessageSubmitTransaction()
        .setTopicId(topic).setMessage(message).setMaxChunks(1)
        .setMaxTransactionFee(Hbar.fromTinybars(feeTinybar))
        .freezeWith(client);
      transaction = await transaction.sign(key);
      if (submitKey) transaction = await transaction.sign(PrivateKey.fromStringECDSA(submitKey));
      if (!transaction.transactionId) throw new Error("No transaction ID was assigned");
      queue.prepare(topic, next.source, transaction.transactionId.toString(), transaction.toBytes());
    }

    const prepared = queue.next(topic);
    if (!prepared?.signed || !prepared.transaction || prepared.source !== next.source) {
      throw new Error("HCS queue changed during publication; rerun the command");
    }
    const transaction = Transaction.fromBytes(prepared.signed);
    if (!(transaction instanceof TopicMessageSubmitTransaction) ||
        !transaction.transactionId || normalizeTransactionId(transaction.transactionId.toString()) !== prepared.transaction ||
        transaction.topicId?.toString() !== topic || !transaction.message ||
        (kind === "epoch" && !Buffer.from(transaction.message).equals(Buffer.from(message)))) {
      throw new Error("Stored HCS transaction does not match the queued event");
    }

    let sequence = await observedMessageSequence(topic, prepared.transaction, transaction.message);
    if (!sequence) {
      const submission = await transaction.execute(client);
      const receipt = await submission.getReceipt(client);
      if (!receipt.topicSequenceNumber) throw new Error("No HCS sequence number was returned");
      sequence = kind === "epoch"
        ? await observedMessageSequence(topic, prepared.transaction, transaction.message)
        : receipt.topicSequenceNumber.toString();
      if (!sequence) throw new Error("HCS receipt is available; rerun after the epoch message is indexed");
    }
    queue.complete(topic, prepared.source, prepared.transaction, sequence);
    console.log(JSON.stringify({ topic, sequence, transaction: prepared.transaction, [kind]: prepared.source }));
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
