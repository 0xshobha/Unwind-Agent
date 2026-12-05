import assert from "node:assert/strict";
import { test } from "node:test";
import { runEpochCycle } from "../src/epoch-worker.ts";
import { openLedger } from "../src/ledger.ts";
import { epochSeconds } from "../src/selector.ts";

test("the worker waits for the close, publishes the saved epoch, and does not repeat a treasury attempt", async () => {
  const state = openLedger(":memory:", new Set(), new Set());
  const close = new Date("2026-12-05T15:00:00Z");
  const epoch = Math.floor(close.getTime() / 1000 / epochSeconds) - 1;
  const topic = "0.0.20";
  const transaction = "0.0.21-1796462050-320372104";
  const environment = { CLADE_GENEALOGY_TOPIC: topic, CLADE_TREASURY_AUTO_AMOUNT_TINYBAR: "1000000",
    CLADE_TREASURY_ADDRESS: "0x1111111111111111111111111111111111111111" };
  const called: string[] = [];
  async function command(script: string, args: string[]) {
    called.push(script);
    if (script === "./run-selector.js") state.recordEpoch({ epoch, accounts: [], childCandidate: null });
    if (script === "./hcs.js") {
      assert.equal(state.epochPublications.prepare(topic, epoch, transaction, Uint8Array.of(1)), true);
      assert.equal(state.epochPublications.complete(topic, epoch, transaction, "1"), true);
    }
    if (script === "./treasury.js") {
      assert.deepEqual(args, ["1000000", "--send", environment.CLADE_TREASURY_ADDRESS]);
      throw new Error("Uncertain submit response");
    }
  }

  try {
    await runEpochCycle(state, "fleet.json", environment, command, close);
    assert.deepEqual(called, []);
    const ready = new Date(close.getTime() + 60_000);
    await assert.rejects(runEpochCycle(state, "fleet.json", environment, command, ready), /Uncertain submit response/);
    assert.deepEqual(called, ["./run-selector.js", "./hcs.js", "./treasury.js"]);
    await runEpochCycle(state, "fleet.json", environment, command, ready);
    assert.equal(called.length, 3);
  } finally {
    state.close();
  }
});

test("the worker retries an older epoch publication while the newly closed epoch is blocked", async () => {
  const state = openLedger(":memory:", new Set(), new Set());
  const close = new Date("2026-12-05T15:00:00Z");
  const epoch = Math.floor(close.getTime() / 1000 / epochSeconds) - 1;
  const environment = { CLADE_GENEALOGY_TOPIC: "0.0.20" };
  const commands: string[] = [];
  async function command(script: string) {
    commands.push(script);
    if (script === "./run-selector.js") throw new Error("Mirror Node is still indexing");
  }
  try {
    state.recordEpoch({ epoch: epoch - 1, accounts: [], childCandidate: null });
    await runEpochCycle(state, "fleet.json", environment, command, close);
    assert.deepEqual(commands, ["./hcs.js"]);
    const ready = new Date(close.getTime() + 60_000);
    await assert.rejects(runEpochCycle(state, "fleet.json", environment, command, ready), /still indexing/);
    assert.deepEqual(commands, ["./hcs.js", "./run-selector.js", "./hcs.js"]);
  } finally {
    state.close();
  }
});
