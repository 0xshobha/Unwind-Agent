import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { decodePaymentRequiredHeader, decodePaymentResponseHeader, encodePaymentSignatureHeader } from "@x402/core/http";
import { PrivateKey, Transaction, TransferTransaction } from "@hiero-ledger/sdk";
import { proto } from "@hiero-ledger/proto";
import { createPaidFetch } from "../src/buyer.ts";
import type { FacilitatorClient } from "@x402/core/server";
import { createCladeService } from "../src/app.ts";
import { normalizeWalletTransaction, paymentSignature, testnetHbarQuote, testnetWalletAccount, verifyPreparedPayment } from "../apps/web/app/components/wallet-payment.ts";

test("x402 reports recognize each settlement once, including an interrupted facilitator response", async () => {
  const from = "0.0.10";
  const to = "0.0.11";
  const payer = "0.0.3";
  const transaction = `${payer}-1796458561-908000387`;
  const amount = 5_000_000;
  const buyerKey = PrivateKey.generateECDSA();
  let settled = 0;
  let mirrorHasTransfer = false;
  let loseReceipt = false;
  let recoveringId: string | undefined;
  let recoveringTimestamp: string | undefined;
  let reportName = "Fixture";
  const facilitator: FacilitatorClient = {
    async getSupported() {
      return { kinds: [{ x402Version: 2, scheme: "exact", network: "hedera:testnet", extra: { feePayer: payer } }], extensions: [], signers: {} };
    },
    async verify(payload, requirement) {
      assert.equal(requirement.payTo, to);
      assert.equal(requirement.amount, String(amount));
      if (typeof payload.payload.transaction !== "string") return { isValid: false };
      const transfer = Transaction.fromBytes(Buffer.from(payload.payload.transaction, "base64"));
      assert.ok(transfer instanceof TransferTransaction);
      assert.ok(buyerKey.publicKey.verifyTransaction(transfer));
      assert.equal(transfer.transactionId?.accountId?.toString(), payer);
      assert.deepEqual(Object.fromEntries(transfer.hbarTransfersList.map(({ accountId, amount }) =>
        [accountId.toString(), Number(amount.toTinybars().toString())]
      )), { [from]: -amount, [to]: amount });
      return { isValid: true, payer: from };
    },
    async settle() {
      settled++;
      if (loseReceipt) throw new Error("The facilitator response was interrupted");
      return { success: true, transaction, network: "hedera:testnet", payer: from };
    },
  };

  const tokenId = "0.0.1234";
  const service = await createCladeService({
    CLADE_PAY_TO: to, CLADE_LEDGER_PATH: ":memory:", CLADE_INDEPENDENT_ACCOUNTS: from,
    CLADE_WALLETCONNECT_PROJECT_ID: "a".repeat(32), CLADE_PUBLIC_ORIGIN: "https://clade.example",
  }, {
    facilitator,
    mirrorFetch: async (url) => {
      if (String(url).endsWith(`/tokens/${tokenId}`)) return Response.json({
        token_id: tokenId, name: reportName, symbol: "FIX", type: "FUNGIBLE_COMMON",
        deleted: false, pause_status: "NOT_APPLICABLE", freeze_default: false,
        admin_key: null, pause_key: null, freeze_key: null, kyc_key: null, wipe_key: null,
        supply_key: null, fee_schedule_key: null,
      });
      const known = String(url).endsWith(`/transactions/${transaction}`) && mirrorHasTransfer;
      const recovered = recoveringTimestamp && String(url).endsWith(`/transactions/${recoveringId}`);
      if (known || recovered) {
        return Response.json({ transactions: [{
          transaction_id: known ? transaction : recoveringId, consensus_timestamp: known ? "1796458572.065428595" : recoveringTimestamp,
          name: "CRYPTOTRANSFER",
          result: "SUCCESS", scheduled: false, nonce: 0, token_transfers: [], nft_transfers: [],
          transfers: [{ account: from, amount: -amount, is_approval: false }, { account: to, amount, is_approval: false }],
        }] });
      }
      return new Response(null, { status: 404 });
    },
  });

  const server = service.app.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const base = `http://127.0.0.1:${address.port}`;
    const ledger = async () => (await fetch(`${base}/api/ledger`)).json();
    const receiptUrl = `${base}/api/ledger/settlements/${encodeURIComponent(transaction)}`;
    assert.equal((await fetch(`${base}/api/ledger/settlements/invalid`)).status, 400);
    assert.equal(await (await fetch(receiptUrl)).json(), null);
    const quote = async (endpoint: string) => {
      const response = await fetch(endpoint, { headers: { Accept: "application/json" } });
      assert.equal(response.status, 402);
      const challenge = decodePaymentRequiredHeader(response.headers.get("payment-required")!);
      assert.equal(challenge.accepts[0]?.extra.feePayer, payer);
      return challenge;
    };
    const pay = async (endpoint: string, fixture: string) => {
      const challenge = await quote(endpoint);
      return fetch(endpoint, { headers: {
        Accept: "application/json",
        "PAYMENT-SIGNATURE": encodePaymentSignatureHeader({
          x402Version: 2, resource: challenge.resource, accepted: challenge.accepts[0]!, payload: { fixture },
        }),
      } });
    };

    const endpoint = `${base}/a/quant/tokens/${tokenId}`;
    assert.equal((await pay(endpoint, "rejected")).status, 402);
    const buy = createPaidFetch(from, buyerKey.toStringDer(), to, String(amount));
    await assert.rejects(buy(new URL(`${base}/a/quant/tokens/0.0.1235`)), /HTTP 404/);
    assert.equal(settled, 0);
    const challenge = await quote(endpoint);
    assert.equal(testnetHbarQuote(challenge, "0.0.99"), undefined);
    const offer = testnetHbarQuote(challenge, to);
    assert.ok(offer);
    const prepare = (feePayer: string) => fetch(`${base}/api/wallet/prepare`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ buyer: from, recipient: to, feePayer, tokenId, amount: offer.amount }),
    });
    assert.equal((await prepare("0.0.98")).status, 409);
    const prepared = await prepare(payer);
    assert.equal(prepared.status, 200);
    const { body } = await prepared.json();
    const expectedTransaction = await verifyPreparedPayment(body, from, offer);
    assert.equal(testnetWalletAccount(`hedera:testnet:${from}-abcde`), from);
    assert.equal(testnetWalletAccount(`hedera:mainnet:${from}`), undefined);
    assert.equal(testnetWalletAccount("hedera:testnet:0.0.0"), undefined);
    await assert.rejects(verifyPreparedPayment(body, from, { ...offer, amount: "1" }), /does not match/);
    await assert.rejects(verifyPreparedPayment(body, from, { ...offer, payTo: "0.0.99" }), /does not match/);
    await assert.rejects(verifyPreparedPayment(body, from, { ...offer, extra: { ...offer.extra, feePayer: "0.0.99" } }), /does not match/);
    const withWrongTerms = proto.TransactionBody.decode(Buffer.from(body, "base64"));
    const [debit] = withWrongTerms.cryptoTransfer!.transfers!.accountAmounts!;
    debit!.isApproval = true;
    const altered = Buffer.from(proto.TransactionBody.encode(withWrongTerms).finish()).toString("base64");
    await assert.rejects(verifyPreparedPayment(altered, from, offer), /does not match/);
    const unsigned = Transaction.fromBytes(proto.TransactionList.encode({ transactionList: [{
      signedTransactionBytes: proto.SignedTransaction.encode({ bodyBytes: Buffer.from(body, "base64") }).finish(),
    }] }).finish());
    assert.equal(normalizeWalletTransaction(unsigned.transactionId!.toString()), expectedTransaction);
    const signed = await unsigned.sign(buyerKey);
    const [signedNode] = proto.TransactionList.decode(signed.toBytes()).transactionList;
    const sigMap = proto.SignedTransaction.decode(signedNode!.signedTransactionBytes!).sigMap;
    const signature = await paymentSignature(challenge, offer, body, Buffer.from(proto.SignatureMap.encode(sigMap!).finish()).toString("base64"));
    const report = await fetch(endpoint, { headers: { Accept: "application/json", "Payment-Signature": signature } });
    assert.equal(report.status, 200);
    assert.equal(decodePaymentResponseHeader(report.headers.get("payment-response")!).transaction, transaction);
    assert.equal((await report.json()).tokenId, tokenId);
    assert.equal(settled, 1);
    await service.reconcile();
    const pending = await ledger();
    assert.equal(pending.externalRevenueTinybar, "0");
    assert.equal(pending.entries[0]?.consensusTimestamp, null);
    assert.deepEqual(await (await fetch(receiptUrl)).json(), { transaction, consensusTimestamp: null });
    mirrorHasTransfer = true;
    await service.reconcile();
    await service.reconcile();
    const verified = await ledger();
    assert.equal(verified.externalRevenueTinybar, String(amount));
    assert.equal(verified.entries.length, 1);
    assert.equal(verified.entries[0]?.transaction, transaction);
    assert.deepEqual(await (await fetch(receiptUrl)).json(), {
      transaction, consensusTimestamp: verified.entries[0].consensusTimestamp,
    });
    assert.equal(verified.externalPayerCount, 1);
    const csv = await fetch(`${base}/api/ledger.csv`);
    assert.equal(csv.status, 200);
    assert.match(csv.headers.get("content-disposition")!, /attachment; filename="?clade-ledger\.csv"?$/);
    assert.equal((await csv.text()).split("\r\n")[1],
      `${transaction},revenue,${amount},independent,${verified.entries[0].consensusTimestamp},`);

    const preparedRecovery = await prepare(payer);
    const setCookie = preparedRecovery.headers.get("set-cookie");
    assert.match(setCookie ?? "", /^__Host-clade-receipt=[a-f0-9]{64};.*HttpOnly.*Secure.*SameSite=Strict/i);
    const cookie = setCookie!.split(";")[0]!;
    const newBody = (await preparedRecovery.json()).body as string;
    recoveringId = await verifyPreparedPayment(newBody, from, offer);
    const retryUnsigned = Transaction.fromBytes(proto.TransactionList.encode({ transactionList: [{
      signedTransactionBytes: proto.SignedTransaction.encode({ bodyBytes: Buffer.from(newBody, "base64") }).finish(),
    }] }).finish());
    const retrySigned = await retryUnsigned.sign(buyerKey);
    const [retryNode] = proto.TransactionList.decode(retrySigned.toBytes()).transactionList;
    const retryMap = proto.SignedTransaction.decode(retryNode!.signedTransactionBytes!).sigMap;
    const retrySignature = await paymentSignature(challenge, offer, newBody,
      Buffer.from(proto.SignatureMap.encode(retryMap!).finish()).toString("base64"));
    loseReceipt = true;
    const interrupted = await fetch(endpoint, { headers: { Accept: "application/json", "Payment-Signature": retrySignature, Cookie: cookie } });
    loseReceipt = false;
    assert.equal(interrupted.ok, false);
    assert.equal(settled, 2);
    const recoveryUrl = `${base}/api/ledger/settlements/${encodeURIComponent(recoveringId)}`;
    const reportRecovery = `${base}/api/wallet/report/${encodeURIComponent(recoveringId)}`;
    assert.deepEqual(await (await fetch(recoveryUrl)).json(), { transaction: recoveringId, consensusTimestamp: null });
    assert.equal((await fetch(reportRecovery)).status, 404);
    assert.equal((await fetch(reportRecovery, { headers: { Cookie: cookie } })).status, 202);
    assert.equal((await ledger()).entries.length, 1);
    reportName = "Later metadata";
    recoveringTimestamp = `${Math.floor(Date.now() / 1000)}.123456789`;
    await service.reconcile();
    await service.reconcile();
    assert.deepEqual(await (await fetch(recoveryUrl)).json(), {
      transaction: recoveringId, consensusTimestamp: recoveringTimestamp, walletReport: true, walletCheckout: true,
    });
    const recoveredLedger = await ledger();
    assert.equal(recoveredLedger.entries.length, 2);
    assert.equal(recoveredLedger.externalRevenueTinybar, String(amount * 2));
    assert.equal(recoveredLedger.externalPayerCount, 1);
    const wrongCookie = `__Host-clade-receipt=${"f".repeat(64)}`;
    assert.equal((await fetch(reportRecovery, { headers: { Cookie: wrongCookie } })).status, 404);
    const recoveredReport = await fetch(reportRecovery, { headers: { Cookie: cookie } });
    assert.equal(recoveredReport.status, 200);
    assert.equal(recoveredReport.headers.get("cache-control"), "private, no-store");
    const savedReport = await recoveredReport.json();
    assert.equal(savedReport.tokenId, tokenId);
    assert.equal(savedReport.name, "Fixture");
    assert.equal(settled, 2);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    service.close();
  }

  const reports = await createCladeService({ CLADE_REPORT_ONLY: "1", CLADE_PAY_TO: to, CLADE_LEDGER_PATH: ":memory:" }, { facilitator });
  const reportServer = reports.app.listen(0, "127.0.0.1");
  await once(reportServer, "listening");
  try {
    const address = reportServer.address();
    assert.ok(address && typeof address === "object");
    const base = `http://127.0.0.1:${address.port}`;
    for (const path of ["/", "/dashboard/", "/api/ledger", "/api/fleet", "/health"]) {
      assert.equal((await fetch(`${base}${path}`)).status, 404);
    }
    for (const path of ["/a/forge/assess", "/a/quant/decide", `/a/quant/tokens/${tokenId}`]) {
      assert.equal((await fetch(`${base}${path}`, { method: "POST" })).status, 404);
    }
    const quote = await fetch(`${base}/a/quant/tokens/${tokenId}`, { headers: { Accept: "application/json" } });
    assert.equal(quote.status, 402);
    assert.equal(decodePaymentRequiredHeader(quote.headers.get("payment-required")!).accepts[0]?.payTo, to);
  } finally {
    await new Promise<void>((resolve, reject) => reportServer.close((error) => error ? reject(error) : resolve()));
    reports.close();
  }
});
