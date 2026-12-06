import { AccountId } from "@hiero-ledger/sdk";
import { getAddress, isAddress, type Address } from "viem";
import type { FleetPublication, Settlement, TreasurySettlement } from "./contracts.ts";
import { testnetMirror } from "./hedera-mirror.ts";
import { normalizeTransactionId, verifyTransfer } from "./ledger.ts";
import { isEntityId } from "./token-report.ts";

const timestamp = /^\d{1,12}\.\d{9}$/;

type Transfer = { account: string; amount: number; is_approval: boolean; token_id?: string };
type Transaction = {
  transaction_id: string; consensus_timestamp: string; nonce: number; scheduled: boolean;
  result: string; name: string; charged_tx_fee: number; transfers: Transfer[]; token_transfers: Transfer[];
};

export function treasuryTransferEvidence(rows: Transaction[], input: {
  transaction: string; consensusTimestamp: string; account: string; inputTinybar: bigint; minSauceAtomic: bigint;
}) {
  const { transaction, consensusTimestamp, account, inputTinybar, minSauceAtomic } = input;
  if (!timestamp.test(consensusTimestamp) || !isEntityId(account) || account === "0.0.0" ||
      inputTinybar <= 0n || minSauceAtomic <= 0n) throw new Error("Invalid expected treasury transfer");
  const related = rows.filter((row) => row.transaction_id === transaction && row.scheduled === false);
  const parent = related.find(({ nonce }) => nonce === 0);
  if (!parent || parent.consensus_timestamp !== consensusTimestamp || parent.result !== "SUCCESS" ||
      parent.name !== "ETHEREUMTRANSACTION" || !Number.isSafeInteger(parent.charged_tx_fee) || parent.charged_tx_fee < 0) {
    throw new Error("Mirror Node has not confirmed the successful treasury swap transaction");
  }

  function total(legs: Transfer[], token?: string) {
    let amount = 0n;
    for (const leg of legs) {
      if (leg.account !== account || leg.token_id !== token) continue;
      if (!Number.isSafeInteger(leg.amount) || leg.is_approval !== false) throw new Error("Invalid treasury transfer leg");
      amount += BigInt(leg.amount);
    }
    return amount;
  }

  let hbarDelta = 0n;
  let sauceOutput = 0n;
  for (const record of related) {
    if (record.result !== "SUCCESS") continue;
    hbarDelta += total(record.transfers);
    sauceOutput += total(record.token_transfers, "0.0.1183558");
  }
  const fee = BigInt(parent.charged_tx_fee);
  if (hbarDelta !== -inputTinybar - fee || sauceOutput < minSauceAtomic) {
    throw new Error("Mirror Node has not confirmed the exact HBAR debit and minimum SAUCE credit");
  }
  return { transaction, consensusTimestamp, treasury: account, inputTinybar: String(inputTinybar),
    receivedSauceAtomic: String(sauceOutput), chargedFeeTinybar: String(fee) };
}

export function treasurySenderMatches(actual: unknown, owner: Address, account: string) {
  if (typeof actual !== "string" || !isAddress(actual) || !isEntityId(account)) return false;
  const normalized = getAddress(actual);
  return normalized === owner || normalized === getAddress(`0x${AccountId.fromString(account).toEvmAddress().replace(/^0x/i, "")}`);
}

