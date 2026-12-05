import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { decodePaymentRequiredHeader } from "@x402/core/http";
import type { FacilitatorClient } from "@x402/core/server";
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
        { ...status, account: "0.0.13", label: "quant-c", action: "keep", nextPriceTinybar: "5000000" },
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
    for (const [account, expected] of [["0.0.11", 402], ["0.0.12", 503], ["0.0.14", 410]] as const) {
      const service = await createCladeService({
        CLADE_PAY_TO: account, CLADE_LEDGER_PATH: join(directory, `${account}.sqlite`),
        CLADE_SELECTOR_PATH: selectorPath, CLADE_SELECTOR_ENFORCE: "1",
      }, { facilitator });
      const server = service.app.listen(0, "127.0.0.1");
      await once(server, "listening");
      try {
        const address = server.address();
        assert.ok(address && typeof address === "object");
        const response = await fetch(`http://127.0.0.1:${address.port}/a/quant/tokens/0.0.1234`, {
          headers: { Accept: "application/json" },
        });
        assert.equal(response.status, expected);
        if (expected === 402) {
          const quote = decodePaymentRequiredHeader(response.headers.get("payment-required")!);
          assert.equal(quote.accepts[0]?.amount, "4500000");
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
