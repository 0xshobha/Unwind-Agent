import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { decodePaymentRequiredHeader } from "@x402/core/http";
import type { FacilitatorClient } from "@x402/core/server";
import { PrivateKey } from "@hiero-ledger/sdk";
import { createCladeService } from "../src/app.ts";
import { openLedger } from "../src/ledger.ts";

test("quants consume one epoch from a shared selector while retaining separate payment ledgers", async () => {
  const directory = mkdtempSync(join(tmpdir(), "clade-fleet-"));
  const selectorPath = join(directory, "selector.sqlite");
  const selector = openLedger(selectorPath, new Set(), new Set());
  const facilitator: FacilitatorClient = {
    async getSupported() {
      return { kinds: [{ x402Version: 2, scheme: "exact", network: "hedera:testnet", extra: { feePayer: "0.0.3" } }], extensions: [], signers: {} };
    },
    async verify() { throw new Error("No signed payments in this test"); },
    async settle() { throw new Error("No settled payments in this test"); },
  };
  try {
    const status = { census: "active", balanceTinybar: "0", revenueTinybar: "0",
      costTinybar: "0", externalOrders: 0, reason: "Fixture decision" } as const;
    assert.ok(selector.recordEpoch({
      epoch: 1,
      accounts: [
        { ...status, account: "0.0.11", label: "quant-a", action: "keep", nextPriceTinybar: "4500000" },
        { ...status, account: "0.0.12", label: "quant-b", action: "pause", nextPriceTinybar: "5000000" },
        { ...status, account: "0.0.13", label: "quant-c", action: "keep", nextPriceTinybar: "3000000" },
        { ...status, account: "0.0.14", label: "quant-d", action: "pause", nextPriceTinybar: "5000000" },
      ],
      childCandidate: null,
    }));
    const retirement = {
      epoch: 1, label: "quant-d", account: "0.0.14", treasury: "0.0.15",
      transaction: "0.0.14-1796461996-320372104", consensusTimestamp: "1796461997.320372104",
      sweptTinybar: "1000000",
    };
    selector.recordRetirement(retirement);
    for (const [account, expected] of [["0.0.11", 402], ["0.0.12", 503], ["0.0.13", 402], ["0.0.14", 410]] as const) {
      const inference = account === "0.0.13";
      const service = await createCladeService({
        CLADE_PAY_TO: account, CLADE_LEDGER_PATH: join(directory, `${account}.sqlite`),
        CLADE_SELECTOR_PATH: selectorPath, CLADE_SELECTOR_ENFORCE: "1",
        CLADE_GENEALOGY_TOPIC: "0.0.20",
        ...(inference ? {
          CLADE_FORGE_URL: "http://127.0.0.1:1/a/forge/assess", CLADE_FORGE_ACCOUNT: "0.0.21",
          CLADE_QUANT_PRIVATE_KEY: PrivateKey.generateECDSA().toStringDer(),
          CLADE_FORGE_MAX_TINYBAR: "3000001", CLADE_FORGE_DAILY_TINYBAR: "3000001",
        } : {}),
      }, { facilitator });
      const server = service.app.listen(0, "127.0.0.1");
      await once(server, "listening");
      try {
        const address = server.address();
        assert.ok(address && typeof address === "object");
        const path = inference ? "/a/quant/decide" : "/a/quant/tokens/0.0.1234";
        const response = await fetch(`http://127.0.0.1:${address.port}${path}`, inference ? {
          method: "POST", headers: { "Content-Type": "application/json" }, body: '{"tokenId":"0.0.1234"}',
        } : { headers: { Accept: "application/json" } });
        assert.equal(response.status, expected);
        if (inference) {
          const quote = decodePaymentRequiredHeader(response.headers.get("payment-required")!);
          assert.equal(quote.accepts[0]?.amount, "4500002");
        }
        if (account === "0.0.11") {
          const quote = decodePaymentRequiredHeader(response.headers.get("payment-required")!);
          assert.equal(quote.accepts[0]?.amount, "4500000");
          const epochUrl = `http://127.0.0.1:${address.port}/api/fleet/epochs`;
          const committed = await fetch(`${epochUrl}/1`);
          assert.equal(committed.status, 200);
          assert.equal(committed.headers.get("content-type"), "application/json; charset=utf-8");
          const saved = await committed.text();
          assert.equal(saved, selector.epochJson(1));
          const queue = selector.epochPublications;
          const topic = "0.0.20";
          const hcsTx = "0.0.21-1796462050-320372104";
          const fleetUrl = `http://127.0.0.1:${address.port}/api/fleet`;
          assert.deepEqual(queue.next(topic)?.entry, { epoch: 1, decisionSha256: createHash("sha256").update(saved).digest("hex") });
          assert.equal(queue.prepare(topic, 2, hcsTx, Uint8Array.of(1)), false);
          assert.equal(queue.prepare(topic, 1, hcsTx, Uint8Array.of(1)), true);
          assert.equal(queue.prepare(topic, 1, "0.0.21-1796462051-320372104", Uint8Array.of(2)), false);
          assert.equal(queue.next(topic)?.transaction, hcsTx);
          assert.equal((await (await fetch(fleetUrl)).json()).epochPublication, null);
          assert.equal(queue.complete(topic, 1, hcsTx, "5"), true);
          assert.deepEqual((await (await fetch(fleetUrl)).json()).epochPublication, { topic, sequence: "5" });
          assert.equal(queue.next(topic), undefined);
          assert.equal(queue.next("0.0.22")?.source, 1);
          assert.equal((await fetch(`${epochUrl}/2`)).status, 404);
          assert.equal((await fetch(`${epochUrl}/01`)).status, 400);
        }
        if (expected === 410) {
          const fleet = await fetch(`http://127.0.0.1:${address.port}/api/fleet`);
          assert.equal(fleet.status, 200);
          assert.deepEqual((await fleet.json()).retirements, [retirement]);
        }
      } finally {
        await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
        service.close();
      }
    }
  } finally {
    selector.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