async function treasuryMessage(publication: FleetPublication, get: typeof fetch) {
  const { topic, sequence } = publication;
  if (!isEntityId(topic) || topic === "0.0.0" || !/^[1-9]\d*$/.test(sequence)) {
    throw new Error("Use a testnet HCS topic ID and a positive message sequence");
  }
  const response = await get(`${testnetMirror}/topics/${topic}/messages/${sequence}`, {
    redirect: "error", signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) throw new Error(`Mirror Node could not verify the treasury HCS message (HTTP ${response.status})`);
  const row = await response.json();
  if (row?.topic_id !== topic || String(row.sequence_number) !== sequence || typeof row.message !== "string") {
    throw new Error("Mirror Node returned a different treasury HCS message");
  }
  return { body: JSON.parse(Buffer.from(row.message, "base64").toString("utf8")), observedAt: row.consensus_timestamp };
}

export async function verifyTreasuryPublication(
  swap: TreasurySettlement, publication: FleetPublication, get = fetch,
) {
  const { body } = await treasuryMessage(publication, get);
  const fields = [
    "hash", "transaction", "consensusTimestamp", "treasury", "inputTinybar", "receivedSauceAtomic", "chargedFeeTinybar",
  ] as const;
  if (body?.v !== 1 || body.event !== "TREASURY_SWAP" || Object.keys(body).length !== fields.length + 2 ||
      fields.some((field) => body[field] !== swap[field])) {
    throw new Error("The treasury HCS message does not match the verified swap");
  }
  return publication;
}

const positiveAmount = (value: unknown): value is string => typeof value === "string" && /^[1-9]\d{0,17}$/.test(value);
const consensusNanos = (value: string) => BigInt(value.replace(".", ""));

export async function verifyTreasuryDecision(swap: TreasurySettlement, publication: FleetPublication, get = fetch) {
  const { body, observedAt } = await treasuryMessage(publication, get);
  if (body?.v !== 1 || body.event !== "DECISION" || body.guard !== "passed" || body.swap !== swap.hash ||
      !Number.isSafeInteger(body.epoch) || body.epoch < 0 || body.amountTinybar !== swap.inputTinybar ||
      !positiveAmount(body.feeCapTinybar) || BigInt(swap.chargedFeeTinybar) > BigInt(body.feeCapTinybar) ||
      !positiveAmount(body.minimumSauceAtomic) || BigInt(swap.receivedSauceAtomic) < BigInt(body.minimumSauceAtomic) ||
      typeof observedAt !== "string" || !timestamp.test(observedAt) ||
      consensusNanos(observedAt) <= consensusNanos(swap.consensusTimestamp) ||
      !Array.isArray(body.opinions) || body.opinions.length !== 2 || !Array.isArray(body.payments) || body.payments.length !== 2) {
    throw new Error("The treasury HCS decision does not match the verified swap and guard limits");
  }
  const opinions: Settlement[] = body.opinions.map((opinion: Record<string, unknown> | null) => {
    if (!opinion || typeof opinion.transaction !== "string" || typeof opinion.account !== "string" ||
        !isEntityId(opinion.account) || opinion.account === "0.0.0" || opinion.account === swap.treasury ||
        !positiveAmount(opinion.amountTinybar)) throw new Error("Invalid adviser receipt in treasury HCS decision");
    return {
      transaction: normalizeTransactionId(opinion.transaction), from: swap.treasury,
      to: opinion.account, amountTinybar: opinion.amountTinybar, kind: "cost" as const,
    };
  });
  const [first, second] = opinions;
  if (!first || !second || first.to === second.to || first.transaction === second.transaction ||
      !opinions.every(({ transaction }) => body.payments.includes(transaction))) {
    throw new Error("The decision must link distinct payments to two different advisers");
  }
  const receipts = await Promise.all(opinions.map(async (payment) => {
    const response = await get(`${testnetMirror}/transactions/${payment.transaction}`, {
      redirect: "error", signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) throw new Error(`Mirror Node could not verify advice payment ${payment.transaction} (HTTP ${response.status})`);
    const consensusTimestamp = verifyTransfer(await response.json(), payment);
    if (!consensusTimestamp || consensusNanos(consensusTimestamp) >= consensusNanos(swap.consensusTimestamp)) {
      throw new Error(`Advice payment ${payment.transaction} does not match a verified transfer before the swap`);
    }
    return { transaction: payment.transaction, recipient: payment.to, amountTinybar: payment.amountTinybar, consensusTimestamp };
  }));
  return { publication, epoch: body.epoch as number, payments: receipts };
}
