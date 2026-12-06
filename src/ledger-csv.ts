import type { LedgerEntry } from "./contracts.ts";

export function csvCell(value: string) {
  return /[",\r\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
}

export function ledgerCsv(entries: LedgerEntry[]) {
  const header = "transaction,kind,amount_tinybar,classification,consensus_timestamp,hcs_sequence";
  const rows = entries.map((entry) => [
    entry.transaction, entry.kind, entry.amountTinybar, entry.classification,
    entry.consensusTimestamp ?? "", entry.hcsSequence ?? "",
  ].map(csvCell).join(","));
  return [header, ...rows, ""].join("\r\n");
}
