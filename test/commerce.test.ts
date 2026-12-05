import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { decodePaymentRequiredHeader, decodePaymentResponseHeader, encodePaymentSignatureHeader } from "@x402/core/http";
import { PrivateKey, Transaction, TransferTransaction } from "@hiero-ledger/sdk";
import { createPaidFetch } from "../src/buyer.ts";
import type { FacilitatorClient } from "@x402/core/server";
import { createCladeService } from "../src/app.ts";

test("a successful x402 report records one pending receipt and recognizes revenue only after mirror confirmation", async () => {
  const from = "0.0.10";
  const to = "0.0.11";
  const payer = "0.0.3";
  const transaction = `${payer}-1796458561-908000387`;
  const amount = 5_000_000;
  const buyerKey = PrivateKey.generateECDSA();
  let settled = 0;
  let mirrorHasTransfer = false;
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
      return { success: true, transaction, network: "hedera:testnet", payer: from };
    },
  };

  const tokenId = "0.0.1234";
  const service = await createCladeService({
    CLADE_PAY_TO: to, CLADE_LEDGER_PATH: ":memory:", CLADE_INDEPENDENT_ACCOUNTS: from,
  }, {
    facilitator,
    mirrorFetch: async (url) => {
      if (String(url).endsWith(`/tokens/${tokenId}`)) return Response.json({
        token_id: tokenId, name: "Fixture", symbol: "FIX", type: "FUNGIBLE_COMMON",
        deleted: false, pause_status: "NOT_APPLICABLE", freeze_default: false,
        admin_key: null, pause_key: null, freeze_key: null, kyc_key: null, wipe_key: null,
        supply_key: null, fee_schedule_key: null,
      });
      if (String(url).endsWith(`/transactions/${transaction}`) && mirrorHasTransfer) {
        return Response.json({ transactions: [{
          transaction_id: transaction, consensus_timestamp: "1796458572.065428595", name: "CRYPTOTRANSFER",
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
    const { response: report, amountTinybar } = await buy(new URL(endpoint));
    assert.equal(amountTinybar, String(amount));
    assert.equal(report.status, 200);
    assert.equal(decodePaymentResponseHeader(report.headers.get("payment-response")!).transaction, transaction);
    assert.equal((await report.json()).tokenId, tokenId);
    assert.equal(settled, 1);
    await service.reconcile();
    const pending = await ledger();
    assert.equal(pending.externalRevenueTinybar, "0");
    assert.equal(pending.entries[0]?.consensusTimestamp, null);
    mirrorHasTransfer = true;
    await service.reconcile();
    await service.reconcile();
    const verified = await ledger();
    assert.equal(verified.externalRevenueTinybar, String(amount));
    assert.equal(verified.entries.length, 1);
    assert.equal(verified.entries[0]?.transaction, transaction);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    service.close();
  }
});
