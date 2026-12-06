import assert from "node:assert/strict";
import { test } from "node:test";
import { createInference, orchestrateInference, parseFacts, parseSignal, probeInferenceModel } from "../src/inference.ts";
import { openLedger } from "../src/ledger.ts";

test("Forge bounds input and accepts only a structured review signal", async () => {
  const facts = parseFacts({ tokenId: "0.0.1183558", status: "active", restrictions: [], controls: ["Admin key"] });
  const infer = createInference(new URL("https://example.invalid/v1/chat/completions"), "local-test", "fixture", async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    assert.equal(body.messages[0].role, "system");
    assert.deepEqual(JSON.parse(body.messages[1].content), facts);
    assert.equal(init?.redirect, "error");
    return Response.json({ choices: [{ message: { content: '{"signal":"REVIEW","rationale":"Admin control exists."}' } }] });
  });
  assert.deepEqual(await infer(facts), { signal: "REVIEW", rationale: "Admin control exists." });
  assert.throws(() => parseFacts({ ...facts, status: "safe" }));
  assert.throws(() => parseFacts({ ...facts, controls: Array(13).fill("test") }));
  assert.throws(() => parseSignal({ signal: "BUY", rationale: "not supported" }));
});

test("Forge uses the backup only for a transient failure with a remaining attempt", async () => {
  const facts = parseFacts({ tokenId: "0.0.1183558", status: "active", restrictions: [], controls: [] });
  const endpoint = new URL("http://127.0.0.1:8080/v1/chat/completions");
  let status = 503;
  let backupCalls = 0;
  const primary = createInference(endpoint, undefined, "primary", async () => new Response(null, { status }));
  const backup = createInference(endpoint, undefined, "backup", async (_url, init) => {
    backupCalls++;
    assert.equal(JSON.parse(String(init?.body)).model, "backup");
    return Response.json({ choices: [{ message: { content: '{"signal":"WAIT","rationale":"Backup assessment"}' } }] });
  });
  const assess = orchestrateInference(primary, backup);
  let budget = 1;
  const allow = () => budget-- > 0;
  assert.equal(await assess(facts, allow), undefined);
  assert.equal(backupCalls, 0);
  budget = 2;
  assert.deepEqual(await assess(facts, allow), { signal: "WAIT", rationale: "Backup assessment" });
  assert.equal(budget, 0);
  status = 401;
  budget = 2;
  await assert.rejects(assess(facts, allow), /provider is unavailable/);
  assert.equal(budget, 1);
  assert.equal(backupCalls, 1);
});

test("daily spending reservations apply atomically and reset by UTC day", () => {
  const ledger = openLedger(":memory:", new Set(), new Set());
  try {
    const dayOne = new Date("2026-12-05T23:59:00Z");
    const dayTwo = new Date("2026-12-06T00:00:00Z");
    assert.equal(ledger.reserveBudget("quant", 2n, 5n, dayOne), true);
    assert.equal(ledger.reserveBudget("quant", 3n, 5n, dayOne), true);
    assert.equal(ledger.reserveBudget("quant", 1n, 5n, dayOne), false);
    assert.equal(ledger.reserveBudget("forge", 1n, 5n, dayOne), true);
    assert.equal(ledger.reserveBudget("quant", 1n, 5n, dayTwo), true);
  } finally {
    ledger.close();
  }
});

test("Forge accepts keyless loopback inference and keeps cloud authorization off local calls", async () => {
  const facts = parseFacts({ tokenId: "0.0.1183558", status: "active", restrictions: [], controls: [] });
  const local = createInference(new URL("http://127.0.0.1:8080/v1/chat/completions"), "cloud-key-fixture", "local", async (_url, init) => {
    assert.equal(new Headers(init?.headers).has("Authorization"), false);
    assert.equal(JSON.parse(String(init?.body)).response_format.type, "json_schema");
    return Response.json({ choices: [{ message: { content: '{"signal":"WAIT","rationale":"Review the source metadata."}' } }] });
  });
  assert.equal((await local(facts)).signal, "WAIT");
  assert.throws(() => createInference(new URL("http://example.invalid"), undefined, "local"), /explicit loopback/);
  assert.throws(() => createInference(new URL("https://example.invalid"), undefined, "remote"), /CLADE_LLM_API_KEY/);
});

test("preflight checks the model catalog without calling inference or exposing a key to loopback", async () => {
  const local = new URL("http://127.0.0.1:8080/v1/chat/completions?version=1");
  const fixture: typeof fetch = async (url, init) => {
    assert.equal(String(url), "http://127.0.0.1:8080/v1/models?version=1");
    assert.equal(new Headers(init?.headers).has("Authorization"), false);
    assert.equal(init?.redirect, "error");
    return Response.json({ data: [null, { id: "fixture" }] });
  };
  assert.equal(await probeInferenceModel(local, "unused-test-key", "fixture", fixture), "127.0.0.1:8080");
  await assert.rejects(probeInferenceModel(local, undefined, "missing", fixture), /missing from the provider catalog/);
  await assert.rejects(probeInferenceModel(new URL("https://example.invalid/v1/chat/completions"),
    undefined, "fixture", async () => assert.fail("no request without a key")), /API_KEY/);
});
