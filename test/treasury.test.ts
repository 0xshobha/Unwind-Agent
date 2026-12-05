import assert from "node:assert/strict";
import { test } from "node:test";
import { guardTreasurySwap, treasuryGasBudget } from "../src/treasury-policy.ts";

const base = { amount: 8n, balance: 200n, reserve: 100n, fees: 2n, quote: 1000n, minimumFloor: 900n, slippageBps: 100n };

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
