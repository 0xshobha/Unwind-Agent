import { AccountId, Client, Hbar, TransactionId, TransferTransaction } from "@hiero-ledger/sdk";
import { proto } from "@hiero-ledger/proto";
import type { WalletRelay } from "./contracts.ts";
import { isEntityId } from "./token-report.ts";

function numericAccount(account: proto.IAccountID | null | undefined) {
  if (!account?.accountNum || account.alias?.length) return;
  const id = [account.shardNum ?? 0, account.realmNum ?? 0, account.accountNum].join(".");
  if (isEntityId(id) && id !== "0.0.0") return id;
}

export function walletRelay(encoded: unknown, recipient: string, amount: string, feePayer: unknown): WalletRelay | undefined {
  if (typeof encoded !== "string" || encoded.length > 12000 || typeof feePayer !== "string" || !/^[1-9]\d{0,17}$/.test(amount)) return;
  try {
    const { transactionList } = proto.TransactionList.decode(Buffer.from(encoded, "base64"));
    if (!transactionList.length || transactionList.length > 32) return;
    let expected: WalletRelay | undefined;
    for (const entry of transactionList) {
      if (!entry.signedTransactionBytes?.length) return;
      const signed = proto.SignedTransaction.decode(entry.signedTransactionBytes);
      if (!signed.sigMap?.sigPair?.length || !signed.bodyBytes.length) return;
      const relay = readRelayBody(proto.TransactionBody.decode(signed.bodyBytes), recipient, amount, feePayer);
      if (!relay || (expected && JSON.stringify(expected) !== JSON.stringify(relay))) return;
      expected = relay;
    }
    return expected;
  } catch {
    // Other supported x402 encodings keep using the normal facilitator receipt path.
    return;
  }
}

function readRelayBody(body: proto.TransactionBody, recipient: string, amount: string, feePayer: string): WalletRelay | undefined {
  const id = body.transactionID;
  const start = id?.transactionValidStart;
  const validStart = Number(start?.seconds);
  const nanos = start?.nanos ?? 0;
  const duration = Number(body.transactionValidDuration?.seconds);
  const transfers = body.cryptoTransfer?.transfers?.accountAmounts;
  if (!id || id.scheduled || id.nonce || numericAccount(id.accountID) !== feePayer ||
      !Number.isSafeInteger(validStart) || validStart < 1 || !Number.isInteger(nanos) || nanos < 0 || nanos >= 1_000_000_000 ||
      !Number.isInteger(duration) || duration < 1 || duration > 180 ||
      body.data !== "cryptoTransfer" || body.memo || body.maxCustomFees.length || body.cryptoTransfer?.tokenTransfers?.length ||
      !transfers || transfers.length !== 2 || transfers.some((entry) => entry.isApproval)) return;
  const outgoing = transfers.find((entry) => entry.amount?.toString() === `-${amount}`);
  const incoming = transfers.find((entry) => entry.amount?.toString() === amount);
  const buyer = numericAccount(outgoing?.accountID);
  if (!buyer || numericAccount(incoming?.accountID) !== recipient || new Set([buyer, recipient, feePayer]).size !== 3) return;
  return {
    transaction: `${feePayer}-${validStart}-${String(nanos).padStart(9, "0")}`,
    from: buyer, to: recipient, amountTinybar: amount, kind: "revenue", validStart, validThrough: validStart + duration,
  };
}

export function unsignedWalletPayment(input: { buyer: string; recipient: string; feePayer: string; amount: string }) {
  const { buyer, recipient, feePayer, amount } = input;
  const parties = [buyer, recipient, feePayer];
  if (!parties.every((id) => isEntityId(id) && id !== "0.0.0") || new Set(parties).size !== 3 ||
      !/^[1-9]\d{0,17}$/.test(amount)) {
    throw new Error("Invalid Hedera testnet payment terms");
  }
  const client = Client.forTestnet();
  try {
    const node = Object.values(client.network)[0];
    if (!node) throw new Error("No Hedera testnet payment node available");
    const transaction = new TransferTransaction()
      .addHbarTransfer(buyer, Hbar.fromTinybars(`-${amount}`))
      .addHbarTransfer(recipient, Hbar.fromTinybars(amount))
      .setTransactionId(TransactionId.generate(AccountId.fromString(feePayer)))
      .setNodeAccountIds([AccountId.fromString(node.toString())])
      .freezeWith(client);
    const [entry] = proto.TransactionList.decode(transaction.toBytes()).transactionList;
    if (!entry?.signedTransactionBytes?.length) throw new Error("Could not prepare a Hedera transfer");
    const { bodyBytes } = proto.SignedTransaction.decode(entry.signedTransactionBytes);
    if (!bodyBytes?.length) throw new Error("Could not prepare Hedera transaction bytes");
    return Buffer.from(bodyBytes).toString("base64");
  } finally {
    client.close();
  }
}
