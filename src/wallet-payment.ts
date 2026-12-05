import { AccountId, Client, Hbar, TransactionId, TransferTransaction } from "@hiero-ledger/sdk";
import { proto } from "@hiero-ledger/proto";
import { isEntityId } from "./token-report.ts";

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
