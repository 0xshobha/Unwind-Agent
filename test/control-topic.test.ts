import assert from "node:assert/strict";
import { test } from "node:test";
import { createControlTopic, parseControlMessage } from "../src/control-topic.ts";

const topic = "0.0.100";
const operator = "0.0.101";
function row(action: string, sequence: number, payer = operator) {
  return {
    topic_id: topic, payer_account_id: payer, sequence_number: sequence,
    consensus_timestamp: `1796462000.${String(sequence).padStart(9, "0")}`,
    message: Buffer.from(action).toString("base64"),
  };
}

test("only canonical commands submitted by the configured payer and topic are valid", () => {
  assert.deepEqual(parseControlMessage(row("PAUSE", 1), topic, operator), { action: "PAUSE", sequence: 1 });
  assert.equal(parseControlMessage(row("PAUSE", 1, "0.0.102"), topic, operator), undefined);
  assert.equal(parseControlMessage(row("PAUSE", 1), "0.0.102", operator), undefined);
  assert.equal(parseControlMessage(row("pause", 1), topic, operator), undefined);
  assert.equal(parseControlMessage(row("RESUME", 0), topic, operator), undefined);
});

test("control polling starts paused until indexed, ignores impostors, then accepts a newer resume", async () => {
  let messages = [row("RESUME", 3, "0.0.102"), row("PAUSE", 2)];
  let nextUrl = "";
  const control = createControlTopic(topic, operator, async (url) => {
    nextUrl = String(url);
    return Response.json({ messages, links: { next: null } });
  });
  assert.deepEqual(control.status(), { paused: true, ready: false, sequence: null });
  await control.poll();
  assert.deepEqual(control.status(), { paused: true, ready: true, sequence: 2 });
  messages = [row("RESUME", 4)];
  await control.poll();
  assert.equal(new URL(nextUrl).searchParams.get("timestamp"), "gt:1796462000.000000003");
  assert.deepEqual(control.status(), { paused: false, ready: true, sequence: 4 });
  assert.deepEqual(control.status(Date.now() + 16_000), { paused: true, ready: false, sequence: 4 });
});
