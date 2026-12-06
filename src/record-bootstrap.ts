import { readFile } from "node:fs/promises";
import { readBootstrapEvidence } from "./birth-policy.ts";
import { isAdditionalQuantLabel } from "./fleet-config.ts";
import { testnetMirror } from "./hedera-mirror.ts";
import { normalizeTransactionId, openLedger, parseAccountList } from "./ledger.ts";
import { isEntityId } from "./token-report.ts";

async function read(path: string) {
  const response = await fetch(`${testnetMirror}/${path}`, { redirect: "error", signal: AbortSignal.timeout(7000) });
  if (!response.ok) throw new Error(`Mirror Node could not verify bootstrap proof (HTTP ${response.status})`);
  return response.json();
}

async function run() {
  const [rosterPath, label, account, payer, transactionInput, seedTinybar, extra] = process.argv.slice(2);
  const selectorPath = process.env.CLADE_SELECTOR_PATH;
  if (!selectorPath || !rosterPath || !label || !isAdditionalQuantLabel(label) || !account || !payer ||
      ![account, payer].every((id) => isEntityId(id) && id !== "0.0.0") ||
      !transactionInput || !seedTinybar || !/^[1-9]\d{0,17}$/.test(seedTinybar) || extra) {
    throw new Error("Set CLADE_SELECTOR_PATH and use pnpm fleet:record-bootstrap <roster> <label> <account> <payer> <creation-tx> <seed-tinybar>");
  }
  const team = parseAccountList(process.env.CLADE_TEAM_ACCOUNTS);
  const roster = JSON.parse(await readFile(rosterPath, "utf8"));
  if (!team.has(payer) || !Array.isArray(roster) || !roster.some((row) => row?.label === label && row.account === account && row.role === "quant") ||
      roster.some((row) => row?.account === payer)) {
    throw new Error("Use a configured Quant and a verified team payer outside the fleet");
  }
  const transaction = normalizeTransactionId(transactionInput);
  const [record, accountRecord] = await Promise.all([read(`transactions/${transaction}`), read(`accounts/${account}`)]);
  if (accountRecord?.deleted !== false) throw new Error("Use an active account for a new fleet addition");
  const proof = readBootstrapEvidence(record, accountRecord, { label, account, payer, transaction, seedTinybar });
  if (!proof) throw new Error("Mirror Node did not prove the exact team-funded account creation");
  const ledger = openLedger(selectorPath, team, new Set());
  try {
    console.log(JSON.stringify({ ...proof, recorded: ledger.recordBootstrap(proof) }));
  } finally { ledger.close(); }
}

try { await run(); } catch (error) {
  console.error(error instanceof Error ? error.message : "Fleet bootstrap evidence could not be recorded");
  process.exitCode = 1;
}
