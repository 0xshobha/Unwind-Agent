import assert from "node:assert/strict";
import { test } from "node:test";
import { publishLifecycle, runEpochCycle } from "../src/epoch-worker.ts";
import { openLedger } from "../src/ledger.ts";
import { epochSeconds } from "../src/selector.ts";

test("the worker waits for the close, publishes the saved epoch, and does not repeat a treasury attempt", async () => {
  const state = openLedger(":memory:", new Set(), new Set());
  const close = new Date("2026-12-05T15:00:00Z");
  const epoch = Math.floor(close.getTime() / 1000 / epochSeconds) - 1;
  const topic = "0.0.20";
  const transaction = "0.0.21-1796462050-320372104";
  const environment = { CLADE_GENEALOGY_TOPIC: topic, CLADE_TREASURY_AUTO_AMOUNT_TINYBAR: "1000000",
    CLADE_TREASURY_ADDRESS: "0x1111111111111111111111111111111111111111", CLADE_TREASURY_DRY_RUN: "false" };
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

test("an automated treasury simulation leaves the same epoch's live attempt available", async () => {
  const state = openLedger(":memory:", new Set(), new Set());
  const now = new Date("2026-12-05T15:01:00Z");
  state.recordEpoch({ epoch: Math.floor(now.getTime() / 1000 / epochSeconds) - 1, accounts: [], childCandidate: null });
  const env = {
    CLADE_TREASURY_AUTO_AMOUNT_TINYBAR: "1000000",
    CLADE_TREASURY_ADDRESS: "0x1111111111111111111111111111111111111111",
  };
  const calls: string[][] = [];
  const command = async (script: string, args: string[]) => {
    assert.equal(script, "./treasury.js");
    calls.push(args);
  };
  try {
    await runEpochCycle(state, "fleet.json", env, command, now, () => false);
    await runEpochCycle(state, "fleet.json", env, command, now);
    assert.deepEqual(calls, [["1000000", "--simulate", env.CLADE_TREASURY_ADDRESS]]);
    await runEpochCycle(state, "fleet.json", { ...env, CLADE_TREASURY_DRY_RUN: "false" }, command, now, () => false);
    assert.equal(calls.length, 1);
    await runEpochCycle(state, "fleet.json", { ...env, CLADE_TREASURY_DRY_RUN: "false" }, command, now);
    assert.deepEqual(calls.at(-1), ["1000000", "--send", env.CLADE_TREASURY_ADDRESS]);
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

test("the worker publishes verified lifecycle records and continues to retirements if birth publication stalls", async () => {
  const state = openLedger(":memory:", new Set(), new Set());
  const topic = "0.0.20";
  const called: string[] = [];
  const birthTx = "0.0.21-1796462050-320372104";
  const retirementTx = "0.0.24-1796462050-320372104";
  const timestamp = "1796462052.320372104";
  const hcsTx = "0.0.21-1796462060-320372104";
  async function publish(kind: "birth" | "bootstrap" | "retirement") {
    called.push(kind);
    if (kind === "birth") throw new Error("Waiting for Mirror Node");
    assert.equal(state.retirementPublications.prepare(topic, retirementTx, hcsTx, Uint8Array.of(1)), true);
    assert.equal(state.retirementPublications.complete(topic, retirementTx, hcsTx, "7"), true);
  }
  try {
    state.recordEpoch({ epoch: 5, accounts: [], childCandidate: null });
    state.prepareBirth({
      epoch: 5, transaction: birthTx, label: "quant-new", parent: "0.0.21",
      wallet: "0x1111111111111111111111111111111111111111", priceTinybar: "4500000", seedTinybar: "400000000",
    }, Uint8Array.of(2));
    await publishLifecycle(state, topic, publish);
    assert.deepEqual(called, []);
    state.confirmBirth(5, birthTx, "0.0.23", timestamp);
    state.recordRetirement({
      epoch: 5, transaction: retirementTx, account: "0.0.24", label: "quant-old", treasury: "0.0.25",
      consensusTimestamp: timestamp, sweptTinybar: "790000",
    });
    await assert.rejects(publishLifecycle(state, topic, publish), /Waiting for Mirror Node/);
    assert.deepEqual(called, ["birth", "retirement"]);
    assert.equal(state.retirements(topic)[0]?.publication?.sequence, "7");
  } finally { state.close(); }
});
