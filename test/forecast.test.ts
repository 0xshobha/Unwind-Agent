import assert from "node:assert/strict";
import { test } from "node:test";
import { fitness, gradeForecast, hbarCloses, makeForecast, marketSource, skillFromBrier } from "../src/forecast.ts";
import { openLedger } from "../src/ledger.ts";
import { selectEpoch } from "../src/selector.ts";

test("forecasts use completed candles and grade against a fixed later close", async () => {
  const closes = await hbarCloses(7215, async () => Response.json({
    error: [], result: { HBARUSD: [[0, "", "", "", "1"], [3600, "", "", "", "1.01"], [7200, "", "", "", "99"]] },
  }));
  assert.equal(closes.has(10800), false);
  const forecast = makeForecast(closes, 7215);
  assert.deepEqual(forecast, {
    direction: "UP", baselineAt: 7200, baselineUsd: 1.01, targetAt: 14400, probabilityUp: 0.55,
  });
  assert.ok(forecast);
  const ledger = openLedger(":memory:", new Set(), new Set());
  try {
    const tx = "0.0.3-7205-908000387";
    const late = "0.0.3-14400-908000387";
    const sale = { transaction: tx, from: "0.0.11", to: "0.0.10", kind: "revenue" as const, amountTinybar: "5" };
    assert.equal(ledger.recordForecast("0.0.10", forecast, tx), false);
    ledger.record(sale);
    ledger.record({ ...sale, transaction: late });
    assert.equal(ledger.recordForecast("0.0.10", forecast, tx), true);
    assert.equal(ledger.recordForecast("0.0.10", forecast, tx), false);
    assert.equal(ledger.recordForecast("0.0.10", forecast, late), true);
    assert.deepEqual(ledger.ungradedForecasts(14399), []);
    assert.deepEqual(ledger.ungradedForecasts(14400), []);
    const mirror = (transaction: string, consensus: string) => ({
      transaction_id: transaction, consensus_timestamp: consensus, result: "SUCCESS", name: "CRYPTOTRANSFER",
      nonce: 0, scheduled: false, token_transfers: [], nft_transfers: [],
      transfers: [{ account: sale.from, amount: -5, is_approval: false }, { account: sale.to, amount: 5, is_approval: false }],
    });
    await ledger.reconcile(async (url) => String(url).endsWith(late)
      ? Response.json({ transactions: [mirror(late, "14400.000000000")] }) : new Response(null, { status: 404 }));
    assert.deepEqual(ledger.ungradedForecasts(14400), []);
    await ledger.reconcile(async () => Response.json({ transactions: [mirror(tx, "7215.000000000")] }));
    assert.equal(ledger.ungradedForecasts(14400).length, 1);
    const brier = gradeForecast(forecast, 1.02);
    assert.ok(Math.abs(brier - 0.2025) < 1e-8);
    assert.equal(ledger.gradeForecast("0.0.10", 14400, 1.02, brier), true);
    assert.equal(ledger.gradeForecast("0.0.10", 14400, 1, 1), false);
    assert.deepEqual(ledger.forecastRecord("0.0.10", 14399), { count: 0, brier: null });
    const scored = ledger.forecastRecord("0.0.10", 14400);
    assert.equal(scored.count, 1);
    assert.ok(Math.abs(skillFromBrier(scored.brier)! - 0.19) < 1e-8);
    assert.equal(ledger.forecastEvidence("0.0.10", 14399), undefined);
    const evidence = ledger.forecastEvidence("0.0.10", 14400);
    assert.deepEqual(evidence, { ...forecast, observedUsd: 1.02, brier, settlement: tx,
      settlementTimestamp: "7215.000000000", source: marketSource });
    const decision = selectEpoch(1, [{ label: "quant", account: sale.to, price: 10n, minimumPrice: 5n, maximumPrice: 20n,
      balance: 100n, revenue: 50n, costs: 1n, externalOrders: 1, status: "active", forecastEvidence: evidence }]);
    ledger.recordEpoch(decision);
    assert.deepEqual(ledger.epoch(1)?.accounts[0]?.forecastEvidence, evidence);
  } finally {
    ledger.close();
  }
});

test("fitness uses clipped Brier skill and retains signed net revenue", () => {
  assert.equal(skillFromBrier(null), null);
  assert.equal(skillFromBrier(0.3), 0);
  assert.equal(skillFromBrier(0), 1);
  assert.equal(fitness(100n, 1), 100_000_000n);
  assert.equal(fitness(100n, 0.5), 75_000_000n);
  assert.equal(fitness(-100n, null), -50_000_000n);
});
