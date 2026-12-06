import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { decodePaymentSignatureHeader, encodePaymentRequiredHeader, encodePaymentResponseHeader } from "@x402/core/http";
import { PrivateKey, Transaction } from "@hiero-ledger/sdk";
import { guardAdviceBudget, guardTreasurySwap, treasuryExecutionMode, treasuryGasBudget } from "../src/treasury-policy.ts";
import { normalizeTransactionId, openLedger } from "../src/ledger.ts";
import { verifyTreasuryDecision, verifyTreasuryPublication } from "../src/treasury-evidence.ts";
import { collectVerifiedAdvice } from "../src/treasury-advice.ts";
import { marketSource } from "../src/forecast.ts";

const base = { amount: 8n, balance: 200n, reserve: 100n, fees: 2n, quote: 1000n, minimumFloor: 900n, slippageBps: 100n };
const advisers = ["0.0.15", "0.0.16"];
const saleToken = "0.0.1183558";
const treasury = "0.0.12";
const payments = advisers.map((to, index) => ({
  transaction: `0.0.3-17964795${40 + index}-123723679`, from: treasury, to, amountTinybar: "4500000", kind: "cost" as const,
}));
const opinions = payments.map((payment, index) => ({
  account: payment.to, skill: index ? 0.7 : 0.4, probabilityUp: 0.5214, signal: "REVIEW",
  transaction: payment.transaction, baselineAt: 1796479200, baselineUsd: 0.04452, targetAt: 1796486400,
  amountTinybar: payment.amountTinybar,
}));
const treasuryMirror: typeof fetch = async (url) => Response.json({ transactions: payments.filter(({ transaction }) =>
  String(url).endsWith(transaction)).map((payment) => ({
  transaction_id: payment.transaction, consensus_timestamp: "1796479547.337067097", result: "SUCCESS",
  name: "CRYPTOTRANSFER", nonce: 0, scheduled: false, token_transfers: [], nft_transfers: [],
  transfers: [{ account: treasury, amount: -4500000, is_approval: false }, { account: payment.to, amount: 4500000, is_approval: false }],
})) });

function recordOpinions(ledger: ReturnType<typeof openLedger>, epoch: number) {
  for (const [index, payment] of payments.entries()) {
    ledger.recordTreasuryAdvicePayment(epoch, payment);
    ledger.recordTreasuryAdviceOpinion(epoch, payment.transaction, opinions[index]!);
  }
}

test("treasury dry run stops sends and the notional ceiling blocks simulation and send", () => {
  assert.equal(treasuryExecutionMode("send", 8n, 8n, "true"), "simulate");
  assert.equal(treasuryExecutionMode("send", 8n, 8n, "false"), "send");
  assert.equal(treasuryExecutionMode("quote", 9n, 8n, undefined), "quote");
  assert.throws(() => treasuryExecutionMode("send", 9n, 8n, "false"), /exceeds CLADE_TREASURY_MAX_NOTIONAL/);
  assert.throws(() => treasuryExecutionMode("simulate", 9n, 8n, undefined), /exceeds CLADE_TREASURY_MAX_NOTIONAL/);
  assert.equal(treasuryExecutionMode("send", 8n, 8n, undefined), "simulate");
  assert.throws(() => treasuryExecutionMode("send", 8n, 8n, "0"), /must be true or false/);
});

test("treasury uses the higher of the strategy floor and the slippage floor", () => {
  assert.equal(guardTreasurySwap(base).amountOutMin, 990n);
  assert.equal(guardTreasurySwap({ ...base, minimumFloor: 996n }).amountOutMin, 996n);
});

test("treasury protects its reserve, fee budget, quote floor and slippage cap", () => {
  assert.throws(() => guardTreasurySwap({ ...base, amount: 9n }));
  assert.throws(() => guardTreasurySwap({ ...base, quote: 899n }));
  assert.throws(() => guardTreasurySwap({ ...base, slippageBps: 101n }));
  assert.throws(() => guardTreasurySwap({ ...base, reserve: 201n }));
});

