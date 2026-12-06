import assert from "node:assert/strict";
import { test } from "node:test";
import { decodePaymentSignatureHeader, encodePaymentRequiredHeader, encodePaymentResponseHeader } from "@x402/core/http";
import { proto } from "@hiero-ledger/proto";
import { PrivateKey, Transaction } from "@hiero-ledger/sdk";
import { decodeFunctionData, parseAbi } from "viem";
import { packetToBytes } from "viem/ens";
import { ensPriceCall, ensPriceEpoch } from "../src/ens-price.ts";
import { epochSeconds } from "../src/selector.ts";
import { exceedsCombinedTreasuryBudget, guardAdviceBudget } from "../src/treasury-policy.ts";
import { adviceVote, chooseAdvisers, purchaseAdvice } from "../src/treasury-advice.ts";
import { marketSource } from "../src/forecast.ts";

test("ENS pricing changes only the selector price key on a direct Clade subname", () => {
  const resolver = "0x1111111111111111111111111111111111111111";
  const call = ensPriceCall("quant.clade.eth", "clade.eth", resolver, "4500000");
  const abi = parseAbi(["function setText(bytes name, string key, string value)"]);
  assert.equal(call.to, resolver);
  assert.deepEqual(decodeFunctionData({ abi, data: call.data }).args, [
    `0x${Buffer.from(packetToBytes("quant.clade.eth")).toString("hex")}`, "eth.clade.price", "4500000",
  ]);
  assert.throws(() => ensPriceCall("clade.eth", "clade.eth", resolver, "4500000"));
  assert.throws(() => ensPriceCall("quant.clade.eth", "clade.eth", resolver, "0"));
});

test("ENS price evidence uses the decision active when the write was mined", () => {
  const close = 166341n * BigInt(epochSeconds);
  assert.equal(ensPriceEpoch(close - 1n), 166339);
  assert.equal(ensPriceEpoch(close), 166340);
  assert.equal(ensPriceEpoch(close + BigInt(epochSeconds) - 1n), 166340);
  assert.equal(ensPriceEpoch(close + BigInt(epochSeconds)), 166341);
  assert.throws(() => ensPriceEpoch(0n), /Invalid price transaction timestamp/);
});

test("the treasurer selects the best two graded active quants and abstains on risk or ambiguous advice", () => {
  const base = { label: "quant", nextPriceTinybar: "10", reason: "", census: "active", action: "keep",
    balanceTinybar: "10", revenueTinybar: "10", costTinybar: "0", externalOrders: 1, gradedForecasts: 2 } as const;
  const accounts = [
    { ...base, account: "0.0.10", skill: 0.4 },
    { ...base, account: "0.0.11", skill: 0.5 },
    { ...base, account: "0.0.12", skill: 0.7 },
    { ...base, account: "0.0.13", skill: 0.9, action: "pause" as const },
  ];
  const endpoints = Object.fromEntries(accounts.map(({ account }) => [account, "https://clade.example/a/quant/decide"]));
  const advisers = chooseAdvisers({ epoch: 1, accounts, childCandidate: null }, endpoints, "0.0.15");
  assert.deepEqual(advisers.map(({ account }) => account), ["0.0.12", "0.0.11"]);
  const window = { baselineAt: 3600, baselineUsd: 0.04425, targetAt: 10800, amountTinybar: "4500000" };
  const opinions = [
    { ...window, account: "0.0.12", skill: 0.7, probabilityUp: 0.6, signal: "REVIEW", transaction: "first" },
    { ...window, account: "0.0.11", skill: 0.5, probabilityUp: 0.4, signal: "REVIEW", transaction: "second" },
  ] as const;
  assert.equal(adviceVote([...opinions], 3700)?.buy, true);
  assert.equal(adviceVote([opinions[0], { ...opinions[1], signal: "WAIT" }], 3700)?.buy, false);
  assert.equal(adviceVote([opinions[0], opinions[0]], 3700), null);
  assert.equal(adviceVote([opinions[0], { ...opinions[1], baselineUsd: 0.045 }], 3700), null);
  assert.equal(adviceVote([...opinions], 7200), null);
});

test("the treasury reserves room for both advice payments under the swap spending limit", () => {
  assert.doesNotThrow(() => guardAdviceBudget(1500n, 500n, 40n, 40n, 10n));
  assert.throws(() => guardAdviceBudget(1500n, 500n, 41n, 40n, 10n), /10% spending limit/);
  assert.equal(exceedsCombinedTreasuryBudget(1500n, 500n, 40n, 45n, 16n), true);
  assert.equal(exceedsCombinedTreasuryBudget(1500n, 500n, 40n, 44n, 16n), false);
});

test("treasury pause is checked at the signed x402 relay boundary", async () => {
  const adviser = { account: "0.0.15", endpoint: new URL("https://clade.example/a/quant/decide"), skill: 0.7 };
  const treasury = "0.0.20";
  const tokenId = "0.0.1183558";
  const feePayer = "0.0.3";
  const key = PrivateKey.generateECDSA();
  let signedRequests = 0;
  let beforeRelayCalls = 0;
  let allowed = false;
  let recorded = 0;
  let intents = 0;
  const get: typeof fetch = async (input) => {
    assert.ok(input instanceof Request);
    const signature = input.headers.get("payment-signature");
    if (!signature) return new Response(null, { status: 402, headers: {
      "Payment-Required": encodePaymentRequiredHeader({
        x402Version: 2, resource: { url: adviser.endpoint.href },
        accepts: [{ scheme: "exact", network: "hedera:testnet", asset: "0.0.0", payTo: adviser.account,
          amount: "4500000", maxTimeoutSeconds: 60, extra: { feePayer } }],
      }),
    } });
    signedRequests++;
    const payload = decodePaymentSignatureHeader(signature);
    const signed = Buffer.from(payload.payload.transaction as string, "base64");
    assert.ok(proto.TransactionList.decode(signed).transactionList.length);
    const hederaTransaction = Transaction.fromBytes(signed);
    assert.ok(key.publicKey.verifyTransaction(hederaTransaction));
    const baselineAt = Math.floor(Date.now() / 3600000) * 3600;
    return Response.json({ report: { tokenId }, assessment: { signal: "REVIEW", rationale: "Fixture" },
      forecast: { baselineAt, baselineUsd: 0.04452, targetAt: baselineAt + 7200, probabilityUp: 0.61, source: marketSource },
    }, { headers: {
      "Payment-Response": encodePaymentResponseHeader({
        success: true, transaction: hederaTransaction.transactionId!.toString(), network: "hedera:testnet", payer: treasury,
      }),
    } });
  };
  const purchase = () => purchaseAdvice(adviser, treasury, key.toStringDer(), 5_000_000n, tokenId, () => { recorded++; }, {
    async allowSpending() {
      beforeRelayCalls++;
      if (!allowed) throw new Error("Treasury spending is paused on HCS");
    },
    noteRelay(relay) {
      assert.equal(relay.kind, "cost");
      assert.equal(relay.amountTinybar, "4500000");
      assert.equal(relay.to, adviser.account);
      intents++;
    },
    fetch: get,
  });
  await assert.rejects(purchase(), /Treasury spending is paused/);
  assert.equal(beforeRelayCalls, 1);
  assert.equal(signedRequests, 0);
  assert.equal(recorded, 0);
  assert.equal(intents, 0);
  allowed = true;
  assert.equal((await purchase()).probabilityUp, 0.61);
  assert.equal(beforeRelayCalls, 2);
  assert.equal(signedRequests, 1);
  assert.equal(recorded, 1);
  assert.equal(intents, 1);
});
