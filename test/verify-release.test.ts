import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { encodePaymentRequiredHeader } from "@x402/core/http";
import type { EpochDecision, FleetBirth, FleetRetirement, LedgerEntry } from "../src/contracts.ts";
import { gradeForecast, marketSource, skillFromBrier } from "../src/forecast.ts";
import { ledgerCsv } from "../src/ledger-csv.ts";
import { verifyOutsidePurchase, verifyRelease } from "../src/verify-release.ts";

test("release verification rejects preview, standby and paused hosts before requesting a paid quote", async () => {
  const origin = "https://clade.example";
  const paid = { network: "hedera:testnet", payments: "x402", forge: true, paidDecisions: true };
  const calls: string[] = [];
  async function healthCheck(health: object, expected: RegExp) {
    calls.length = 0;
    const get: typeof fetch = async (url) => {
      calls.push(new URL(String(url)).pathname);
      if (String(url) === `${origin}/health`) return Response.json(health);
      assert.equal(String(url), `${origin}/api/control`);
      return Response.json({ ready: true, paused: true });
    };
    await assert.rejects(verifyRelease(origin, "0.0.11", "0.0.12", "0.0.1234", get), expected);
  }
  await healthCheck({ ...paid, payments: "disabled" }, /preview with payments disabled/);
  assert.deepEqual(calls, ["/health"]);
  await healthCheck({ ...paid, standby: true }, /standby with the epoch worker disabled/);
  assert.deepEqual(calls, ["/health"]);
  await healthCheck(paid, /control feed is unavailable or paused/);
  assert.deepEqual(calls, ["/health", "/api/control"]);
});

