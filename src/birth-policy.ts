import type { EpochDecision, FleetBirth } from "./contracts.ts";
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
