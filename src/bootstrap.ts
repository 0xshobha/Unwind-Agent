import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { AccountCreateTransaction, Client, Hbar, PrivateKey, TopicCreateTransaction, Transaction } from "@hiero-ledger/sdk";
import { birthFeeCap } from "./birth-policy.ts";
import { isEntityId } from "./token-report.ts";
import { setEnvValues, storeGeneratedSecrets } from "./env-file.ts";

const ledgerTopicFeeCap = 100_000_000n;
const startingBalance = Hbar.fromTinybars("100000000");
const mirror = "https://testnet.mirrornode.hedera.com/api/v1";

function writeOnce(path: string, value: string | Uint8Array) {
  writeFileSync(path, value, { flag: "wx", mode: 0o600 });
}

function writeOnceIfMissing(path: string, value: string) {
  if (!existsSync(path)) writeOnce(path, value);
}

function freshKey(directory: string, role: string) {
  const path = join(directory, `testnet-${role}.key`);
  if (!existsSync(path)) writeOnce(path, PrivateKey.generateECDSA().toStringDer());
  return PrivateKey.fromStringECDSA(readFileSync(path, "utf8").trim());
}

function wallet(key: PrivateKey) {
  return `0x${key.publicKey.toEvmAddress().replace(/^0x/i, "")}`;
}

async function onMirror(key: PrivateKey) {
  const evm = wallet(key);
  const response = await fetch(`${mirror}/accounts/${evm}`, { signal: AbortSignal.timeout(5000) });
  if (response.status === 404) return;
  if (!response.ok) throw new Error("Could not read testnet account from Mirror Node");
  const data = await response.json();
  if (typeof data.account !== "string" || !isEntityId(data.account) || data.deleted ||
      typeof data.evm_address !== "string" || data.evm_address.toLowerCase() !== evm.toLowerCase()) {
    throw new Error("Mirror Node returned an unexpected testnet account");
  }
  return { id: data.account as string, wallet: evm, balance: data.balance?.balance };
}

async function createAgent(client: Client, key: PrivateKey, role: string, payer: string) {
  const existing = await onMirror(key);
  if (existing) {
    if (existing.id === payer) throw new Error("Agent and testnet payer must be different accounts");
    return { id: existing.id, wallet: existing.wallet };
  }
  const response = await new AccountCreateTransaction()
    .setECDSAKeyWithAlias(key.publicKey)
    .setInitialBalance(startingBalance)
    .setAccountMemo(`Clade testnet ${role}`)
    .setMaxAutomaticTokenAssociations(1)
    .setMaxTransactionFee(Hbar.fromTinybars(String(birthFeeCap)))
    .execute(client);
  const receipt = await response.getReceipt(client);
  if (!receipt.accountId) throw new Error("No testnet account ID returned");
  return { id: receipt.accountId.toString(), wallet: wallet(key), transaction: response.transactionId.toString() };
}

async function createTopic(client: Client, payerKey: PrivateKey, directory: string) {
  const receiptPath = join(directory, "ledger-topic.txt");
  const signedPath = join(directory, "ledger-topic.signed.bin");
  if (existsSync(receiptPath)) {
    const id = readFileSync(receiptPath, "utf8").trim();
    if (!isEntityId(id) || id === "0.0.0") throw new Error("Invalid stored HCS topic ID");
    return id;
  }
  if (!existsSync(signedPath)) {
    const transaction = await new TopicCreateTransaction()
      .setTopicMemo("Clade testnet verified ledger")
      .setSubmitKey(payerKey.publicKey)
      .setMaxTransactionFee(Hbar.fromTinybars(String(ledgerTopicFeeCap)))
      .freezeWith(client)
      .sign(payerKey);
    writeOnce(signedPath, transaction.toBytes());
  }
  const transaction = Transaction.fromBytes(readFileSync(signedPath));
  if (!(transaction instanceof TopicCreateTransaction) || !transaction.transactionId) {
    throw new Error("Stored HCS transaction does not match the topic creation workflow");
  }
  const tx = transaction.transactionId.toString().replace("@", "-").replace(/\.(\d{9})$/, "-$1");
  const lookup = await fetch(`${mirror}/transactions/${tx}`, { signal: AbortSignal.timeout(5000) });
  if (lookup.ok) {
    const body = await lookup.json();
    const discovered = body?.transactions?.find((row: Record<string, unknown>) =>
      row.transaction_id === tx && row.result === "SUCCESS" && row.name === "CONSENSUSCREATETOPIC"
    )?.entity_id;
    if (typeof discovered === "string" && isEntityId(discovered)) {
      writeOnce(receiptPath, `${discovered}\n`);
      return discovered;
    }
    throw new Error("Previously submitted HCS topic creation could not be confirmed");
  }
  if (lookup.status !== 404) throw new Error("Could not check prior HCS topic creation");
  const response = await transaction.execute(client);
  const receipt = await response.getReceipt(client);
  if (!receipt.topicId) throw new Error("No HCS topic was returned");
  const id = receipt.topicId.toString();
  writeOnce(receiptPath, `${id}\n`);
  return id;
}