test("release verification checks the hosted quote, persisted epoch commitment and recent settlement evidence", async () => {
  const origin = "https://clade.example";
  const quant = "0.0.11", forge = "0.0.12", token = "0.0.1234";
  const ledgerEntry: LedgerEntry = {
    transaction: "0.0.3-1796458561-908000387", from: "0.0.13", to: forge,
    amountTinybar: "900000", kind: "revenue", classification: "independent",
    consensusTimestamp: "1796458572.065428595",
  };
  const walletSale: LedgerEntry = {
    transaction: "0.0.3-1796458600-908000387", from: "0.0.14", to: quant,
    amountTinybar: "4500000", kind: "revenue", classification: "team",
    consensusTimestamp: "1796458610.065428595",
  };
  const baselineAt = Math.floor(Number(ledgerEntry.consensusTimestamp?.split(".")[0]) / 3600) * 3600;
  const forecast = { direction: "UP" as const, probabilityUp: 0.55, baselineAt, baselineUsd: 1.01, targetAt: baselineAt + 7200 };
  const brier = gradeForecast(forecast, 1.02);
  const evidence = { ...forecast, brier, observedUsd: 1.02, source: marketSource, settlement: ledgerEntry.transaction,
    settlementTimestamp: ledgerEntry.consensusTimestamp };
  const decision = { epoch: 10, accounts: [{ account: forge, label: "forge", skill: skillFromBrier(brier),
    gradedForecasts: 1, forecastEvidence: evidence }], childCandidate: null };
  const epochJson = JSON.stringify(decision);
  const digest = createHash("sha256").update(epochJson).digest("hex");
  const birth: FleetBirth = {
    epoch: 9, label: "quant-new", parent: quant, wallet: `0x${"a".repeat(40)}`,
    seedTinybar: "100", priceTinybar: "4500000", transaction: `${quant}-1796458700-000000001`,
    account: "0.0.25", consensusTimestamp: "1796458710.000000001",
  };
  const retirement: FleetRetirement = {
    epoch: 9, account: "0.0.26", label: "quant-old", treasury: "0.0.30",
    transaction: "0.0.26-1796458720-000000001", consensusTimestamp: "1796458730.000000001",
    sweptTinybar: "95",
  };
  const history: EpochDecision = {
    epoch: 9,
    accounts: [quant, "0.0.24", retirement.account].map((account, index) => ({
      account, label: ["quant", "quant-other", retirement.label][index]!, role: "quant", census: "active",
      action: index === 2 ? "pause" : "keep", reason: "Fixture", nextPriceTinybar: birth.priceTinybar,
      revenueTinybar: "400000000", costTinybar: "10", balanceTinybar: "600000000", externalOrders: 3,
    })),
    childCandidate: { parent: quant, seedTinybar: birth.seedTinybar, priceTinybar: birth.priceTinybar },
  };
  const historyJson = JSON.stringify(history);
  const topic = "0.0.90";
  const publication = (sequence: number) => ({ topic, sequence: String(sequence) });
  let wrongOrigin = false;
  let forgeTransportFailure = false;
  let failedForgeAttempts = 0;
  let wrongAmount = false;
  let wrongDigest = false;
  let wrongCandle = false;
  let walletConfigured = false;
  let walletCheckoutReady = false;
  let forgeClassification: LedgerEntry["classification"] = "independent";
  let showLifecycle = false;
  let wrongBirthWallet = false;
  let wrongSweep = false;
  let wrongDeathMessage = false;
  let wrongHistoricalDigest = false;
  const entries = () => [{ ...ledgerEntry, classification: forgeClassification }, walletSale];
  const get: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    assert.equal(init?.redirect, "error");
    if (url.hostname === "testnet.mirrornode.hedera.com") {
      if (url.pathname.endsWith(`/tokens/${token}`)) return Response.json({
        token_id: token, name: "Fixture", symbol: "FIX", type: "FUNGIBLE_COMMON", deleted: false,
        freeze_default: false, pause_status: "NOT_APPLICABLE", admin_key: null, pause_key: null, freeze_key: null,
        kyc_key: null, wipe_key: null, supply_key: null, fee_schedule_key: null,
      });
      if (url.pathname.endsWith("/topics/0.0.90/messages/4")) return Response.json({
        topic_id: "0.0.90", sequence_number: 4, message: Buffer.from(JSON.stringify({
          v: 1, event: "EPOCH", epoch: 10, decisionSha256: wrongDigest ? "bad" : digest,
        })).toString("base64"),
      });
      const sequence = Number(url.pathname.match(/\/topics\/0\.0\.90\/messages\/(\d+)$/)?.[1]);
      if (sequence === 1 || sequence === 2 || sequence === 3) {
        const messages = {
          1: { v: 1, event: "EPOCH", epoch: history.epoch,
            decisionSha256: wrongHistoricalDigest ? "bad" : createHash("sha256").update(historyJson).digest("hex") },
          2: { v: 1, event: "BIRTH", ...birth },
          3: { v: 1, event: "DEATH", ...retirement, sweptTinybar: wrongDeathMessage ? "90" : retirement.sweptTinybar },
        };
        return Response.json({
          topic_id: topic, sequence_number: sequence, message: Buffer.from(JSON.stringify(messages[sequence])).toString("base64"),
        });
      }
      if (url.pathname.endsWith(`/accounts/${birth.account}`)) return Response.json({
        account: birth.account, created_timestamp: birth.consensusTimestamp, evm_address: wrongBirthWallet ? "0xdead" : birth.wallet,
      });
      if (url.pathname.endsWith(`/accounts/${retirement.account}`)) return Response.json({ account: retirement.account, deleted: true });
      if (url.pathname.endsWith(`/transactions/${birth.transaction}`)) return Response.json({ transactions: [{
        transaction_id: birth.transaction, entity_id: birth.account, name: "CRYPTOCREATEACCOUNT", result: "SUCCESS",
        nonce: 0, scheduled: false, consensus_timestamp: birth.consensusTimestamp, charged_tx_fee: 10,
        transfers: [{ account: birth.parent, amount: -110, is_approval: false }, { account: birth.account, amount: 100, is_approval: false }],
      }] });
      if (url.pathname.endsWith(`/transactions/${retirement.transaction}`)) return Response.json({ transactions: [{
        transaction_id: retirement.transaction, entity_id: retirement.account, name: "CRYPTODELETE", result: "SUCCESS",
        nonce: 0, scheduled: false, consensus_timestamp: retirement.consensusTimestamp, charged_tx_fee: 5,
        memo_base64: Buffer.from("Clade retire quant-old epoch 9").toString("base64"),
        transfers: [{ account: retirement.account, amount: -100, is_approval: false },
          { account: retirement.treasury, amount: wrongSweep ? 94 : 95, is_approval: false }],
      }] });
      const payment = entries().find((row) => url.pathname.endsWith(`/transactions/${row.transaction}`));
      assert.ok(payment);
      const amount = Number(payment.amountTinybar);
      return Response.json({ transactions: [{
        transaction_id: payment.transaction, consensus_timestamp: payment.consensusTimestamp,
        name: "CRYPTOTRANSFER", result: "SUCCESS", nonce: 0, scheduled: false, token_transfers: [], nft_transfers: [],
        transfers: [{ account: payment.from, amount: -amount, is_approval: false },
          { account: payment.to, amount: wrongAmount ? amount + 1 : amount, is_approval: false }],
      }] });
    }
    if (url.href === marketSource) return Response.json({ error: [], result: { HBARUSD: [
      [baselineAt - 3600, "", "", "", "1.01"], [forecast.targetAt - 3600, "", "", "", wrongCandle ? "1.03" : "1.02"],
      [forecast.targetAt, "", "", "", "1.1"],
    ] } });
    assert.equal(url.origin, origin);
    switch (url.pathname) {
      case "/health": return Response.json({ network: "hedera:testnet", payments: "x402", forge: true, paidDecisions: true });
      case "/dashboard/": return new Response("<main>Clade</main>", { headers: { "Content-Security-Policy": "script-src 'self'" } });
      case "/api/control": return Response.json({ ready: true, paused: false, sequence: 3 });
      case "/api/wallet": return walletConfigured ? Response.json({ projectId: "a".repeat(32), recipient: quant }) :
        new Response(null, { status: 404 });
      case "/api/fleet": return Response.json({ decision, epochPublication: publication(4), ...(showLifecycle && {
        epochs: [{ decision: history, publication: publication(1) }],
        births: [{ ...birth, publication: publication(2) }],
        retirements: [{ ...retirement, publication: publication(3) }],
      }) });
      case "/api/fleet/epochs/10": return new Response(epochJson);
      case "/api/fleet/epochs/9": return new Response(historyJson);
      case "/api/ledger": return Response.json({ externalPayerCount: forgeClassification === "independent" ? 1 : 0, entries: entries() });
      case "/api/ledger.csv": return new Response(ledgerCsv(entries()));
      case `/api/ledger/settlements/${walletSale.transaction}`: return Response.json({
        transaction: walletSale.transaction, consensusTimestamp: walletSale.consensusTimestamp, walletCheckout: walletCheckoutReady,
      });
      default: {
        assert.ok([ `/a/quant/tokens/${token}`, "/a/forge/assess"].includes(url.pathname));
        const isForge = url.pathname === "/a/forge/assess";
        if (isForge) {
          assert.equal(init?.method, "POST");
          if (forgeTransportFailure) {
            failedForgeAttempts++;
            throw new TypeError("fixture connection reset");
          }
        }
        return new Response(null, { status: 402, headers: {
          "Payment-Required": encodePaymentRequiredHeader({
            x402Version: 2, resource: { url: isForge && wrongOrigin ? "http://127.0.0.1:4038/a/forge/assess" : url.href },
            accepts: [{ scheme: "exact", network: "hedera:testnet", asset: "0.0.0", payTo: isForge ? forge : quant,
              amount: isForge ? "900000" : "4500000", maxTimeoutSeconds: 60, extra: { feePayer: "0.0.3" } }],
          }),
        } });
      }
    }
  };
  const check = () => verifyRelease(origin, quant, forge, token, get);
  const proof = await check();
  assert.equal(proof.verifiedLedgerRows, 2);
  assert.equal(proof.recentIndependentForgePayments, 1);
  assert.equal(proof.epoch.sha256, digest);
  assert.equal(proof.forecastChecks[0]?.brier, brier);
  assert.equal(proof.walletCheckoutConfigured, false);
  assert.deepEqual(proof.birthEvidence, []);
  assert.deepEqual(proof.retirementEvidence, []);
  forgeTransportFailure = true;
  await assert.rejects(check(), /POST https:\/\/clade\.example\/a\/forge\/assess/);
  assert.equal(failedForgeAttempts, 1);
  forgeTransportFailure = false;
  wrongOrigin = true;
  await assert.rejects(check(), /exact resource/);
  wrongOrigin = false;
  wrongDigest = true;
  await assert.rejects(check(), /HCS commitment/);
  wrongDigest = false;
  wrongAmount = true;
  await assert.rejects(check(), /does not match Mirror Node/);
  wrongAmount = false;
  wrongCandle = true;
  await assert.rejects(check(), /does not match its reference prices or skill/);
  wrongCandle = false;

  const commerce = { wallet: walletSale.transaction, forge: ledgerEntry.transaction };
  const checkout = () => verifyRelease(origin, quant, forge, token, get, commerce);
  await assert.rejects(verifyRelease("http://127.0.0.1:4037", quant, forge, token, get, commerce), /non-loopback HTTPS/);
  await assert.rejects(checkout(), /configured WalletConnect/);
  walletConfigured = true;
  await assert.rejects(checkout(), /lacks a matching verified wallet checkout/);
  walletCheckoutReady = true;
  forgeClassification = "team";
  assert.deepEqual((await verifyRelease(origin, quant, forge, token, get, { wallet: walletSale.transaction })).checkoutEvidence, {
    wallet: { transaction: walletSale.transaction, consensusTimestamp: walletSale.consensusTimestamp },
  });
  await assert.rejects(checkout(), /missing from verified independent revenue/);
  forgeClassification = "independent";
  assert.deepEqual((await checkout()).checkoutEvidence, {
    wallet: { transaction: walletSale.transaction, consensusTimestamp: walletSale.consensusTimestamp },
    forge: { transaction: ledgerEntry.transaction, consensusTimestamp: ledgerEntry.consensusTimestamp },
  });
  showLifecycle = true;
  const genealogy = await check();
  assert.deepEqual(genealogy.birthEvidence, [{ account: birth.account, transaction: birth.transaction, publication: publication(2) }]);
  assert.deepEqual(genealogy.retirementEvidence, [{ account: retirement.account, transaction: retirement.transaction, publication: publication(3) }]);
  wrongBirthWallet = true;
  await assert.rejects(check(), /Parent-funded creation .* does not match/);
  wrongBirthWallet = false;
  wrongSweep = true;
  await assert.rejects(check(), /Retirement .* does not match/);
  wrongSweep = false;
  wrongDeathMessage = true;
  await assert.rejects(check(), /DEATH evidence does not match its HCS message/);
  wrongDeathMessage = false;
  wrongHistoricalDigest = true;
  await assert.rejects(check(), /saved epoch JSON does not match its HCS commitment/);
});

