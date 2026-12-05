import type { EpochDecision, FleetBirth, FleetBootstrap } from "./contracts.ts";
import { isEntityId } from "./token-report.ts";

export const birthFeeCap = 200_000_000n;

export function checkBirthFunding(decision: EpochDecision, balance: bigint) {
  const child = decision.childCandidate;
  const parent = decision.accounts.find(({ account }) => account === child?.parent);
  if (!child || !parent || parent.action !== "keep") throw new Error("This epoch has no active parent eligible to fund a child");
  const seed = BigInt(child.seedTinybar);
  const cost = BigInt(parent.costTinybar);
  const total = seed + birthFeeCap;
  if (seed < 1n || cost < 0n || BigInt(parent.revenueTinybar) - cost < total) {
    throw new Error("Verified epoch earnings do not cover the seed and maximum creation fee");
  }
  if (balance < total + cost * 2n) throw new Error("Parent balance cannot cover the birth while preserving two epochs of runway");
  return child;
}

export function readBirthEvidence(record: unknown, birth: Pick<FleetBirth, "parent" | "transaction" | "seedTinybar">) {
  if (!record || typeof record !== "object" || !("transactions" in record) || !Array.isArray(record.transactions)) return;
  for (const item of record.transactions) {
    if (item?.transaction_id !== birth.transaction || item.result !== "SUCCESS" || item.name !== "CRYPTOCREATEACCOUNT" ||
        item.nonce !== 0 || item.scheduled !== false || typeof item.entity_id !== "string" ||
        !isEntityId(item.entity_id) || item.entity_id === "0.0.0" || !birth.transaction.startsWith(`${birth.parent}-`) ||
        typeof item.consensus_timestamp !== "string" || !/^\d{1,12}\.\d{9}$/.test(item.consensus_timestamp) ||
        !Array.isArray(item.transfers)) continue;
    const deposit = item.transfers.filter((transfer: { account?: string } | null) => transfer?.account === item.entity_id);
    if (deposit.length === 1 && Number.isSafeInteger(deposit[0].amount) && BigInt(deposit[0].amount) === BigInt(birth.seedTinybar)) {
      return { account: item.entity_id as string, timestamp: item.consensus_timestamp as string };
    }
  }
}

export function readBootstrapEvidence(
  record: { transactions?: unknown[] }, account: { account?: string; created_timestamp?: string; deleted?: boolean },
  input: Omit<FleetBootstrap, "consensusTimestamp" | "feeTinybar">,
): FleetBootstrap | undefined {
  const proof = readBirthEvidence(record, { ...input, parent: input.payer });
  if (!proof || proof.account !== input.account || account.account !== input.account ||
      account.created_timestamp !== proof.timestamp || account.deleted !== false || input.payer === input.account) return;
  const item = record.transactions?.find((item): item is {
    consensus_timestamp: string; transaction_id: string; charged_tx_fee: number;
    transfers: { account: string; amount: number; is_approval: boolean }[];
  } => Boolean(item && typeof item === "object" && "consensus_timestamp" in item && item.consensus_timestamp === proof.timestamp &&
    "transaction_id" in item && item.transaction_id === input.transaction));
  if (!item || !Number.isSafeInteger(item.charged_tx_fee) || item.charged_tx_fee < 0 || !Array.isArray(item.transfers) ||
      item.transfers.some((entry) => !entry || entry.is_approval !== false || !Number.isSafeInteger(entry.amount))) return;
  const debit = item.transfers.filter((entry) => entry.account === input.payer);
  if (debit.length !== 1 || -BigInt(debit[0]!.amount) !== BigInt(input.seedTinybar) + BigInt(item.charged_tx_fee)) return;
  return { ...input, consensusTimestamp: proof.timestamp, feeTinybar: String(item.charged_tx_fee) };
}
