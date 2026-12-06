import type { proto as hedera } from "@hiero-ledger/proto";
import type { PaymentRequired, PaymentRequirements } from "@x402/core/types";

const accountPattern = /^hedera:testnet:(\d+\.\d+\.\d+)(?:-[a-z]{5})?$/;
const decode = (value: string) => Uint8Array.from(atob(value), (character) => character.charCodeAt(0));

export function testnetWalletAccount(address: string) {
  const account = accountPattern.exec(address)?.[1];
  return account && account !== "0.0.0" ? account : undefined;
}

export function testnetHbarQuote(challenge: PaymentRequired, recipient: string) {
  if (challenge.x402Version !== 2) return;
  return challenge.accepts.find((offer) => offer.scheme === "exact" && offer.network === "hedera:testnet" &&
    offer.asset === "0.0.0" && offer.payTo === recipient && /^[1-9]\d{0,17}$/.test(offer.amount) &&
    (offer.extra?.assetTransferMethod === undefined || offer.extra.assetTransferMethod === "cryptoTransfer") &&
    typeof offer.extra?.feePayer === "string" && /^\d+\.\d+\.\d+$/.test(offer.extra.feePayer));
}

function accountId(account: hedera.IAccountID | null | undefined) {
  if (!account?.accountNum || account.alias?.length) return;
  return [account.shardNum ?? 0, account.realmNum ?? 0, account.accountNum].map((part) => part.toString()).join(".");
}

export async function verifyPreparedPayment(body: string, buyer: string, offer: PaymentRequirements) {
  const { proto } = await import("@hiero-ledger/proto");
  const transfer = proto.TransactionBody.decode(decode(body));
  const envelope = transfer.transactionID;
  const start = envelope?.transactionValidStart;
  const seconds = start?.seconds?.toString();
  const nanos = start?.nanos ?? 0;
  const feePayer = accountId(envelope?.accountID);
  const duration = Number(transfer.transactionValidDuration?.seconds?.toString());
  const amounts = transfer.cryptoTransfer?.transfers?.accountAmounts ?? [];
  const recipient = offer.payTo;
  const amount = BigInt(offer.amount);
  const expected = new Map([[buyer, -amount], [recipient, amount]]);

  if (transfer.data !== "cryptoTransfer" || transfer.cryptoTransfer?.tokenTransfers?.length ||
      transfer.maxCustomFees.length || envelope?.scheduled || envelope?.nonce || transfer.memo ||
      !feePayer || feePayer !== offer.extra?.feePayer || new Set([buyer, recipient, feePayer]).size !== 3 ||
      !seconds || !/^[1-9]\d{0,11}$/.test(seconds) || !Number.isInteger(nanos) || nanos < 0 || nanos >= 1_000_000_000 ||
      !Number.isInteger(duration) || duration < 1 || duration > 180 || !accountId(transfer.nodeAccountID) ||
      amounts.length !== expected.size) {
    throw new Error("The prepared transfer does not match the displayed Hedera quote.");
  }
  for (const item of amounts) {
    const id = accountId(item.accountID);
    const value = item.amount?.toString();
    if (!id || !value || item.isApproval || expected.get(id) !== BigInt(value)) {
      throw new Error("The prepared transfer does not match the displayed Hedera quote.");
    }
    expected.delete(id);
  }
  return `${feePayer}-${seconds}-${String(nanos).padStart(9, "0")}`;
}

export function normalizeWalletTransaction(transaction: string) {
  return transaction.replace(/@(\d+)\.(\d{9})$/, "-$1-$2");
}

export async function paymentSignature(challenge: PaymentRequired, offer: PaymentRequirements, body: string, signatureMap: string) {
  const [{ proto }, { encodePaymentSignatureHeader }] = await Promise.all([
    import("@hiero-ledger/proto"), import("@x402/core/http"),
  ]);
  const sigMap = proto.SignatureMap.decode(decode(signatureMap));
  if (!sigMap.sigPair.length) throw new Error("The wallet returned no transaction signature");
  const signedTransactionBytes = proto.SignedTransaction.encode({ bodyBytes: decode(body), sigMap }).finish();
  const bytes = proto.TransactionList.encode({ transactionList: [{ signedTransactionBytes }] }).finish();
  const transaction = btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(""));
  return encodePaymentSignatureHeader({ x402Version: 2, resource: challenge.resource, accepted: offer, payload: { transaction } });
}
