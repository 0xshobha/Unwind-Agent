import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createCladeService } from "../src/app.ts";

test("only the configured dashboard origin may read the API cross-origin, and only with GET", async () => {
  const directory = mkdtempSync(join(tmpdir(), "clade-cors-"));
  const service = await createCladeService({
    CLADE_LEDGER_PATH: join(directory, "ledger.sqlite"),
    CLADE_WEB_ORIGIN: "https://dashboard.example",
    CLADE_EPOCH_WORKER: "off",
  });
  const server = createServer(service.app).listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const base = `http://127.0.0.1:${address.port}`;

    const allowed = await fetch(`${base}/health`, { headers: { Origin: "https://dashboard.example" } });
    assert.equal(allowed.status, 200);
    assert.equal((await allowed.json()).standby, true);
    assert.equal(allowed.headers.get("access-control-allow-origin"), "https://dashboard.example");
    assert.match(allowed.headers.get("access-control-expose-headers") ?? "", /Payment-Required/);
    assert.match(allowed.headers.get("vary") ?? "", /Origin/);

    const other = await fetch(`${base}/health`, { headers: { Origin: "https://evil.example" } });
    assert.equal(other.headers.get("access-control-allow-origin"), null);

    const preflight = await fetch(`${base}/api/ledger`, {
      method: "OPTIONS", headers: { Origin: "https://dashboard.example", "Access-Control-Request-Method": "GET" },
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get("access-control-allow-methods"), "GET");
    assert.match(preflight.headers.get("access-control-allow-headers") ?? "", /ngrok-skip-browser-warning/);

    const write = await fetch(`${base}/api/wallet/prepare`, { method: "POST", headers: { Origin: "https://dashboard.example" } });
    assert.equal(write.headers.get("access-control-allow-origin"), null);
    assert.equal(write.headers.get("access-control-allow-credentials"), null);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    service.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("the dashboard origin must be a bare HTTPS origin", async () => {
  await assert.rejects(createCladeService({ CLADE_WEB_ORIGIN: "http://dashboard.example" }), /bare HTTPS origin/);
  await assert.rejects(createCladeService({ CLADE_WEB_ORIGIN: "https://dashboard.example/path" }), /bare HTTPS origin/);
});
