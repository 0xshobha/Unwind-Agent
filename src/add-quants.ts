// pnpm fleet:add-quants <label:priceTinybar>... [--send]
//
// Genesis only: the operator (builder) creates additional Quant accounts, each with its own fresh ECDSA key and EVM
// alias, a fixed seed, and its own starting price. This is builder funding, not agent revenue: afterwards run
// `pnpm fleet:record-bootstrap` so each one is published to HCS as a BOOTSTRAP event, never as a birth.
// The new keys fill the empty CLADE_ADDITIONAL_QUANTS line in .env (never printed); account IDs join CLADE_TEAM_ACCOUNTS.
import { AccountCreateTransaction, Client, Hbar, PrivateKey } from "@hiero-ledger/sdk";
import { birthFeeCap } from "./birth-policy.ts";
import { isAdditionalQuantLabel } from "./fleet-config.ts";
import { setEnvValues, storeGeneratedSecrets } from "./env-file.ts";

const seedTinybar = 500_000_000n; // 5 HBAR, the same working balance Quant and Forge hold

async function addQuants() {
  const args = process.argv.slice(2);
  const send = args.includes("--send");
  const specs = args.filter((arg) => arg !== "--send").map((arg) => {
    const [label, price] = arg.split(":");
    if (!label || !isAdditionalQuantLabel(label) || !price || !/^\d{7,8}$/.test(price) ||
        BigInt(price) < 4_500_000n || BigInt(price) > 20_000_000n) {
      throw new Error(`Use quant-<name>:<price tinybar between 4500000 and 20000000>, got ${arg}`);
    }
    return { label, price };
  });
  if (!specs.length || new Set(specs.map((spec) => spec.label)).size !== specs.length) {
    throw new Error("Usage: pnpm fleet:add-quants quant-alder:4500000 quant-birch:8000000 [--send]");
  }
  if (process.env.CLADE_ADDITIONAL_QUANTS?.trim()) throw new Error("CLADE_ADDITIONAL_QUANTS is already set; this genesis step runs once");
  const operator = process.env.CLADE_HCS_OPERATOR?.trim();
  const operatorKey = process.env.CLADE_HCS_OPERATOR_KEY?.trim();
  if (!operator || !operatorKey) throw new Error("Set CLADE_HCS_OPERATOR and CLADE_HCS_OPERATOR_KEY");
  if (!send) {
    console.log(JSON.stringify({ payer: operator, seedTinybarEach: String(seedTinybar), create: specs }, null, 2));
    return;
  }

  const client = Client.forTestnet().setOperator(operator, PrivateKey.fromStringECDSA(operatorKey));
  const created: { label: string; account: string; privateKey: string; priceTinybar: string; transaction: string }[] = [];
  try {
    for (const { label, price } of specs) {
      const key = PrivateKey.generateECDSA();
      const response = await new AccountCreateTransaction()
        .setECDSAKeyWithAlias(key.publicKey)
        .setInitialBalance(Hbar.fromTinybars(String(seedTinybar)))
        .setAccountMemo(`Clade testnet ${label} (genesis)`)
        .setMaxAutomaticTokenAssociations(1)
        .setMaxTransactionFee(Hbar.fromTinybars(String(birthFeeCap)))
        .execute(client);
      const receipt = await response.getReceipt(client);
      if (!receipt.accountId) throw new Error(`No account returned for ${label}`);
      created.push({ label, account: receipt.accountId.toString(), privateKey: `0x${key.toStringRaw()}`, priceTinybar: price,
        transaction: response.transactionId.toString() });
    }
  } finally {
    client.close();
  }
  await storeGeneratedSecrets({
    CLADE_ADDITIONAL_QUANTS: JSON.stringify(created.map(({ label, account, privateKey, priceTinybar }) => ({ label, account, privateKey, priceTinybar }))),
  });
  const team = new Set((process.env.CLADE_TEAM_ACCOUNTS ?? "").split(",").map((id) => id.trim()).filter(Boolean));
  for (const { account } of created) team.add(account);
  await setEnvValues({ CLADE_TEAM_ACCOUNTS: [...team].join(",") });
  console.log(JSON.stringify(created.map(({ label, account, priceTinybar, transaction }) => ({
    label, account, priceTinybar, seedTinybar: String(seedTinybar), transaction,
    hashscan: `https://hashscan.io/testnet/transaction/${transaction.replace("@", "-").replace(/\.(\d{9})$/, "-$1")}`,
  })), null, 2));
  console.log("Updated .env: CLADE_ADDITIONAL_QUANTS (keys, not printed) and CLADE_TEAM_ACCOUNTS");
}

try {
  await addQuants();
} catch (error) {
  console.error(error instanceof Error ? error.message : "Could not add Quants");
  process.exitCode = 1;
}
