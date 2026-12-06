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

function readAccountCreation(record: unknown, payer: string, transaction: string, seedTinybar: string) {
  if (!record || typeof record !== "object" || !("transactions" in record) || !Array.isArray(record.transactions) ||
      !transaction.startsWith(`${payer}-`) || !/^[1-9]\d{0,17}$/.test(seedTinybar)) return;
  const seed = BigInt(seedTinybar);
  for (const item of record.transactions) {
    if (item?.transaction_id !== transaction || item.result !== "SUCCESS" || item.name !== "CRYPTOCREATEACCOUNT" ||
        item.nonce !== 0 || item.scheduled !== false || typeof item.entity_id !== "string" ||
        !isEntityId(item.entity_id) || item.entity_id === "0.0.0" || item.entity_id === payer ||
        typeof item.consensus_timestamp !== "string" || !/^\d{1,12}\.\d{9}$/.test(item.consensus_timestamp) ||
        !Number.isSafeInteger(item.charged_tx_fee) || item.charged_tx_fee < 0 || !Array.isArray(item.transfers) ||
        item.transfers.some((entry: { is_approval?: boolean; amount?: number } | null) =>
          !entry || entry.is_approval !== false || !Number.isSafeInteger(entry.amount))) continue;

    const deposits = item.transfers.filter((entry: { account?: string }) => entry.account === item.entity_id);
    const debits = item.transfers.filter((entry: { account?: string }) => entry.account === payer);
    const fee = BigInt(item.charged_tx_fee);
    if (deposits.length === 1 && debits.length === 1 &&
        BigInt(deposits[0].amount) === seed && BigInt(debits[0].amount) === -(seed + fee)) {
      return { account: item.entity_id as string, timestamp: item.consensus_timestamp as string, fee };
    }
  }
}

export function readBirthEvidence(record: unknown, birth: Pick<FleetBirth, "parent" | "transaction" | "seedTinybar">) {
  const proof = readAccountCreation(record, birth.parent, birth.transaction, birth.seedTinybar);
  if (!proof || proof.fee > birthFeeCap) return;
  return { account: proof.account, timestamp: proof.timestamp };
}

export function matchesChildAccount(
  account: { account?: string; created_timestamp?: string; evm_address?: string }, expectedAccount: string,
  timestamp: string, wallet: string,
) {
  return account.account === expectedAccount && account.created_timestamp === timestamp &&
    account.evm_address?.toLowerCase() === wallet.toLowerCase();
}

export function readBootstrapEvidence(
  record: unknown, account: { account?: string; created_timestamp?: string },
  input: Omit<FleetBootstrap, "consensusTimestamp" | "feeTinybar">,
): FleetBootstrap | undefined {
  const proof = readAccountCreation(record, input.payer, input.transaction, input.seedTinybar);
  if (!proof || proof.account !== input.account || account.account !== input.account ||
      account.created_timestamp !== proof.timestamp) return;
  return { ...input, consensusTimestamp: proof.timestamp, feeTinybar: String(proof.fee) };
}
