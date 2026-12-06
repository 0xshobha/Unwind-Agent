import { AccountDeleteTransaction, AccountId, Client, Hbar, PrivateKey, TransactionId } from "@hiero-ledger/sdk";
import { normalizeTransactionId, openLedger } from "./ledger.ts";
import { confirmedRetirement, retirementTarget } from "./retirement-policy.ts";

const mirror = "https://testnet.mirrornode.hedera.com/api/v1";

async function read(path: string) {
  const response = await fetch(`${mirror}/${path}`, { signal: AbortSignal.timeout(7000) });
  if (!response.ok) throw new Error(`Mirror Node could not verify retirement evidence (HTTP ${response.status})`);
  return response.json();
}

// Only a genesis Quant created by pnpm fleet:add-quants has its key in .env, so only those can be retired by send.
function retiringKey(account: string) {
  const rows = process.env.CLADE_ADDITIONAL_QUANTS?.trim() ? JSON.parse(process.env.CLADE_ADDITIONAL_QUANTS) as { account: string; privateKey: string }[] : [];
  const key = rows.find((row) => row.account === account)?.privateKey;
  if (!key) throw new Error("send can only retire a Quant whose key is in CLADE_ADDITIONAL_QUANTS; use prepare and sign elsewhere");
  return PrivateKey.fromStringECDSA(key);
}

async function verifyAndRecord(ledger: ReturnType<typeof openLedger>, input: { epoch: number; label: string; account: string; treasury: string; memo: string; txInput: string }) {
  const { epoch, label, account, treasury, memo, txInput } = input;
  const transaction = normalizeTransactionId(txInput);
  const [record, retired] = await Promise.all([read(`transactions/${transaction}`), read(`accounts/${account}`)]);
  const proof = confirmedRetirement(record, { account, treasury, transaction, memo });
  if (!proof || retired.account !== account || retired.deleted !== true) {
    throw new Error("Mirror Node did not establish the account deletion and exact HBAR sweep");
  }
  ledger.recordRetirement({ epoch, label, account, treasury, transaction, ...proof });
  const saved = ledger.retirement(account);
  if (!saved || saved.transaction !== transaction) throw new Error("A different retirement was recorded concurrently");
  console.log(JSON.stringify(saved));
}

async function run() {
  const [mode, epochInput, account, txInput] = process.argv.slice(2);
  const treasury = process.env.CLADE_TREASURY_ACCOUNT;
  const epoch = Number(epochInput);
  if (!epochInput || !/^[1-9]\d*$/.test(epochInput) || !Number.isSafeInteger(epoch) ||
      !account || !treasury || (mode !== "prepare" && mode !== "record" && mode !== "send") ||
      (mode === "record" ? !txInput : txInput !== undefined)) {
    throw new Error("Set CLADE_TREASURY_ACCOUNT and use pnpm retire prepare <epoch> <account> or pnpm retire record <epoch> <account> <tx> or pnpm retire send <epoch> <account>");
  }

  const ledger = openLedger(process.env.CLADE_SELECTOR_PATH ?? process.env.CLADE_LEDGER_PATH ?? "data/ledger.sqlite", new Set(), new Set());
  try {
    const decision = ledger.epoch(epoch);
    if (!decision) throw new Error("The requested selector epoch does not exist");
    const { label, memo } = retirementTarget(decision, account, treasury);
    const prior = ledger.retirement(account);
    if (prior) {
      if (prior.epoch !== epoch || prior.treasury !== treasury || (txInput && prior.transaction !== normalizeTransactionId(txInput))) {
        throw new Error("This account has a different retirement on record");
      }
      console.log(JSON.stringify(prior));
      return;
    }

    if (mode === "record" && txInput) {
      await verifyAndRecord(ledger, { epoch, label, account, treasury, memo, txInput });
      return;
    }

    if (ledger.latestEpoch()?.epoch !== epoch) throw new Error("Prepare a retirement from the latest selector decision");
    const fee = process.env.CLADE_RETIRE_MAX_FEE_TINYBAR;
    if (!fee || !/^[1-9]\d{0,9}$/.test(fee)) throw new Error("Set an explicit retirement fee cap in tinybars");
    const [agent, receiver, tokens, nfts] = await Promise.all([
      read(`accounts/${account}`), read(`accounts/${treasury}`),
      read(`accounts/${account}/tokens?limit=1`), read(`accounts/${account}/nfts?limit=1`),
    ]);
    if (agent.account !== account || agent.deleted || receiver.account !== treasury || receiver.deleted ||
        !Number.isSafeInteger(agent.balance?.balance) || BigInt(agent.balance.balance) <= BigInt(fee)) {
      throw new Error("Retirement requires a live HBAR-funded agent and active treasury");
    }
    if (!Array.isArray(tokens.tokens) || tokens.tokens.length || !Array.isArray(nfts.nfts) || nfts.nfts.length) {
      throw new Error("Resolve the agent's token or NFT associations before retiring the account");
    }

    const client = Client.forTestnet();
    try {
      const tx = new AccountDeleteTransaction().setAccountId(account).setTransferAccountId(treasury)
        .setTransactionId(TransactionId.generate(AccountId.fromString(account)))
        .setTransactionMemo(memo).setMaxTransactionFee(Hbar.fromTinybars(fee))
        .freezeWith(client);
      if (mode === "send") {
        const signed = await tx.sign(retiringKey(account));
        const response = await signed.execute(client);
        const receipt = await response.getReceipt(client);
        if (receipt.status.toString() !== "SUCCESS") throw new Error(`AccountDelete failed: ${receipt.status.toString()}`);
        const txId = response.transactionId.toString();
        // Mirror Node needs a few seconds to index the record before the sweep can be verified.
        for (let attempt = 0; ; attempt++) {
          await new Promise((done) => setTimeout(done, 4000));
          try { await verifyAndRecord(ledger, { epoch, label, account, treasury, memo, txInput: txId }); return; } catch (error) {
            if (attempt >= 7) throw error;
          }
        }
      }
      console.log(JSON.stringify({
        epoch, label, account, treasury, network: "testnet", transaction: tx.transactionId?.toString(),
        feeCapTinybar: fee, unsigned: Buffer.from(tx.toBytes()).toString("base64"),
      }));
    } finally {
      client.close();
    }
  } finally {
    ledger.close();
  }
}

try {
  await run();
} catch (error) {
  console.error(error instanceof Error ? error.message : "Retirement could not be prepared");
  process.exitCode = 1;
}