test("treasury rounds gas fees up to tinybars and reports separate cap and funding failures", () => {
  const input = { amount: 8n, balance: 200n, reserve: 100n, feeCap: 4n, gas: 1n, gasPrice: 25_000_000_000n };
  assert.deepEqual(treasuryGasBudget(input), { estimatedFee: 3n, availableFee: 2n, shortfall: 10n, overFeeCap: false });
  assert.deepEqual(treasuryGasBudget({ ...input, gasPrice: 20_000_000_000n, feeCap: 1n, balance: 209n }), {
    estimatedFee: 2n, availableFee: 2n, shortfall: 0n, overFeeCap: true,
  });
  assert.throws(() => treasuryGasBudget({ ...input, gasPrice: 0n }), /valid Hedera gas estimate/);
});

test("treasury accepts only the HCS publication for the exact verified swap", async () => {
  const swap = {
    hash: `0x${"12".repeat(32)}`, transaction: "0.0.11-1796479543-123723679",
    consensusTimestamp: "1796479547.337067097", treasury: "0.0.12", inputTinybar: "1000",
    receivedSauceAtomic: "550", chargedFeeTinybar: "2",
  };
  const publication = { topic: "0.0.10", sequence: "9" };
  const response = (patch: object = {}, sequence = 9) => async (url: URL | RequestInfo, init?: RequestInit) => {
    assert.match(String(url), /\/topics\/0\.0\.10\/messages\/9$/);
    assert.equal(init?.redirect, "error");
    return Response.json({
      topic_id: publication.topic, sequence_number: sequence, message: Buffer.from(
        JSON.stringify({ v: 1, event: "TREASURY_SWAP", ...swap, ...patch }),
      ).toString("base64"),
    });
  };
  assert.deepEqual(await verifyTreasuryPublication(swap, publication, response()), publication);
  await assert.rejects(verifyTreasuryPublication(swap, publication, response({ chargedFeeTinybar: "3" })), /does not match/);
  await assert.rejects(verifyTreasuryPublication(swap, publication, response({ event: "DECISION" })), /does not match/);
  await assert.rejects(verifyTreasuryPublication(swap, publication, response({}, 8)), /different treasury HCS message/);
  await assert.rejects(verifyTreasuryPublication(swap, { ...publication, sequence: "0" }, response()), /positive message sequence/);
});

test("a paid treasury decision binds an indexed HCS message, two earlier advice transfers, and the swap", async () => {
  const swap = {
    hash: `0x${"12".repeat(32)}`, transaction: "0.0.11-1796479549-123723679",
    consensusTimestamp: "1796479550.337067097", treasury, inputTinybar: "1000",
    receivedSauceAtomic: "550", chargedFeeTinybar: "2",
  };
  const publication = { topic: "0.0.10", sequence: "9" };
  const event = {
    v: 1, event: "DECISION", guard: "passed", epoch: 42, swap: swap.hash,
    amountTinybar: swap.inputTinybar, feeCapTinybar: "3", minimumSauceAtomic: "500",
    opinions, payments: payments.map(({ transaction }) => transaction),
  };
  const mirror = (patch: object = {}, adviceGet = treasuryMirror): typeof fetch => async (url, init) => {
    assert.equal(init?.redirect, "error");
    if (String(url).endsWith("/topics/0.0.10/messages/9")) {
      return Response.json({
        topic_id: publication.topic, sequence_number: 9, consensus_timestamp: "1796479560.337067097",
        message: Buffer.from(JSON.stringify({ ...event, ...patch })).toString("base64"),
      });
    }
    return adviceGet(url, init);
  };
  const proof = await verifyTreasuryDecision(swap, publication, mirror());
  assert.equal(proof.epoch, 42);
  assert.deepEqual(proof.payments.map(({ transaction }) => transaction), event.payments);
  await assert.rejects(verifyTreasuryDecision(swap, publication, mirror({ minimumSauceAtomic: "551" })), /guard limits/);
  await assert.rejects(verifyTreasuryDecision(swap, publication, mirror({ payments: [event.payments[0], event.payments[0]] })), /distinct payments/);
  await assert.rejects(verifyTreasuryDecision(swap, publication, mirror({
    opinions: [opinions[0], { ...opinions[1], amountTinybar: "4500001" }],
  })), /verified transfer before the swap/);
  await assert.rejects(verifyTreasuryDecision(swap, publication, mirror({}, async (url) => {
    const body = await (await treasuryMirror(url)).json();
    body.transactions[0].consensus_timestamp = swap.consensusTimestamp;
    return Response.json(body);
  })), /verified transfer before the swap/);
});

