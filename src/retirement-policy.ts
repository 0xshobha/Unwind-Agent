import type { EpochDecision } from "./contracts.ts";
import { fleetRole } from "./selector.ts";
import { isEntityId } from "./token-report.ts";

export function retirementTarget(decision: EpochDecision, account: string, treasury: string) {
  if (![account, treasury].every((id) => isEntityId(id) && id !== "0.0.0") || account === treasury) {
    throw new Error("Use distinct Hedera account IDs for the agent and treasury");
  }
  const agent = decision.accounts.find((item) => item.account === account);
  if (!agent || fleetRole(agent) !== "quant" || agent.action !== "pause") throw new Error("A retirement needs a persisted selector pause for the agent");
  if (decision.accounts.filter((member) => fleetRole(member) === "quant" && member.action === "keep").length < 2) {
    throw new Error("Retirement must leave two active quants");
  }
  if (decision.accounts.some((item) => item.account === treasury)) {
    throw new Error("The treasury must be separate from the quant fleet");
  }
  return { label: agent.label, memo: `Clade retire ${agent.label} epoch ${decision.epoch}` };
}

export function confirmedRetirement(
  body: unknown, retired: { account: string; treasury: string; transaction: string; memo: string },
) {
  if (!body || typeof body !== "object" || !("transactions" in body) || !Array.isArray(body.transactions)) return;
  if (!retired.transaction.startsWith(`${retired.account}-`)) return;
  for (const row of body.transactions) {
    if (row?.transaction_id !== retired.transaction || row.entity_id !== retired.account ||
        row.name !== "CRYPTODELETE" || row.result !== "SUCCESS" || row.nonce !== 0 || row.scheduled !== false ||
        row.memo_base64 !== Buffer.from(retired.memo).toString("base64") ||
        typeof row.consensus_timestamp !== "string" || !/^\d{1,12}\.\d{9}$/.test(row.consensus_timestamp) ||
        !Number.isSafeInteger(row.charged_tx_fee) || row.charged_tx_fee < 0 || !Array.isArray(row.transfers)) continue;

    let debit = 0n;
    let sweep = 0n;
    let valid = true;
    for (const entry of row.transfers) {
      if (!entry || !Number.isSafeInteger(entry.amount) || entry.is_approval !== false) {
        valid = false;
        break;
      }
      if (entry.account === retired.account) debit -= BigInt(entry.amount);
      if (entry.account === retired.treasury) sweep += BigInt(entry.amount);
    }

    if (valid && sweep > 0n && debit === sweep + BigInt(row.charged_tx_fee)) {
      return { consensusTimestamp: row.consensus_timestamp as string, sweptTinybar: String(sweep) };
    }
  }
}
