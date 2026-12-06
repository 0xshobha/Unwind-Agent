// pnpm treasury:setup <funding HBAR> [--send]
//
// Creates the Treasurer: a dedicated Hedera testnet account with its own fresh ECDSA key and EVM alias (SaucerSwap
// is called through the EVM), funded once by the operator, plus an HCS audit topic for its decisions and swaps.
// Writes the treasury IDs and guard limits into .env; the generated key fills the empty CLADE_TREASURY_PRIVATE_KEY
// line and is never printed. Swaps stay in dry run (CLADE_TREASURY_DRY_RUN=true) until the operator turns that off.
import { AccountCreateTransaction, Client, Hbar, PrivateKey, TopicCreateTransaction } from "@hiero-ledger/sdk";
import { setEnvValues, storeGeneratedSecrets } from "./env-file.ts";

// Every configured Quant's public paid decision route, keyed by its Hedera account.
function advisers() {
  const origin = new URL(process.env.CLADE_PUBLIC_ORIGIN ?? "").origin;
  const quant = process.env.CLADE_QUANT_ACCOUNT;
  if (!quant) throw new Error("Set CLADE_QUANT_ACCOUNT");
  const map: Record<string, string> = { [quant]: `${origin}/a/quant/decide` };
  const extra = process.env.CLADE_ADDITIONAL_QUANTS ? JSON.parse(process.env.CLADE_ADDITIONAL_QUANTS) : [];
  for (const { label, account } of extra as { label: string; account: string }[]) map[account] = `${origin}/a/${label}/decide`;
  return map;
}

const mirrorTx =(id: string) => `https://hashscan.io/testnet/transaction/${id.replace("@", "-").replace(/\.(\d{9})$/, "-$1")}`;

async function setup() {
  const [fundingInput, option, extra] = process.argv.slice(2);
  if (!fundingInput || !/^\d{1,2}$/.test(fundingInput) || Number(fundingInput) < 10 || (option && option !== "--send") || extra) {
    throw new Error("Usage: pnpm treasury:setup <funding HBAR, 10 to 99> [--send]");
  }
  if (process.env.CLADE_TREASURY_HEDERA_ACCOUNT || process.env.CLADE_TREASURY_PRIVATE_KEY) {
    throw new Error("A treasury is already configured in .env");
  }
  const operator = process.env.CLADE_HCS_OPERATOR?.trim();
  const operatorKey = process.env.CLADE_HCS_OPERATOR_KEY?.trim();
  if (!operator || !operatorKey) throw new Error("Set CLADE_HCS_OPERATOR and CLADE_HCS_OPERATOR_KEY");
  const limits = {
    CLADE_TREASURY_RESERVE_TINYBAR: "500000000", // keep 5 HBAR untouched
    CLADE_TREASURY_MAX_FEE_TINYBAR: "300000000", // at most 3 HBAR of network fee per swap
    CLADE_TREASURY_MIN_SAUCE_ATOMIC: "1", // the 1% slippage floor from the live quote applies on top
    CLADE_TREASURY_ADVICE_MAX_TINYBAR: "10000000", // at most 0.1 HBAR per paid Quant opinion
  };
  if (option !== "--send") {
    console.log(JSON.stringify({ payer: operator, fundingHbar: Number(fundingInput), limits, dryRunStaysOn: true }, null, 2));
    return;
  }

  const client = Client.forTestnet().setOperator(operator, PrivateKey.fromStringECDSA(operatorKey));
  try {
    const key = PrivateKey.generateECDSA();
    const created = await new AccountCreateTransaction()
      .setECDSAKeyWithAlias(key.publicKey)
      .setInitialBalance(new Hbar(Number(fundingInput)))
      .setAccountMemo("Clade testnet treasurer")
      .setMaxAutomaticTokenAssociations(5)
      .setMaxTransactionFee(new Hbar(2))
      .execute(client);
    const account = (await created.getReceipt(client)).accountId?.toString();
    if (!account) throw new Error("No treasury account returned");
    const topicTx = await new TopicCreateTransaction()
      .setTopicMemo("Clade treasury audit: advice, decisions and swaps")
      .setSubmitKey(PrivateKey.fromStringECDSA(operatorKey).publicKey)
      .setMaxTransactionFee(new Hbar(5))
      .execute(client);
    const topic = (await topicTx.getReceipt(client)).topicId?.toString();
    if (!topic) throw new Error("No audit topic returned");
    const address = `0x${key.publicKey.toEvmAddress().replace(/^0x/i, "").toLowerCase()}`;

    await storeGeneratedSecrets({ CLADE_TREASURY_PRIVATE_KEY: `0x${key.toStringRaw()}` });
    const team = new Set((process.env.CLADE_TEAM_ACCOUNTS ?? "").split(",").map((id) => id.trim()).filter(Boolean));
    team.add(account);
    await setEnvValues({
      CLADE_TREASURY_ADDRESS: address, CLADE_TREASURY_HEDERA_ACCOUNT: account, CLADE_TREASURY_ACCOUNT: account,
      CLADE_TREASURY_AUDIT_TOPIC: topic, CLADE_TEAM_ACCOUNTS: [...team].join(","), ...limits,
      // Each epoch the Treasurer may buy two paid opinions and swap this amount, only while dry run is off.
      CLADE_TREASURY_AUTO_AMOUNT_TINYBAR: "100000000",
      CLADE_TREASURY_ADVISERS: JSON.stringify(advisers()),
    });
    console.log(JSON.stringify({
      account, address, fundingHbar: Number(fundingInput), creation: mirrorTx(created.transactionId.toString()),
      auditTopic: topic, auditTopicCreation: mirrorTx(topicTx.transactionId.toString()), limits,
      env: "Updated .env (treasury key stored, not printed). CLADE_TREASURY_DRY_RUN stays as it is.",
    }, null, 2));
  } finally {
    client.close();
  }
}

try {
  await setup();
} catch (error) {
  console.error(error instanceof Error ? error.message : "Treasury setup failed");
  process.exitCode = 1;
}
