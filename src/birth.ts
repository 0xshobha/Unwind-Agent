import { AccountCreateTransaction, Client, Hbar, PrivateKey, PublicKey, Transaction } from "@hiero-ledger/sdk";
import { birthFeeCap, checkBirthFunding, matchesChildAccount, readBirthEvidence } from "./birth-policy.ts";
import type { FleetBirth } from "./contracts.ts";
import { isAdditionalQuantLabel } from "./fleet-config.ts";
import { normalizeTransactionId, openLedger } from "./ledger.ts";

const mirror = "https://testnet.mirrornode.hedera.com/api/v1";

async function mirrorRead(path: string) {
  const response = await fetch(`${mirror}/${path}`, { signal: AbortSignal.timeout(7000) });
  if (response.status === 404) return;
  if (!response.ok) throw new Error(`Mirror Node returned HTTP ${response.status}`);
  return response.json();
}

function wallet(key: PublicKey) {
  return `0x${key.toEvmAddress().replace(/^0x/i, "").toLowerCase()}`;
}

async function parentBalance(parent: string, parentWallet: string) {
  const account = await mirrorRead(`accounts/${parent}`);
  const balance = account?.balance?.balance;
  if (account?.account !== parent || account.deleted || account.evm_address?.toLowerCase() !== parentWallet ||
      !Number.isSafeInteger(balance) || balance < 0) throw new Error("Could not verify parent balance and signing wallet on Hedera testnet");
  return BigInt(balance);
}

async function reconcileBirth(ledger: ReturnType<typeof openLedger>, record: FleetBirth) {
  const body = await mirrorRead(`transactions/${record.transaction}`);
  if (!body) return false;
  const proof = readBirthEvidence(body, record);
  if (!proof) throw new Error("Indexed transaction did not prove this parent-funded account creation");
  const account = await mirrorRead(`accounts/${proof.account}`);
  if (!account) throw new Error("Account has not been indexed yet. Rerun to reconcile.");
  if (!matchesChildAccount(account, proof.account, proof.timestamp, record.wallet)) {
    throw new Error("Indexed child account does not match the approved wallet and creation timestamp");
  }
  ledger.confirmBirth(record.epoch, record.transaction, proof.account, proof.timestamp);
  return true;
}

