import assert from "node:assert/strict";
import { test } from "node:test";
import { getTokenReport, TokenReportError } from "../src/token-report.ts";

const token = {
  token_id: "0.0.1234",
  name: "Fixture Token",
  symbol: "FIX",
  type: "FUNGIBLE_COMMON",
  deleted: false,
  pause_status: "PAUSED",
  freeze_default: true,
  admin_key: null,
  pause_key: {},
  freeze_key: {},
  kyc_key: null,
  wipe_key: null,
  supply_key: {},
  fee_schedule_key: null,
};

test("reports present controls, restrictions and public evidence", async () => {
  const result = await getTokenReport(token.token_id, async (url) => {
    assert.equal(url, "https://testnet.mirrornode.hedera.com/api/v1/tokens/0.0.1234");
    return Response.json(token);
  });
  assert.equal(result.status, "paused");
  assert.equal(result.restrictions.length, 2);
  assert.deepEqual(result.controls.map(({ key }) => key), ["pause_key", "freeze_key", "supply_key"]);
});

test("rejects malformed token IDs before contacting Mirror Node", async () => {
  await assert.rejects(
    getTokenReport("../accounts", async () => assert.fail("unexpected fetch")),
    (error) => error instanceof TokenReportError && error.status === 400,
  );
});

test("surfaces missing tokens and refuses incomplete metadata", async () => {
  for (const [response, status] of [
    [Response.json({}, { status: 404 }), 404],
    [Response.json({ ...token, wipe_key: undefined }), 502],
  ] as const) {
    await assert.rejects(
      getTokenReport(token.token_id, async () => response),
      (error) => error instanceof TokenReportError && error.status === status,
    );
  }
});

test("transient Mirror Node failure is retried before returning a report", async () => {
  let attempts = 0;
  const report = await getTokenReport(token.token_id, async () => {
    attempts++;
    return attempts === 1 ? new Response(null, { status: 503 }) : Response.json(token);
  });
  assert.equal(attempts, 2);
  assert.equal(report.tokenId, token.token_id);
});
