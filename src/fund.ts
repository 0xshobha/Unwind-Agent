// pnpm fund <account> <HBAR>: moves testnet HBAR from the operator to one of the team's own accounts,
// then confirms the exact transfer on Mirror Node.
import { AccountId, Client, Hbar, PrivateKey, TransferTransaction } from "@hiero-ledger/sdk";
import { isEntityId } from "./token-report.ts";

const mirror = "https://testnet.mirrornode.hedera.com/api/v1";
const maximumTinybar = 50n * 100_000_000n;

function tinybarsFromHbar(value: string) {
  const match = /^(\d{1,3})(?:\.(\d{1,8}))?$/.exec(value);
  if (!match) throw new Error("Give the amount in HBAR, for example 5 or 2.5");
  const tinybar = BigInt(match[1]!) * 100_000_000n + BigInt((match[2] ?? "").padEnd(8, "0"));
  if (tinybar <= 0n || tinybar > maximumTinybar) throw new Error("Fund between 0.00000001 and 50 HBAR per call");
  return tinybar;
}

async function fund() {
  const [target, amount] = process.argv.slice(2);
  if (!target || !amount || !isEntityId(target) || target === "0.0.0") throw new Error("Usage: pnpm fund <0.0.x account> <HBAR>");
  const operator = process.env.CLADE_HCS_OPERATOR;
  const key = process.env.CLADE_HCS_OPERATOR_KEY?.trim();
  if (!operator || !key) throw new Error("Set CLADE_HCS_OPERATOR and CLADE_HCS_OPERATOR_KEY in .env");
  const team = new Set((process.env.CLADE_TEAM_ACCOUNTS ?? "").split(",").map((id) => id.trim()).filter(Boolean));
  if (!team.has(target) || target === operator) throw new Error("Only fund the team's own agent accounts listed in CLADE_TEAM_ACCOUNTS");
  const tinybar = tinybarsFromHbar(amount);

  const client = Client.forTestnet().setOperator(operator, PrivateKey.fromStringECDSA(key));
  try {
    const response = await new TransferTransaction()
      .addHbarTransfer(AccountId.fromString(operator), Hbar.fromTinybars(String(-tinybar)))
      .addHbarTransfer(AccountId.fromString(target), Hbar.fromTinybars(String(tinybar)))
      .setTransactionMemo("Clade team funding")
      .setMaxTransactionFee(new Hbar(1))
      .execute(client);
    const receipt = await response.getReceipt(client);
    const transaction = response.transactionId.toString();
    const mirrorId = transaction.replace("@", "-").replace(/\.(\d{9})$/, "-$1");
    let confirmed = false;
    for (let attempt = 0; attempt < 15 && !confirmed; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 2000));
      const lookup = await fetch(`${mirror}/transactions/${mirrorId}`, { signal: AbortSignal.timeout(8000) });
      if (!lookup.ok) continue;
      const row = (await lookup.json()).transactions?.find((item: { transaction_id?: string }) => item.transaction_id === mirrorId);
      confirmed = row?.result === "SUCCESS" && row.transfers?.some(
        (leg: { account: string; amount: number }) => leg.account === target && BigInt(leg.amount) === tinybar);
    }
    console.log(JSON.stringify({
      status: receipt.status.toString(), from: operator, to: target, tinybar: String(tinybar), transaction,
      mirrorVerified: confirmed, hashscan: `https://hashscan.io/testnet/transaction/${mirrorId}`,
    }, null, 2));
    if (!confirmed) process.exitCode = 1;
  } finally {
    client.close();
  }
}

try {
  await fund();
} catch (error) {
  console.error(error instanceof Error ? error.message : "Funding failed");
  process.exitCode = 1;
}