async function execute() {
  const [epochInput, label, keyInput, option] = process.argv.slice(2);
  const ledgerPath = process.env.CLADE_SELECTOR_PATH ?? process.env.CLADE_LEDGER_PATH ?? "data/ledger.sqlite";
  if (epochInput === "--reconcile" && !label) {
    const ledger = openLedger(ledgerPath, new Set(), new Set());
    try {
      const pending = ledger.pendingBirths();
      const results = await Promise.allSettled(pending.map((entry) => reconcileBirth(ledger, entry)));
      if (results.some((result) => result.status === "rejected")) throw new Error("One or more birth records need Mirror Node reconciliation");
    } finally { ledger.close(); }
    return;
  }
  const epoch = Number(epochInput);
  if (!epochInput || !/^[1-9]\d*$/.test(epochInput) || !Number.isSafeInteger(epoch) ||
      !label || !/^[a-z][a-z0-9-]{1,29}$/.test(label) || !keyInput ||
      (option !== undefined && option !== "--send")) {
    throw new Error("Usage: pnpm birth <epoch> <child-label> <child-ECDSA-public-key> [--send]");
  }
  const childKey = PublicKey.fromStringECDSA(keyInput);
  const childWallet = wallet(childKey);
  const ledger = openLedger(ledgerPath, new Set(), new Set());

  function report(item: FleetBirth) {
    const { epoch, label, parent, wallet, seedTinybar, priceTinybar, transaction, account, consensusTimestamp } = item;
    console.log(JSON.stringify({ epoch, label, parent, wallet, seedTinybar, priceTinybar, transaction, account, consensusTimestamp }));
  }

  let client: Client | undefined;
  try {
    const decision = ledger.epoch(epoch);
    const candidate = decision?.childCandidate;
    if (!decision || !candidate) throw new Error("The requested selector epoch has no child proposal");
    let stored = ledger.birth(epoch);
    if (!stored && !isAdditionalQuantLabel(label)) throw new Error("Use a new quant- label supported by the hosted fleet");
    if (stored && (stored.label !== label || stored.wallet !== childWallet || stored.parent !== candidate.parent)) {
      throw new Error("This epoch already has a birth assigned to another child");
    }
    if (stored && (stored.account || await reconcileBirth(ledger, stored))) {
      report(ledger.birth(epoch)!);
      return;
    }
    if (!stored && decision.accounts.some((agent) => agent.label === label)) throw new Error("Use a new label for the child");
    if (!stored && ledger.latestEpoch()?.epoch !== epoch) throw new Error("Prepare a birth from the latest completed epoch");
    if (option !== "--send") {
      const parent = await mirrorRead(`accounts/${candidate.parent}`);
      const balance = parent?.balance?.balance;
      if (parent?.account !== candidate.parent || parent.deleted || !Number.isSafeInteger(balance) || balance < 0) {
        throw new Error("Could not verify the parent balance");
      }
      checkBirthFunding(decision, BigInt(balance));
      console.log(JSON.stringify({ epoch, label, wallet: childWallet, ...candidate, prepared: Boolean(stored), feeCapTinybar: String(birthFeeCap) }));
      return;
    }

    const keyInput = process.env.CLADE_PARENT_PRIVATE_KEY;
    if (!keyInput) throw new Error("Set the funded parent's testnet ECDSA signing key");
    const key = PrivateKey.fromStringECDSA(keyInput);
    const balance = await parentBalance(candidate.parent, wallet(key.publicKey));
    client = Client.forTestnet().setOperator(candidate.parent, key);
    if (!stored) {
      checkBirthFunding(decision, balance);
      if (await mirrorRead(`accounts/${childWallet}`)) throw new Error("Use a fresh child wallet");
      const signed = await new AccountCreateTransaction()
        .setECDSAKeyWithAlias(childKey)
        .setInitialBalance(Hbar.fromTinybars(candidate.seedTinybar))
        .setMaxTransactionFee(Hbar.fromTinybars(String(birthFeeCap)))
        .setAccountMemo(`Clade ${label} epoch ${epoch}`)
        .freezeWith(client)
        .sign(key);
      if (!signed.transactionId) throw new Error("Account creation has no assigned transaction ID");
      ledger.prepareBirth({
        epoch, label, parent: candidate.parent, wallet: childWallet, seedTinybar: candidate.seedTinybar,
        priceTinybar: candidate.priceTinybar, transaction: signed.transactionId.toString(),
      }, signed.toBytes());
      stored = ledger.birth(epoch);
    }

    if (!stored || stored.wallet !== childWallet || stored.label !== label) throw new Error("Birth changed while preparing; inspect the stored operation");
    if (!stored.account && !await reconcileBirth(ledger, stored)) {
      const transaction = Transaction.fromBytes(stored.signed);
      if (!(transaction instanceof AccountCreateTransaction) || !transaction.transactionId ||
          normalizeTransactionId(transaction.transactionId.toString()) !== stored.transaction) {
        throw new Error("Stored birth transaction does not match the expected operation");
      }
      console.log(JSON.stringify({ transaction: stored.transaction, state: "prepared" }));
      const response = await transaction.execute(client);
      console.log(JSON.stringify({ transaction: stored.transaction, state: "submitted" }));
      await response.getReceipt(client);
      await reconcileBirth(ledger, stored);
    }
    report(ledger.birth(epoch)!);
  } finally {
    client?.close();
    ledger.close();
  }
}

try {
  await execute();
} catch (error) {
  console.error(error instanceof Error ? error.message : "Testnet birth could not be completed");
  process.exitCode = 1;
}
