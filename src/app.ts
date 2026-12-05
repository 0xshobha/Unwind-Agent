import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { HTTPFacilitatorClient, x402ResourceServer, type FacilitatorClient, type RoutesConfig } from "@x402/core/server";
import { paymentMiddleware } from "@x402/express";
import { ExactHederaScheme } from "@x402/hedera/exact/server";
import express, { type ErrorRequestHandler } from "express";
import { createPaidFetch } from "./buyer.ts";
import type { FleetSnapshot } from "./contracts.ts";
import { createInference, parseFacts, parseSignal } from "./inference.ts";
import { openLedger, parseAccountList } from "./ledger.ts";
import { inferencePriceFloor } from "./selector.ts";
import { getTokenReport, isEntityId, TokenReportError } from "./token-report.ts";

export async function createCladeService(env: NodeJS.ProcessEnv, dependencies: {
  facilitator?: FacilitatorClient;
  mirrorFetch?: typeof fetch;
} = {}) {
  const payTo = env.CLADE_PAY_TO;
  const priceTinybar = env.CLADE_PRICE_TINYBAR ?? "5000000";
  const route = "/a/quant/tokens/:tokenId";
  const decisionRoute = "/a/quant/decide";
  const forgeRoute = "/a/forge/assess";
  const enforceSelector = env.CLADE_SELECTOR_ENFORCE === "1";
  const genealogyTopic = env.CLADE_GENEALOGY_TOPIC;

  function required(name: string) {
    const value = env[name];
    if (!value) throw new Error(`Set ${name} to enable this feature`);
    return value;
  }

  function boundedInteger(name: string) {
    const value = required(name);
    if (!/^[1-9]\d{0,17}$/.test(value)) throw new Error(`${name} must be a positive integer`);
    return BigInt(value);
  }

  if (payTo !== undefined && (!isEntityId(payTo) || payTo === "0.0.0")) {
    throw new Error("CLADE_PAY_TO must be a Hedera testnet account ID");
  }
  if (!/^[1-9]\d{0,17}$/.test(priceTinybar)) throw new Error("CLADE_PRICE_TINYBAR must be a positive tinybar amount");
  if (genealogyTopic !== undefined && (!isEntityId(genealogyTopic) || genealogyTopic === "0.0.0")) {
    throw new Error("CLADE_GENEALOGY_TOPIC must be a Hedera testnet topic ID");
  }

  const provider = env.CLADE_LLM_ENDPOINT ? {
    infer: createInference(new URL(env.CLADE_LLM_ENDPOINT), env.CLADE_LLM_API_KEY, required("CLADE_LLM_MODEL")),
    dailyLimit: boundedInteger("CLADE_LLM_DAILY_CALL_LIMIT"),
  } : undefined;

  const forge = env.CLADE_FORGE_URL ? (() => {
    if (!payTo) throw new Error("CLADE_PAY_TO is required for paid inference");
    const supplier = required("CLADE_FORGE_ACCOUNT");
    const cap = boundedInteger("CLADE_FORGE_MAX_TINYBAR");
    const dailyLimit = boundedInteger("CLADE_FORGE_DAILY_TINYBAR");
    const quoteFloor = inferencePriceFloor(cap);
    if (quoteFloor > BigInt(priceTinybar) || dailyLimit < cap) throw new Error("The initial Quant quote must cover 1.5 times the Forge cap, and the daily budget must cover one call");

    return {
      supplier, cap, dailyLimit, quoteFloor,
      url: new URL(required("CLADE_FORGE_URL")),
      pay: createPaidFetch(payTo, required("CLADE_QUANT_PRIVATE_KEY"), supplier, String(cap)),
    };
  })() : undefined;

  if (provider && !payTo) throw new Error("CLADE_PAY_TO is required for the Forge endpoint");

  const team = parseAccountList(env.CLADE_TEAM_ACCOUNTS);
  if (payTo) team.add(payTo);
  const ledgerPath = env.CLADE_LEDGER_PATH ?? "data/ledger.sqlite";
  const independent = parseAccountList(env.CLADE_INDEPENDENT_ACCOUNTS);
  const ledger = openLedger(ledgerPath, team, independent);
  const selector = env.CLADE_SELECTOR_PATH && env.CLADE_SELECTOR_PATH !== ledgerPath
    ? openLedger(env.CLADE_SELECTOR_PATH, team, independent)
    : ledger;
  let reconciling = false;
  async function reconcile() {
    if (reconciling) return;
    reconciling = true;
    try {
      await ledger.reconcile(dependencies.mirrorFetch);
    } catch (error) {
      console.error("Ledger reconciliation failed:", error instanceof Error ? error.message : "unknown error");
    } finally {
      reconciling = false;
    }
  }

  const app = express();
  app.disable("x-powered-by");

  const web = new URL("../apps/web/out/", import.meta.url);
  const scriptHashes = new Set<string>();
  for (const page of ["index.html", "404.html"]) {
    const file = new URL(page, web);
    if (!existsSync(file)) continue;
    for (const [, script = ""] of readFileSync(file, "utf8").matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)) {
      if (script) scriptHashes.add(`'sha256-${createHash("sha256").update(script).digest("base64")}'`);
    }
  }
  app.use((_request, response, next) => {
    response.set("Content-Security-Policy", [
      "default-src 'self'", "base-uri 'none'", "frame-ancestors 'none'", "form-action 'self'",
      `script-src 'self' ${[...scriptHashes].join(" ")}`,
    ].join("; "));
    response.set("X-Content-Type-Options", "nosniff");
    next();
  });
  app.use(express.static(fileURLToPath(web)));

  app.get("/health", (_request, response) => {
    response.json({
      app: "clade", network: "hedera:testnet", payments: payTo ? "x402" : "disabled",
      forge: Boolean(provider), paidDecisions: Boolean(forge),
    });
  });

  app.get("/api/ledger", (_request, response) => {
    response.set("Cache-Control", "no-store");
    response.json(ledger.snapshot());
  });

  app.get("/api/fleet", (_request, response) => {
    response.set("Cache-Control", "no-store");
    const decision = selector.latestEpoch() ?? null;
    response.json({
      decision, births: selector.births(), retirements: selector.retirements(),
      epochPublication: decision && genealogyTopic ? selector.epochPublication(decision.epoch, genealogyTopic) : null,
    } satisfies FleetSnapshot);
  });

  app.get("/api/fleet/epochs/:epoch", (request, response) => {
    const id = Number(request.params.epoch);
    response.set("Cache-Control", "no-store");
    if (!/^[1-9]\d*$/.test(request.params.epoch) || !Number.isSafeInteger(id)) {
      response.status(400).json({ error: "Use a positive epoch number" });
      return;
    }
    const decision = selector.epochJson(id);
    if (!decision) {
      response.status(404).json({ error: "Epoch decision not found" });
      return;
    }
    response.type("application/json").send(decision);
  });

  function quantDecision() {
    return enforceSelector && payTo ? selector.latestEpoch()?.accounts.find(({ account }) => account === payTo) : undefined;
  }

  function allowQuant(response: express.Response) {
    if (payTo && selector.retirement(payTo)) {
      response.status(410).json({ error: "Quant was retired by the selector" });
      return false;
    }
    if (quantDecision()?.action !== "pause") return true;
    response.status(503).json({ error: "Quant is paused by the selector" });
    return false;
  }

  app.get(route, (request, response, next) => {
    if (!allowQuant(response)) return;
    if (!isEntityId(request.params.tokenId)) {
      response.status(400).json({ error: "Enter a Hedera token ID such as 0.0.1234" });
      return;
    }
    next();
  });

  if (provider || forge) app.use(express.json({ limit: "5kb" }));

  if (forge) app.post(decisionRoute, (request, response, next) => {
    if (!allowQuant(response)) return;
    if (typeof request.body?.tokenId !== "string" || !isEntityId(request.body.tokenId)) {
      response.status(400).json({ error: "Enter a Hedera token ID" });
      return;
    }
    next();
  });

  if (provider) app.post(forgeRoute, (request, response, next) => {
    try {
      response.locals.facts = parseFacts(request.body);
    } catch {
      response.status(400).json({ error: "Provide valid Hedera token facts" });
      return;
    }
    next();
  });

  if (payTo) {
    const facilitator = dependencies.facilitator ?? new HTTPFacilitatorClient({ url: "https://api.testnet.blocky402.com" });
    const server = new x402ResourceServer(facilitator).register("hedera:testnet", new ExactHederaScheme());
    server.onAfterSettle(async ({ result, requirements }) => {
      if (!result.success || result.network !== "hedera:testnet" || requirements.asset !== "0.0.0") return;
      if (!result.payer) {
        console.error("Facilitator settlement omitted payer:", result.transaction);
        return;
      }
      ledger.record({
        transaction: result.transaction, from: result.payer, to: requirements.payTo,
        amountTinybar: requirements.amount, kind: "revenue",
      });
    });
    await server.initialize();

    const accepts = {
      scheme: "exact", network: "hedera:testnet" as const, payTo,
      price: { asset: "0.0.0", amount: priceTinybar },
    };
    const quantTerms = {
      ...accepts,
      price: async () => {
        const proposed = BigInt(quantDecision()?.nextPriceTinybar ?? priceTinybar);
        const floor = forge?.quoteFloor ?? 1n;
        return { asset: "0.0.0", amount: String(proposed < floor ? floor : proposed) };
      },
    };
    const routes: RoutesConfig = {
      "GET /a/quant/tokens/[tokenId]": {
        accepts: quantTerms,
        description: "A Hedera testnet token-control report with Mirror Node evidence",
        mimeType: "application/json",
      },
    };
    if (provider) routes[`POST ${forgeRoute}`] = { accepts, description: "Forge token-control inference", mimeType: "application/json" };
    if (forge) routes[`POST ${decisionRoute}`] = { accepts: quantTerms, description: "Quant assessment backed by paid Forge inference", mimeType: "application/json" };
    app.use(paymentMiddleware(routes, server, undefined, undefined, false));
  }

  app.get(route, async (request, response) => {
    response.set("Cache-Control", "no-store");
    response.json(await getTokenReport(request.params.tokenId, dependencies.mirrorFetch));
  });

  if (provider) app.post(forgeRoute, async (_request, response) => {
    if (!ledger.reserveBudget("forge-provider-calls", 1n, provider.dailyLimit)) {
      response.status(429).json({ error: "Forge reached its daily inference limit" });
      return;
    }
    try {
      response.json(await provider.infer(response.locals.facts));
    } catch {
      response.status(502).json({ error: "Forge could not produce an assessment" });
    }
  });

  if (forge && payTo) app.post(decisionRoute, async (request, response) => {
    const report = await getTokenReport(request.body.tokenId, dependencies.mirrorFetch);
    if (!ledger.reserveBudget("quant-inference-tinybar", forge.cap, forge.dailyLimit)) {
      response.status(429).json({ error: "Quant reached its daily inference limit" });
      return;
    }
    try {
      const { response: inference, settlement, amountTinybar } = await forge.pay(forge.url, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          tokenId: report.tokenId, status: report.status, restrictions: report.restrictions,
          controls: report.controls.map(({ capability }) => capability),
        }),
      });
      ledger.record({
        transaction: settlement.transaction, from: payTo, to: forge.supplier, amountTinybar, kind: "cost",
      });
      response.json({ report, assessment: parseSignal(await inference.json()), inferenceTransaction: settlement.transaction });
    } catch {
      response.status(502).json({ error: "Quant could not complete the paid inference request" });
    }
  });

  const handleError: ErrorRequestHandler = (error, _request, response, next) => {
    if (response.headersSent) return next(error);
    if (error instanceof SyntaxError && "status" in error && error.status === 400) {
      response.status(400).json({ error: "Invalid JSON request" });
      return;
    }
    if (error instanceof TokenReportError) {
      response.status(error.status).json({ error: error.message });
      return;
    }
    console.error(error);
    response.status(500).json({ error: "Unexpected server error" });
  };
  app.use(handleError);
  return {
    app, reconcile, paid: Boolean(payTo),
    close() {
      if (selector !== ledger) selector.close();
      ledger.close();
    },
  };
}