async function bootstrap() {
  // Usage: pnpm bootstrap [<absolute setup directory>] [--send]. The directory defaults to CLADE_DATA_DIR.
  const args = process.argv.slice(2);
  const option = args.includes("--send") ? "--send" : undefined;
  const positional = args.filter((arg) => arg !== "--send");
  const supplied = positional[0] ?? process.env.CLADE_DATA_DIR;
  if (!supplied || !isAbsolute(supplied) || positional.length > 1) {
    throw new Error("Usage: pnpm bootstrap [<absolute non-repository setup directory>] [--send] (or set CLADE_DATA_DIR)");
  }
  const directory = realpathSync(supplied);
  const root = fileURLToPath(new URL("../", import.meta.url));
  const location = relative(root, directory);
  if (!location || (!location.startsWith("..") && !isAbsolute(location))) {
    throw new Error("Use a private testnet setup directory outside the Clade repository");
  }
  // The operator key comes from a private key file in the setup directory, or from CLADE_HCS_OPERATOR_KEY in .env.
  const payerFile = join(directory, "testnet-payer.key");
  const payerSource = existsSync(payerFile) ? readFileSync(payerFile, "utf8").trim() : process.env.CLADE_HCS_OPERATOR_KEY?.trim();
  if (!payerSource) throw new Error("Set CLADE_HCS_OPERATOR_KEY in .env (or put testnet-payer.key in the setup directory)");
  const payerKey = PrivateKey.fromStringECDSA(payerSource);
  const payer = await onMirror(payerKey);
  if (!payer) throw new Error("The testnet payer has not appeared on Mirror Node yet");
  if (option !== "--send") {
    console.log(JSON.stringify({ network: "testnet", payer, plan: "Create Quant and Forge accounts and an HCS ledger topic" }, null, 2));
    return;
  }

  const quant = freshKey(directory, "quant");
  const forge = freshKey(directory, "forge");
  const [existingQuant, existingForge] = await Promise.all([onMirror(quant), onMirror(forge)]);
  const required = Number((BigInt(!existingQuant) + BigInt(!existingForge)) *
    (100_000_000n + birthFeeCap) + (existsSync(join(directory, "ledger-topic.txt")) ? 0n : ledgerTopicFeeCap));
  if (!Number.isSafeInteger(payer.balance) || payer.balance < required) {
    throw new Error("Testnet payer has insufficient mirrored HBAR for the remaining setup");
  }
  const client = Client.forTestnet().setOperator(payer.id, payerKey);
  try {
    const quantAccount = await createAgent(client, quant, "quant", payer.id);
    const forgeAccount = await createAgent(client, forge, "forge", payer.id);
    const topic = await createTopic(client, payerKey, directory);
    const result = { network: "testnet", payer: payer.id, quant: quantAccount, forge: forgeAccount, ledgerTopic: topic };
    writeOnceIfMissing(join(directory, "bootstrap-result.json"), JSON.stringify(result, null, 2));
    // Public outputs go straight into .env. The two agent keys this script generated fill their empty secret lines.
    await setEnvValues({
      CLADE_HCS_OPERATOR: payer.id, CLADE_CONTROL_OPERATOR: payer.id,
      CLADE_QUANT_ACCOUNT: quantAccount.id, CLADE_FORGE_ACCOUNT: forgeAccount.id,
      CLADE_HCS_TOPIC: topic, CLADE_GENEALOGY_TOPIC: topic,
      CLADE_TEAM_ACCOUNTS: [payer.id, quantAccount.id, forgeAccount.id].join(","),
    });
    await storeGeneratedSecrets({
      CLADE_QUANT_PRIVATE_KEY: `0x${quant.toStringRaw()}`,
      CLADE_FORGE_PRIVATE_KEY: `0x${forge.toStringRaw()}`,
    });
    console.log(JSON.stringify(result, null, 2));
    console.log("Updated .env: operator, Quant, Forge, ledger/genealogy topic, team accounts and the two new agent keys.");
  } finally {
    client.close();
  }
}
try {
  await bootstrap();
} catch (error) {
  console.error(error instanceof Error ? error.message : "Testnet bootstrap failed");
  process.exitCode = 1;
}