test("treasury rejects extra send arguments before making a request", () => {
  const result = spawnSync(process.execPath, ["--experimental-strip-types", "src/treasury.ts",
    "5000000", "--send", `0x${"12".repeat(20)}`, "--dry-run"], {
    encoding: "utf8", timeout: 4000, env: { ...process.env, CLADE_HEDERA_RPC: "http://127.0.0.1:1" },
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Usage: pnpm treasury/);
});

test("the paid decision and swap enter the HCS outbox once with all verified links", async () => {
  const state = openLedger(":memory:", new Set(), new Set());
  const topic = "0.0.10";
  const evidence = { hash: `0x${"12".repeat(32)}`, transaction: "0.0.11-1796479543-123723679",
    consensusTimestamp: "1796479547.337067097", treasury: "0.0.12", inputTinybar: "1000",
    receivedSauceAtomic: "550", chargedFeeTinybar: "2" };
  const owner = `0x${"34".repeat(20)}`;
  try {
    assert.throws(() => state.confirmTreasurySwap(evidence), /submitted treasury plan/);
    const advice = { epoch: 42, decision: { probabilityUp: 0.5214, guard: "passed" } };
    assert.equal(state.beginTreasuryAdvice(42, owner, treasury, saleToken, advisers), true);
    assert.equal(state.beginTreasuryAdvice(43, owner, treasury, saleToken, advisers), false);
    recordOpinions(state, 42);
    assert.equal(state.noteTreasurySwap(evidence.hash, owner, 1000n, 549n, 3n, advice), false);
    await state.reconcileTransactions(payments.map(({ transaction }) => transaction), treasuryMirror);
    assert.equal(state.noteTreasurySwap(evidence.hash, owner, 1000n, 549n, 3n, advice), true);
    assert.equal(state.treasuryPublications.next(topic), undefined);
    assert.equal(state.marketPublications.next(topic), undefined);
    assert.throws(() => state.confirmTreasurySwap({ ...evidence, chargedFeeTinybar: "4" }), /submitted treasury plan/);
    assert.throws(() => state.confirmTreasurySwap({ ...evidence, receivedSauceAtomic: "548" }), /submitted treasury plan/);
    assert.equal(state.confirmTreasurySwap(evidence), true);
    assert.equal(state.confirmTreasurySwap(evidence), false);
    assert.deepEqual(state.treasuryPublications.next(topic)?.entry, evidence);
    assert.deepEqual(state.marketPublications.next(topic)?.entry,
      { event: "DECISION", ...advice.decision, epoch: advice.epoch, swap: evidence.hash, opinions,
        payments: payments.map(({ transaction }) => transaction) });
    const hcsTransaction = "0.0.13-1796479544-123723679";
    assert.equal(state.treasuryPublications.prepare(topic, evidence.transaction, hcsTransaction, Uint8Array.of(1)), true);
    assert.equal(state.treasuryPublications.complete(topic, evidence.transaction, hcsTransaction, "1"), true);
    assert.equal(state.treasuryPublications.next(topic), undefined);
  } finally {
    state.close();
  }
});

test("an unresolved treasury submission blocks a second swap until independently observed failure", async () => {
  const ledger = openLedger(":memory:", new Set(), new Set());
  const owner = `0x${"ab".repeat(20)}`;
  const hash = `0x${"12".repeat(32)}`;
  const nextHash = `0x${"78".repeat(32)}`;
  const topic = "0.0.10";
  const failure = { owner, hash, consensusTimestamp: "1796479547.337067097", result: "CONTRACT_REVERT_EXECUTED" };
  try {
    assert.equal(ledger.recordTreasurySwapFailure(failure), false);
    assert.equal(ledger.beginTreasuryAdvice(42, owner, treasury, saleToken, advisers), true);
    recordOpinions(ledger, 42);
    await ledger.reconcileTransactions(payments.map(({ transaction }) => transaction), treasuryMirror);
    assert.equal(ledger.noteTreasurySwap(hash, owner, 1000n, 500n, 3n,
      { epoch: 42, decision: { guard: "passed" } }), true);
    assert.equal(ledger.hasPendingTreasurySwap(owner), true);
    assert.equal(ledger.noteTreasurySwap(nextHash, `0x${"AB".repeat(20)}`, 1000n, 500n, 3n), false);
    assert.equal(ledger.recordTreasurySwapFailure({ ...failure, owner: `0x${"cd".repeat(20)}` }), false);
    assert.throws(() => ledger.recordTreasurySwapFailure({ ...failure, result: "SUCCESS" }), /failure evidence/);
    assert.equal(ledger.recordTreasurySwapFailure(failure), true);
    assert.equal(ledger.recordTreasurySwapFailure(failure), false);
    assert.equal(ledger.hasPendingTreasurySwap(owner), false);
    assert.deepEqual(ledger.pendingTreasurySwaps(), []);
    assert.equal(ledger.treasuryPublications.next(topic), undefined);
    assert.deepEqual(ledger.marketPublications.next(topic)?.entry, {
      event: "DECISION", guard: "swap failed", opinions, epoch: 42, swap: hash, result: failure.result,
      payments: payments.map(({ transaction }) => transaction),
    });
    assert.equal(ledger.noteTreasurySwap(nextHash, owner, 1000n, 500n, 3n), true);
  } finally {
    ledger.close();
  }
});

test("an interrupted treasury decision survives restart and publishes only after its captured payment verifies", async () => {
  const directory = mkdtempSync(join(tmpdir(), "clade-advice-journal-"));
  const path = join(directory, "ledger.sqlite");
  const owner = `0x${"56".repeat(20)}`;
  const open = () => openLedger(path, new Set(), new Set());
  let ledger = open();
  const topic = "0.0.10";
  const started = new Date("2026-12-05T12:00:00Z");
  const payment = payments[0]!;
  try {
    assert.equal(ledger.beginTreasuryAdvice(42, owner, treasury, saleToken, advisers, started), true);
    ledger.recordTreasuryAdviceIntent(42, { ...payment, validStart: 1796479540, validThrough: 1796479720 });
    assert.throws(() => ledger.recordTreasuryAdvicePayment(42, { ...payment, transaction: payments[1]!.transaction }), /already received/);
    ledger.close();
    ledger = open();
    assert.equal(ledger.beginTreasuryAdvice(42, owner, treasury, saleToken, advisers, started), false);
    assert.equal(ledger.recoverTreasuryAdvice(new Date("2026-12-05T12:04:59Z")), 0);
    assert.equal(ledger.recoverTreasuryAdvice(new Date("2026-12-05T12:05:00Z")), 1);
    assert.equal(ledger.recoverTreasuryAdvice(new Date("2026-12-05T12:06:00Z")), 0);
    assert.equal(ledger.hasTreasuryAdviceWork(), true);
    assert.equal(ledger.beginTreasuryAdvice(43, owner, treasury, saleToken, advisers), false);
    assert.equal(ledger.marketPublications.next(topic), undefined);
    await ledger.reconcileTreasuryAdviceRelays(treasuryMirror);
    assert.equal(ledger.hasTreasuryAdviceWork(), false);
    assert.deepEqual(ledger.marketPublications.next(topic)?.entry, {
      event: "DECISION", epoch: 42, tokenId: saleToken, advisers, opinions: [],
      payments: [payment.transaction], guard: "Decision interrupted before a swap was prepared", swap: null,
    });
    assert.equal(ledger.beginTreasuryAdvice(43, owner, treasury, saleToken, advisers), true);
  } finally {
    ledger.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("restart releases expired unclaimed swaps and preserves swaps that may have reached the relay", async () => {
  const directory = mkdtempSync(join(tmpdir(), "clade-swap-dispatch-"));
  const path = join(directory, "ledger.sqlite");
  const open = () => openLedger(path, new Set(), new Set());
  const epoch = 42;
  const owner = `0x${"ab".repeat(20)}`;
  const relayedOwner = `0x${"bc".repeat(20)}`;
  const legacyOwner = `0x${"cd".repeat(20)}`;
  const unsent = `0x${"11".repeat(32)}`;
  const claimed = `0x${"22".repeat(32)}`;
  const legacy = `0x${"33".repeat(32)}`;
  const when = new Date("2026-12-05T12:05:00Z");
  const deadline = Math.floor(when.getTime() / 1000);
  const before = new Date(when.getTime() - 1000);
  const ledger = open();
  const restarted = open();
  try {
    assert.equal(ledger.beginTreasuryAdvice(epoch, owner, treasury, saleToken, advisers), true);
    recordOpinions(ledger, epoch);
    await ledger.reconcileTransactions(payments.map(({ transaction }) => transaction), treasuryMirror);
    assert.equal(ledger.noteTreasurySwap(unsent, owner, 1000n, 500n, 3n, { epoch, decision: { guard: "passed" } }, deadline), true);
    assert.equal(ledger.noteTreasurySwap(claimed, relayedOwner, 1000n, 500n, 3n, undefined, deadline), true);
    assert.equal(ledger.noteTreasurySwap(legacy, legacyOwner, 1000n, 500n, 3n), true);
    assert.equal(ledger.claimTreasurySwapDispatch(claimed, before), true);
    assert.equal(restarted.claimTreasurySwapDispatch(claimed, before), false);
    assert.equal(restarted.expireUnsentTreasurySwaps(before), 0);
    assert.equal(restarted.claimTreasurySwapDispatch(unsent, when), false);
    assert.equal(restarted.expireUnsentTreasurySwaps(when), 1);
    assert.equal(ledger.claimTreasurySwapDispatch(unsent, before), false);
    assert.equal(ledger.expireUnsentTreasurySwaps(when), 0);
    assert.equal(restarted.hasPendingTreasurySwap(owner), false);
    assert.equal(restarted.hasPendingTreasurySwap(relayedOwner), true);
    assert.equal(restarted.hasPendingTreasurySwap(legacyOwner), true);
    assert.equal(restarted.treasuryPublications.next("0.0.10"), undefined);
    assert.deepEqual(restarted.marketPublications.next("0.0.10")?.entry, {
      event: "DECISION", epoch, swap: null, guard: "Prepared swap expired before relay",
      opinions, payments: payments.map(({ transaction }) => transaction),
    });
  } finally {
    restarted.close();
    ledger.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("two signed advice purchases lead to one guarded, auditable swap", async () => {
  const ledger = openLedger(":memory:", new Set(), new Set());
  const owner = `0x${"56".repeat(20)}`;
  const epoch = 43;
  const selected = advisers.map((account, index) => ({
    account, endpoint: new URL(`https://quant-${index}.example/a/quant/decide`), skill: index ? 0.75 : 0.5,
  }));
  const key = PrivateKey.generateECDSA();
  const settlements = new Map<string, { transaction_id: string; consensus_timestamp: string; result: string; name: string;
    scheduled: boolean; nonce: number; token_transfers: never[]; nft_transfers: never[];
    transfers: { account: string; amount: number; is_approval: boolean }[] }>();
  const get: typeof fetch = async (input) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const now = Math.floor(Date.now() / 1000);
    const baselineAt = now - now % 3600;
    if (url.href === marketSource) return Response.json({ error: [], result: { HBARUSD: [
      [baselineAt - 3600, "", "", "", "0.04452"], [baselineAt, "", "", "", "0.045"],
    ] } });
    if (url.hostname === "testnet.mirrornode.hedera.com") {
      const observed = settlements.get(url.pathname.split("/").at(-1)!);
      return Response.json({ transactions: observed ? [observed] : [] });
    }
    assert.ok(input instanceof Request);
    const adviser = selected.find(({ endpoint }) => endpoint.href === url.href);
    assert.ok(adviser);
    const header = input.headers.get("payment-signature");
    if (!header) return new Response(null, { status: 402, headers: {
      "Payment-Required": encodePaymentRequiredHeader({ x402Version: 2, resource: { url: url.href },
        accepts: [{ scheme: "exact", network: "hedera:testnet", asset: "0.0.0", payTo: adviser.account,
          amount: "4500000", maxTimeoutSeconds: 60, extra: { feePayer: "0.0.3" } }] }),
    } });
    const signed = decodePaymentSignatureHeader(header);
    const transaction = Transaction.fromBytes(Buffer.from(signed.payload.transaction as string, "base64"));
    assert.ok(key.publicKey.verifyTransaction(transaction));
    const id = normalizeTransactionId(transaction.transactionId!.toString());
    settlements.set(id, {
      transaction_id: id, consensus_timestamp: `${now}.337067097`, result: "SUCCESS", name: "CRYPTOTRANSFER",
      nonce: 0, scheduled: false, token_transfers: [], nft_transfers: [],
      transfers: [{ account: treasury, amount: -4500000, is_approval: false },
        { account: adviser.account, amount: 4500000, is_approval: false }],
    });
    return Response.json({
      report: { tokenId: saleToken }, assessment: { signal: "REVIEW", rationale: "Fixture" },
      forecast: { baselineAt, baselineUsd: 0.04452, targetAt: baselineAt + 7200, probabilityUp: 0.61, source: marketSource },
    }, { headers: { "Payment-Response": encodePaymentResponseHeader({
      success: true, transaction: id, payer: treasury, network: "hedera:testnet",
    }) } });
  };
  try {
    const amount = 1_000_000n, reserve = 100_000_000n, balance = 1_000_000_000n, fee = 10_000_000n, cap = 5_000_000n;
    guardAdviceBudget(balance, reserve, amount, fee, cap);
    assert.equal(ledger.beginTreasuryAdvice(epoch, owner, treasury, saleToken, advisers), true);
    const advice = await collectVerifiedAdvice(ledger, { epoch, advisers: selected, treasury,
      key: key.toStringDer(), cap, token: saleToken }, async () => {}, get);
    assert.equal(settlements.size, 2);
    assert.ok(Math.abs(advice.probabilityUp - 0.61) < 1e-8);
    const expectedPayments = advice.opinions.map(({ transaction }) => transaction);
    assert.ok(expectedPayments.every((tx) => ledger.verifiedSettlement(tx)));
    const swap = { hash: `0x${"20".repeat(32)}`, transaction: "0.0.12-1796479543-123723679",
      consensusTimestamp: "1796479547.337067097", treasury, inputTinybar: String(amount), receivedSauceAtomic: "550", chargedFeeTinybar: "2" };
    assert.equal(ledger.noteTreasurySwap(swap.hash, owner, amount, 549n, fee,
      { epoch, decision: { probabilityUp: advice.probabilityUp, guard: "passed" } }), true);
    assert.equal(ledger.marketPublications.next("0.0.10"), undefined);
    assert.equal(ledger.confirmTreasurySwap(swap), true);
    const audit = ledger.marketPublications.next("0.0.10");
    assert.deepEqual(audit?.entry.payments, expectedPayments);
    assert.equal(audit?.entry.swap, swap.hash);
    const topic = "0.0.10";
    assert.deepEqual(ledger.publishedTreasuryDecisions(topic), []);
    const publicationTx = "0.0.21-1796479650-320372104";
    assert.equal(ledger.marketPublications.prepare(topic, `decision:${epoch}`, publicationTx, Uint8Array.of(1)), true);
    assert.deepEqual(ledger.publishedTreasuryDecisions(topic), []);
    assert.equal(ledger.marketPublications.complete(topic, `decision:${epoch}`, publicationTx, "3"), true);
    const [published] = ledger.publishedTreasuryDecisions(topic);
    assert.deepEqual(published?.swap, swap);
    assert.equal(published?.action, "swap");
    assert.equal(published?.epoch, epoch);
    assert.deepEqual(published?.payments.map(({ transaction }) => transaction).sort(), [...expectedPayments].sort());
    assert.deepEqual(published?.publication, { topic, sequence: "3" });
    assert.deepEqual(ledger.publishedTreasuryDecisions("0.0.99"), []);
    assert.equal(ledger.beginTreasuryAdvice(epoch, owner, treasury, saleToken, advisers), false);
  } finally { ledger.close(); }
});
