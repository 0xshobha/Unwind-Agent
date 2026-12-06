import { isAbsolute } from "node:path";
import { normalizeTransactionId, openLedger } from "./ledger.ts";
import { isEntityId } from "./token-report.ts";

async function run() {
  const [account, targetInput, transactionInput, extra] = process.argv.slice(2);
  const path = process.env.CLADE_LEDGER_PATH;
  const target = Number(targetInput);
  if (!path || !isAbsolute(path) || !account || !isEntityId(account) ||
      !targetInput || !/^[1-9]\d*$/.test(targetInput) || !Number.isSafeInteger(target) || !transactionInput || extra) {
    throw new Error("Set CLADE_LEDGER_PATH and use pnpm forecast:link <agent-account> <target-seconds> <verified-sale-tx>");
  }
  const transaction = normalizeTransactionId(transactionInput);
  const ledger = openLedger(path, new Set(), new Set());
  try {
    const forecast = ledger.forecastFor(account, target);
    const verified = ledger.verifiedSettlement(transaction);
    const paidAt = verified?.consensusTimestamp?.split(".")[0];
    if (!forecast || !verified || verified.kind !== "revenue" || verified.to !== account || !paidAt ||
        Number(paidAt) < forecast.baselineAt || Number(paidAt) >= target) {
      throw new Error("An existing forecast and its verified in-window sale are required");
    }
    const linked = ledger.recordForecast(account, forecast, transaction);
    console.log(JSON.stringify({ account, target, transaction, consensusTimestamp: verified.consensusTimestamp, linked }));
  } finally { ledger.close(); }
}

try { await run(); } catch (error) {
  console.error(error instanceof Error ? error.message : "Could not link the forecast settlement");
  process.exitCode = 1;
}
