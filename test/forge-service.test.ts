import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { decodePaymentRequiredHeader } from "@x402/core/http";
import type { FacilitatorClient } from "@x402/core/server";
import { PrivateKey } from "@hiero-ledger/sdk";
import { createCladeService } from "../src/app.ts";
import { createPaidFetch, PaidRequestError } from "../src/buyer.ts";
import { openLedger } from "../src/ledger.ts";

test("the same-origin Forge route quotes Forge and enforces the provider cap before settlement", async () => {
  const forgeAccount = "0.0.11";
  const quantAccount = "0.0.12";
  const buyer = "0.0.13";
  const feePayer = "0.0.3";
  let providerCalls = 0;
  let backupCalls = 0;
  let settled = 0;
  let buyingDecision = false;
  let sale: string | undefined;
  let saleAt: number | undefined;
  const now = Math.floor(Date.now() / 1000);
  const baseline = Math.floor(now / 3600) * 3600;
  const directory = mkdtempSync(join(tmpdir(), "clade-forge-forecast-"));
  const quantLedgerPath = join(directory, "quant.sqlite");
  const provider = createServer((_req, res) => {
    if (++providerCalls === 2) {
      res.writeHead(503).end();
      return;
    }
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ choices: [{ message: { content: '{"signal":"WAIT","rationale":"Test fixture"}' } }] }));
  });
  const backup = createServer((_req, res) => {
    backupCalls++;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ choices: [{ message: { content: '{"signal":"WAIT","rationale":"Backup fixture"}' } }] }));
  });
  const close: Array<() => void | Promise<void>> = [];
  async function localUrl(server: Server, path: string) {
    close.push(() => new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve())));
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address === "object");
    return new URL(path, `http://127.0.0.1:${address.port}`);
  }
  const facilitator: FacilitatorClient = {
    async getSupported() {
      return { kinds: [{ x402Version: 2, scheme: "exact", network: "hedera:testnet", extra: { feePayer } }], extensions: [], signers: {} };
    },
    async verify() { return { isValid: true, payer: buyer }; },
    async settle(_payload, requirements) {
      settled++;
      const transaction = `${feePayer}-${now}-${String(settled).padStart(9, "0")}`;
      if (requirements.payTo === quantAccount) {
        sale = transaction;
        saleAt = Math.floor(Date.now() / 1000);
      }
      else assert.equal(requirements.payTo, forgeAccount);
      const payer = buyingDecision && requirements.payTo === forgeAccount ? quantAccount : buyer;
      return { success: true, transaction, network: "hedera:testnet", payer };
    },
  };

  try {
    const model = await localUrl(provider.listen(0, "127.0.0.1"), "/v1/chat/completions");
    const backupModel = await localUrl(backup.listen(0, "127.0.0.1"), "/v1/chat/completions");
    const forge = await createCladeService({
      CLADE_PUBLIC_ORIGIN: "https://clade.example",
      CLADE_LLM_ENDPOINT: model.href, CLADE_LLM_MODEL: "fixture", CLADE_LLM_DAILY_CALL_LIMIT: "3",
      CLADE_LLM_FALLBACK_ENDPOINT: backupModel.href, CLADE_LLM_FALLBACK_MODEL: "backup",
      CLADE_PAY_TO: forgeAccount, CLADE_PRICE_TINYBAR: "1000000", CLADE_LEDGER_PATH: ":memory:",
    }, { facilitator });
    close.push(forge.close);
    const forgeUrl = await localUrl(forge.app.listen(0, "127.0.0.1"), "/a/forge/assess");
    const quant = await createCladeService({
      CLADE_PUBLIC_ORIGIN: "https://clade.example",
      CLADE_PAY_TO: quantAccount, CLADE_LEDGER_PATH: quantLedgerPath, CLADE_FORGE_PUBLIC: "1", CLADE_HBAR_FORECAST: "1",
      CLADE_FORGE_URL: forgeUrl.href, CLADE_FORGE_ACCOUNT: forgeAccount, CLADE_FORGE_MAX_TINYBAR: "1000000",
      CLADE_FORGE_DAILY_TINYBAR: "1000000", CLADE_QUANT_PRIVATE_KEY: PrivateKey.generateECDSA().toStringDer(),
    }, {
      facilitator,
      marketFetch: async () => Response.json({ error: [], result: { HBARUSD: [
        [baseline - 7200, "", "", "", "0.048"], [baseline - 3600, "", "", "", "0.05"], [baseline, "", "", "", "0.06"],
        [baseline + 3600, "", "", "", "0.07"],
      ] } }),
      mirrorFetch: async (url) => {
        if (sale && String(url).endsWith(`/transactions/${sale}`)) return Response.json({ transactions: [{
          transaction_id: sale, consensus_timestamp: `${saleAt}.522000000`, result: "SUCCESS", name: "CRYPTOTRANSFER",
          nonce: 0, scheduled: false, token_transfers: [], nft_transfers: [],
          transfers: [{ account: buyer, amount: -5000000, is_approval: false },
            { account: quantAccount, amount: 5000000, is_approval: false }],
        }] });
        if (String(url).includes("/transactions/")) return new Response(null, { status: 404 });
        return Response.json({
          token_id: "0.0.1234", name: "Fixture", symbol: "FIX", type: "FUNGIBLE_COMMON",
          deleted: false, pause_status: "NOT_APPLICABLE", freeze_default: false,
          admin_key: null, pause_key: null, freeze_key: null, kyc_key: null, wipe_key: null, supply_key: null, fee_schedule_key: null,
        });
      },
    });
    close.push(quant.close);
    const endpoint = await localUrl(quant.app.listen(0, "127.0.0.1"), "/a/forge/assess");
    const facts = {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: '{"tokenId":"0.0.1234","status":"active","restrictions":[],"controls":[]}',
    };
    const health = await (await fetch(new URL("/health", endpoint))).json();
    assert.equal(health.forge, true);
    const response = await fetch(endpoint, { ...facts, headers: { ...facts.headers,
      "X-Forwarded-Host": "other.example", "X-Forwarded-Proto": "http",
    } });
    assert.equal(response.status, 402);
    const quote = decodePaymentRequiredHeader(response.headers.get("payment-required")!);
    assert.equal(quote.accepts[0]?.payTo, forgeAccount);
    assert.equal(quote.resource?.url, "https://clade.example/a/forge/assess");
    const buy = createPaidFetch(buyer, PrivateKey.generateECDSA().toStringDer(), forgeAccount, "1000000");
    assert.equal((await (await buy(endpoint, facts)).response.json()).signal, "WAIT");
    const buyDecision = createPaidFetch(buyer, PrivateKey.generateECDSA().toStringDer(), quantAccount, "5000000");
    const decisionUrl = new URL("/a/quant/decide", endpoint);
    const request = { ...facts, body: '{"tokenId":"0.0.1234"}' };
    buyingDecision = true;
    const paid = await buyDecision(decisionUrl, request);
    buyingDecision = false;
    const report = await paid.response.json();
    assert.equal(report.assessment.rationale, "Backup fixture");
    assert.ok([baseline, baseline + 3600].includes(report.forecast.baselineAt));
    const target = report.forecast.targetAt;
    const book = openLedger(quantLedgerPath, new Set(), new Set());
    close.push(() => book.close());
    assert.equal(book.forecastFor(quantAccount, target)?.direction, "UP");
    assert.deepEqual(book.ungradedForecasts(target), []);
    await quant.reconcile();
    assert.equal(book.ungradedForecasts(target).length, 1);
    await assert.rejects(buy(endpoint, facts), (error) => error instanceof PaidRequestError && error.status === 429);
    await assert.rejects(buyDecision(decisionUrl, request), (error) => error instanceof PaidRequestError && error.status === 429);
    assert.equal(providerCalls, 2);
    assert.equal(backupCalls, 1);
    assert.equal(settled, 3);
  } finally {
    for (const cleanup of close.reverse()) await cleanup();
    rmSync(directory, { recursive: true, force: true });
  }
});
