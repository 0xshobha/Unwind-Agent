import { birthFeeCap } from "../src/birth-policy.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { inferencePriceFloor, selectEpoch, type AgentEconomics } from "../src/selector.ts";

const agents: AgentEconomics[] = [1, 2, 3].map((index) => ({
  label: `quant-${index}`, account: `0.0.${index}`, status: "active",
  price: 10n, minimumPrice: 5n, maximumPrice: 11n, balance: 30n, revenue: 0n, costs: 0n, externalOrders: 0,
}));

test("selector waits for consecutive epochs and preserves a two-agent floor", () => {
  const first = selectEpoch(10, agents);
  assert.equal(first.accounts.filter(({ action }) => action === "pause").length, 0);
  assert.equal(first.accounts[0]?.nextPriceTinybar, "9");
  const skipped = selectEpoch(12, agents, first);
  assert.equal(skipped.accounts.filter(({ action }) => action === "pause").length, 0);
  const second = selectEpoch(11, agents, first);
  assert.deepEqual(second.accounts.filter(({ action }) => action === "pause").map(({ account }) => account), ["0.0.3"]);
});

test("a proposed child requires profit funding and remaining runway", () => {
  const winner = { ...agents[0]!, revenue: birthFeeCap + 12n, costs: 2n, balance: birthFeeCap + 14n, externalOrders: 3 };
  const result = selectEpoch(10, [winner, ...agents.slice(1)], undefined, 10n);
  assert.equal(result.childCandidate?.parent, winner.account);
  assert.equal(result.accounts[0]?.nextPriceTinybar, "11");
  const insufficient = selectEpoch(10, [{ ...winner, balance: birthFeeCap + 13n }, ...agents.slice(1)], undefined, 10n);
  assert.equal(insufficient.childCandidate, null);
});

test("rising inference costs correct stale prices and bound an inherited quote", () => {
  const floor = inferencePriceFloor(7n);
  assert.equal(floor, 11n);
  const winner = { ...agents[0]!, minimumPrice: floor, price: 9n, externalOrders: 2,
    revenue: birthFeeCap + 20n, balance: birthFeeCap + 20n };
  const result = selectEpoch(10, [winner, ...agents.slice(1)], undefined, 10n);
  assert.equal(result.accounts[0]?.nextPriceTinybar, "11");
  assert.equal(result.childCandidate?.priceTinybar, "11");
});

test("Forge reprices independently and never counts toward the two active Quant floor", () => {
  const forge = { ...agents[2]!, label: "forge", role: "forge" as const, revenue: birthFeeCap + 20n, balance: birthFeeCap + 20n };
  const roster = [...agents.slice(0, 2), forge];
  const first = selectEpoch(10, roster, undefined, 10n);
  const second = selectEpoch(11, roster, first, 10n);
  assert.equal(first.childCandidate, null);
  assert.equal(second.accounts.filter(({ action, role }) => action === "keep" && role === "quant").length, 2);
  assert.equal(second.accounts.find(({ role }) => role === "forge")?.action, "keep");
});
