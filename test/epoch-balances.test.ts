import assert from "node:assert/strict";
import { test } from "node:test";
import { closedEpochBalance } from "../src/epoch-balances.ts";

const account = "0.0.10";
const created = "1000.000000000";
const snapshot = { account, deleted: false, created_timestamp: created,
  balance: { balance: 140, timestamp: "1010.000000000" } };

test("an account must be active and predate the close to enter the epoch census", async () => {
  let count = 0;
  assert.equal(await closedEpochBalance(account, 1020, async () => {
    count++;
    return Response.json({ ...snapshot, created_timestamp: "1020.000000000" });
  }), undefined);
  assert.equal(count, 1);
  await assert.rejects(closedEpochBalance(account, 1020, async () => Response.json({ ...snapshot, deleted: true })), /active epoch account/);
});

test("epoch balance starts with a historical snapshot and applies only native transfers before the cutoff", async () => {
  const proof = await closedEpochBalance(account, 1020, async (input) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith(account)) {
      if (!url.search) {
        return Response.json({ ...snapshot, balance: { balance: 5000, timestamp: "1021.000000000" } });
      }
      assert.equal(url.searchParams.get("timestamp"), "lt:1020.000000000");
      return Response.json(snapshot);
    }
    assert.equal(url.searchParams.get("account.id"), account);
    assert.deepEqual(url.searchParams.getAll("timestamp"), ["gt:1010.000000000", "lt:1020.000000000"]);
    return Response.json({ transactions: [
      { consensus_timestamp: "1014.000000000", transfers: [{ account, amount: -10 }, { account: "0.0.11", amount: 10 }] },
      { consensus_timestamp: "1018.000000000", transfers: [{ account, amount: 32 }] },
    ], links: { next: null } });
  });
  assert.deepEqual(proof, { balance: 162n, balanceSnapshotTimestamp: "1010.000000000" });
});

test("historical balances fail closed at the epoch boundary or on an invalid transfer cursor", async () => {
  await assert.rejects(closedEpochBalance(account, 1020, async () => Response.json({
    ...snapshot, balance: { balance: 5000, timestamp: "1020.000000000" },
  })), /historical/);
  await assert.rejects(closedEpochBalance(account, 1020, async (input) =>
    String(input).includes("/accounts/") ? Response.json(snapshot) : Response.json({
      transactions: [{ consensus_timestamp: "1020.000000000", transfers: [{ account, amount: 10 }] }],
      links: { next: null },
    })), /transfer record/);
  await assert.rejects(closedEpochBalance(account, 1020, async (input) =>
    String(input).includes("/accounts/") ? Response.json(snapshot) : Response.json({
      transactions: [], links: { next: "https://wrong.example/api/v1/transactions" },
    })), /transfer cursor/);
});
