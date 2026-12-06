import assert from "node:assert/strict";
import { test } from "node:test";
import { mirrorReachedWatermark } from "../src/hedera-mirror.ts";
import { expiredPublicationWatermark, observedMessageSequence } from "../src/hcs-evidence.ts";
import { openLedger } from "../src/ledger.ts";

const topic = "0.0.19";
const transaction = "0.0.20-1796461980-000000001";
const timestamp = "1796462010.123456789";
const payload = Buffer.from('{"event":"EPOCH","epoch":7}');

test("Mirror recovery chooses the success row over duplicate network responses", async () => {
  const receipt = { transaction_id: transaction, nonce: 0, entity_id: topic, name: "CONSENSUSSUBMITMESSAGE", consensus_timestamp: timestamp };
  const reply = await observedMessageSequence(topic, transaction, payload, async (url) => {
    if (String(url).endsWith(transaction)) {
      return Response.json({ transactions: [{ ...receipt, result: "DUPLICATE_TRANSACTION" }, { ...receipt, result: "SUCCESS" }] });
    }
    assert.ok(String(url).endsWith(timestamp));
    return Response.json({ topic_id: topic, sequence_number: 8, message: payload.toString("base64") });
  });
  assert.deepEqual(reply, { state: "published", sequence: "8" });
});

test("pending message indexing and Mirror errors prevent replacement", async () => {
  assert.deepEqual(await observedMessageSequence(topic, transaction, payload,
    async () => new Response(null, { status: 404 })), { state: "missing" });
  await assert.rejects(observedMessageSequence(topic, transaction, payload, async (url) => {
    if (String(url).endsWith(transaction)) return Response.json({ transactions: [{
      transaction_id: transaction, nonce: 0, result: "SUCCESS", entity_id: topic,
      name: "CONSENSUSSUBMITMESSAGE", consensus_timestamp: timestamp,
    }] });
    return new Response(null, { status: 404 });
  }), /indexing is still pending/);
  await assert.rejects(mirrorReachedWatermark(2000, async () => new Response(null, { status: 503 })), /watermark/);
});

test("a prepared transaction can rotate only after its lifetime and an indexed grace period", async () => {
  assert.equal(expiredPublicationWatermark(1000, 120, 1240_999), undefined);
  assert.equal(expiredPublicationWatermark(1000, 120, 1241_000), 1241);
  assert.equal(await mirrorReachedWatermark(1241, async () => Response.json({ transactions: [{ consensus_timestamp: "1240.999999999" }] })), false);
  assert.equal(await mirrorReachedWatermark(1241, async () => Response.json({ transactions: [{ consensus_timestamp: "1241.000000000" }] })), true);

  const ledger = openLedger(":memory:", new Set(), new Set());
  const queue = ledger.epochPublications;
  const replacement = "0.0.20-1796462400-000000001";
  try {
    ledger.recordEpoch({ epoch: 7, accounts: [], childCandidate: null });
    assert.equal(queue.prepare(topic, 7, transaction, Uint8Array.of(1)), true);
    assert.equal(queue.replace(topic, 7, replacement, transaction, Uint8Array.of(1)), false);
    assert.equal(queue.replace(topic, 7, transaction, replacement, Uint8Array.of(2)), true);
    assert.equal(queue.complete(topic, 7, transaction, "8"), false);
    assert.equal(queue.complete(topic, 7, replacement, "8"), true);
    assert.equal(queue.replace(topic, 7, replacement, transaction, Uint8Array.of(1)), false);
    assert.equal(queue.next(topic), undefined);
  } finally {
    ledger.close();
  }
});
