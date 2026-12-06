import assert from "node:assert/strict";
import { test } from "node:test";
import { decodePaymentSignatureHeader, encodePaymentRequiredHeader, encodePaymentResponseHeader } from "@x402/core/http";
import type { PaymentRequirements } from "@x402/core/types";
import { PrivateKey, Transaction } from "@hiero-ledger/sdk";
import { createHbarPaymentPolicy, createPaidFetch, paidRequestForToken } from "../src/buyer.ts";

const quote: PaymentRequirements = {
  scheme: "exact", network: "hedera:testnet", asset: "0.0.0", payTo: "0.0.10",
  amount: "5000000", maxTimeoutSeconds: 300, extra: { feePayer: "0.0.12" },
};

test("buyer accepts only the pinned testnet recipient, HBAR and quote cap", () => {
  const select = createHbarPaymentPolicy("0.0.10", "5000000");
  assert.deepEqual(select(2, [
    { ...quote, network: "hedera:mainnet" },
    { ...quote, payTo: "0.0.11" },
    { ...quote, asset: "0.0.77" },
    { ...quote, amount: "5000001" },
    { ...quote, amount: "5e6" },
    { ...quote, extra: { assetTransferMethod: "transferExecutor" } },
    quote,
  ]), [quote]);
  assert.deepEqual(select(1, [quote]), []);
});

test("buyer requires a recipient and positive cap", () => {
  assert.throws(() => createHbarPaymentPolicy("0.0.0", "100"));
  assert.throws(() => createHbarPaymentPolicy("0.0.10", "0"));
});

test("the buyer supplies live-style token facts when ENS resolves to Forge", async () => {
  const forge = new URL("https://clade.example/a/forge/assess");
  const get = async (url: RequestInfo | URL) => {
    assert.equal(String(url), "https://testnet.mirrornode.hedera.com/api/v1/tokens/0.0.1234");
    return Response.json({ token_id: "0.0.1234", name: "Fixture", symbol: "FIX", type: "FUNGIBLE_COMMON",
      deleted: false, pause_status: "NOT_APPLICABLE", freeze_default: false,
      admin_key: null, pause_key: null, freeze_key: null, kyc_key: null, wipe_key: null, supply_key: null, fee_schedule_key: null,
    });
  };
  const request = await paidRequestForToken(forge, "0.0.1234", get);
  assert.equal(request?.method, "POST");
  assert.deepEqual(JSON.parse(request?.body as string), {
    tokenId: "0.0.1234", status: "active", controls: [], restrictions: [],
  });
  await assert.rejects(paidRequestForToken(forge, undefined, get), /token ID/);
});

test("an ENS purchase signs the discovered resource and matches its facilitator transaction", async () => {
  const endpoint = new URL("https://clade.example/a/quant/decide");
  const wallet = PrivateKey.generateECDSA();
  const buyer = "0.0.11";
  let resource = "https://clade.example/a/forge/assess";
  let feePayer = "0.0.12";
  let wrongReceipt = false;
  let signedRequests = 0;
  const get: typeof fetch = async (input) => {
    assert.ok(input instanceof Request);
    const signature = input.headers.get("payment-signature");
    if (!signature) {
      return new Response(null, { status: 402, headers: {
        "Payment-Required": encodePaymentRequiredHeader({
          x402Version: 2, resource: { url: resource }, accepts: [{ ...quote, extra: { feePayer } }],
        }),
      } });
    }
    signedRequests++;
    const { payload } = decodePaymentSignatureHeader(signature);
    const transaction = Transaction.fromBytes(Buffer.from(String(payload.transaction), "base64"));
    assert.ok(wallet.publicKey.verifyTransaction(transaction));
    return Response.json({}, { headers: {
      "Payment-Response": encodePaymentResponseHeader({
        success: true, network: "hedera:testnet", payer: buyer,
        transaction: wrongReceipt ? "0.0.12-1796458600-000000001" : transaction.transactionId!.toString(),
      }),
    } });
  };
  const pay = createPaidFetch(buyer, wallet.toStringDer(), quote.payTo, quote.amount, get);
  const buy = () => pay(endpoint, { method: "POST" }, { requireHostedQuote: true });
  await assert.rejects(buy(), /exact resource/);
  resource = endpoint.href;
  feePayer = quote.payTo;
  await assert.rejects(buy(), /exact resource/);
  assert.equal(signedRequests, 0);
  feePayer = "0.0.12";
  assert.equal((await buy()).amountTinybar, quote.amount);
  wrongReceipt = true;
  await assert.rejects(buy(), /facilitator returned a different transaction/);
  assert.equal(signedRequests, 2);
});