test("a first outside sale requires a unique independent receipt and a matching Mirror Node transfer", async () => {
  const origin = "https://clade.example";
  const receipt: LedgerEntry = {
    transaction: "0.0.3-1796458561-908000387", from: "0.0.13", to: "0.0.11", amountTinybar: "5000000",
    kind: "revenue", classification: "independent", consensusTimestamp: "1796458572.065428595",
  };
  let entries = [receipt];
  let ledgerReads = 0;
  let mirrorReads = 0;
  let failure: "status" | "transport" | undefined = "status";
  let credit = 5000000;
  const get: typeof fetch = async (input, init) => {
    assert.equal(init?.redirect, "error");
    if (String(input) === origin + "/api/ledger") {
      ledgerReads++;
      if (failure === "transport") throw new TypeError("fixture connection reset");
      if (failure === "status" && ledgerReads === 1) return new Response(null, { status: 503 });
      return Response.json({ entries });
    }
    assert.equal(String(input), `https://testnet.mirrornode.hedera.com/api/v1/transactions/${receipt.transaction}`);
    mirrorReads++;
    return Response.json({ transactions: [{
      transaction_id: receipt.transaction, result: "SUCCESS", name: "CRYPTOTRANSFER", scheduled: false,
      nonce: 0, consensus_timestamp: receipt.consensusTimestamp, token_transfers: [], nft_transfers: [],
      transfers: [
        { account: receipt.from, amount: -5000000, is_approval: false },
        { account: receipt.to, amount: credit, is_approval: false },
      ],
    }] });
  };
  assert.deepEqual(await verifyOutsidePurchase(origin, receipt.to, "0.0.3@1796458561.908000387", get), {
    origin, transaction: receipt.transaction, buyer: receipt.from, seller: receipt.to,
    amountTinybar: receipt.amountTinybar, consensusTimestamp: receipt.consensusTimestamp, classification: "independent",
  });
  assert.equal(ledgerReads, 2);
  failure = "transport";
  await assert.rejects(verifyOutsidePurchase(origin, receipt.to, receipt.transaction, get), /GET https:\/\/clade\.example\/api\/ledger after retry/);
  assert.equal(ledgerReads, 4);
  failure = undefined;
  entries = [{ ...receipt, classification: "team" }];
  await assert.rejects(verifyOutsidePurchase(origin, receipt.to, receipt.transaction, get), /independent revenue/);
  entries = [receipt, receipt];
  await assert.rejects(verifyOutsidePurchase(origin, receipt.to, receipt.transaction, get), /independent revenue/);
  assert.equal(mirrorReads, 1);
  entries = [receipt];
  credit = 4999999;
  await assert.rejects(verifyOutsidePurchase(origin, receipt.to, receipt.transaction, get), /does not match Hedera/);
});
