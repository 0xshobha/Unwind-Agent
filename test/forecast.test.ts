import assert from "node:assert/strict";
import { test } from "node:test";
import { fitness, gradeForecast, hbarCloses, makeForecast, skillFromBrier } from "../src/forecast.ts";
import { openLedger } from "../src/ledger.ts";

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
    assert.equal(ledger.recordForecast("0.0.10", forecast), true);
    assert.equal(ledger.recordForecast("0.0.10", forecast), false);
    assert.deepEqual(ledger.ungradedForecasts(14399), []);
    assert.equal(ledger.ungradedForecasts(14400).length, 1);
    const brier = gradeForecast(forecast, 1.02);
    assert.ok(Math.abs(brier - 0.2025) < 1e-8);
    assert.equal(ledger.gradeForecast("0.0.10", 14400, 1.02, brier), true);
    assert.equal(ledger.gradeForecast("0.0.10", 14400, 1, 1), false);
    assert.deepEqual(ledger.forecastRecord("0.0.10", 14399), { count: 0, brier: null });
    const scored = ledger.forecastRecord("0.0.10", 14400);
    assert.equal(scored.count, 1);
    assert.ok(Math.abs(skillFromBrier(scored.brier)! - 0.19) < 1e-8);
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
