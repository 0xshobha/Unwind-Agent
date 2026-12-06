import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { decodePaymentSignatureHeader } from "@x402/core/http";
import { HTTPFacilitatorClient, x402HTTPResourceServer, x402ResourceServer, type FacilitatorClient, type RoutesConfig } from "@x402/core/server";
import { paymentMiddlewareFromHTTPServer } from "@x402/express";
import { ExactHederaScheme } from "@x402/hedera/exact/server";
import express, { type ErrorRequestHandler } from "express";
import { createPaidFetch, PaidRequestError } from "./buyer.ts";
import { createControlTopic } from "./control-topic.ts";
import { ledgerCsv } from "./ledger-csv.ts";
import { hbarCloses, makeForecast, marketSource, type Forecast } from "./forecast.ts";
import type { FleetSnapshot, TreasuryAuditDecision } from "./contracts.ts";
import { createInference, factsFromReport, orchestrateInference, parseFacts, parseSignal } from "./inference.ts";
import { normalizeTransactionId, openLedger, parseAccountList, summarizeLedgers, type LedgerEntries } from "./ledger.ts";
import { inferencePriceFloor } from "./selector.ts";
import { getTokenReport, isEntityId, TokenReportError } from "./token-report.ts";
import { unsignedWalletPayment, walletRelay } from "./wallet-payment.ts";

const receiptCookie = "__Host-clade-receipt";
const receiptLifetimeMs = 24 * 60 * 60 * 1000;

function receiptSession(cookie: string | undefined) {
  const value = cookie?.split(";").map((item) => item.trim()).find((item) => item.startsWith(`${receiptCookie}=`))
    ?.slice(receiptCookie.length + 1);
  return value && /^[a-f0-9]{64}$/.test(value) ? value : undefined;
}

function receiptHash(session: string) {
  return createHash("sha256").update(session).digest("hex");
}

export async function createCladeService(env: NodeJS.ProcessEnv, dependencies: {
  facilitator?: FacilitatorClient;
  mirrorFetch?: typeof fetch;
  marketFetch?: typeof fetch;
  additionalQuants?: ReadonlyMap<string, express.Express>;
  fleetLedgers?: readonly LedgerEntries[];
  loopbackOrigin?: URL;
  treasuryAudit?: () => TreasuryAuditDecision[];
} = {}) {
  const publicOrigin = env.CLADE_PUBLIC_ORIGIN ? new URL(env.CLADE_PUBLIC_ORIGIN) : undefined;
  if (publicOrigin && (publicOrigin.protocol !== "https:" || publicOrigin.href !== `${publicOrigin.origin}/`)) {
    throw new Error("CLADE_PUBLIC_ORIGIN must be a bare HTTPS origin");
  }
  const paymentOrigin = publicOrigin ?? dependencies.loopbackOrigin;
  const publicForge = env.CLADE_FORGE_PUBLIC === "1";
  const payTo = env.CLADE_PAY_TO;
  const priceTinybar = env.CLADE_PRICE_TINYBAR ?? "5000000";
  const quantLabel = env.CLADE_QUANT_LABEL ?? "quant";
  if (!/^quant(?:-[a-z0-9][a-z0-9-]{0,23})?$/.test(quantLabel)) throw new Error("Invalid Quant route label");
  const route = `/a/${quantLabel}/tokens/:tokenId` as const;
  const forecastEnabled = env.CLADE_HBAR_FORECAST === "1";
  const decisionRequest = forecastEnabled ? new AsyncLocalStorage<{ forecast?: Forecast }>() : undefined;
  const decisionRoute = `/a/${quantLabel}/decide`;
  const forgeRoute = "/a/forge/assess";
  const enforceSelector = env.CLADE_SELECTOR_ENFORCE === "1";
  const genealogyTopic = env.CLADE_GENEALOGY_TOPIC;
  const ledgerTopic = env.CLADE_HCS_TOPIC;
  const controlTopic = env.CLADE_CONTROL_TOPIC;
  const controlOperator = env.CLADE_CONTROL_OPERATOR;
  if (controlTopic || controlOperator) {
    if (![controlTopic, controlOperator].every((value) => value && isEntityId(value) && value !== "0.0.0")) {
      throw new Error("Configure both a Hedera testnet control topic and operator account");
    }
  }
  const control = controlTopic && controlOperator ? createControlTopic(controlTopic, controlOperator, dependencies.mirrorFetch) : undefined;
  const reportOnly = env.CLADE_REPORT_ONLY === "1";
  const walletProject = reportOnly ? undefined : env.CLADE_WALLETCONNECT_PROJECT_ID;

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
  for (const [name, topic] of [["CLADE_GENEALOGY_TOPIC", genealogyTopic], ["CLADE_HCS_TOPIC", ledgerTopic]]) {
    if (topic !== undefined && (!isEntityId(topic) || topic === "0.0.0")) {
      throw new Error(`${name} must be a Hedera testnet topic ID`);
    }
  }
  if (reportOnly && (!payTo || env.CLADE_LLM_ENDPOINT || env.CLADE_FORGE_URL)) {
    throw new Error("Report-only mode requires a testnet recipient and a separate process from Quant decisions and Forge inference");
  }
  if (walletProject && (!payTo || !/^[a-f0-9]{32}$/i.test(walletProject))) {
    throw new Error("Wallet checkout requires a testnet recipient and a WalletConnect project ID");
  }

  const fallbackEndpoint = env.CLADE_LLM_FALLBACK_ENDPOINT;
  if ((fallbackEndpoint || env.CLADE_LLM_FALLBACK_API_KEY || env.CLADE_LLM_FALLBACK_MODEL) &&
      (!env.CLADE_LLM_ENDPOINT || !fallbackEndpoint || !env.CLADE_LLM_FALLBACK_MODEL)) {
    throw new Error("Configure the primary provider and both the fallback endpoint and model");
  }
  const fallback = fallbackEndpoint ? createInference(
    new URL(fallbackEndpoint), env.CLADE_LLM_FALLBACK_API_KEY, required("CLADE_LLM_FALLBACK_MODEL"), fetch, 15_000,
  ) : undefined;
  const provider = env.CLADE_LLM_ENDPOINT ? {
    infer: orchestrateInference(createInference(
      new URL(env.CLADE_LLM_ENDPOINT), env.CLADE_LLM_API_KEY, required("CLADE_LLM_MODEL"), fetch, fallback ? 15_000 : undefined,
    ), fallback),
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

  // The separately hosted dashboard (CLADE_WEB_ORIGIN) may read public data and unsigned quotes.
  // Cookies are never shared cross-origin, so wallet checkout stays on this origin.
  const webOrigin = env.CLADE_WEB_ORIGIN ? new URL(env.CLADE_WEB_ORIGIN) : undefined;
  if (webOrigin && (webOrigin.protocol !== "https:" || webOrigin.href !== `${webOrigin.origin}/`)) {
    throw new Error("CLADE_WEB_ORIGIN must be a bare HTTPS origin");
  }
  if (webOrigin) app.use((request, response, next) => {
    response.vary("Origin");
    if (request.get("origin") !== webOrigin.origin || !["GET", "HEAD", "OPTIONS"].includes(request.method)) return next();
    response.set({
      "Access-Control-Allow-Origin": webOrigin.origin,
      "Access-Control-Expose-Headers": "Payment-Required",
    });
    if (request.method !== "OPTIONS") return next();
    response.set({ "Access-Control-Allow-Methods": "GET", "Access-Control-Allow-Headers": "Accept, ngrok-skip-browser-warning", "Access-Control-Max-Age": "600" });
    response.status(204).end();
  });

  if (reportOnly) {
    app.get(route, (_request, response, next) => {
      response.locals.reportRoute = true;
      next();
    });
    app.use((request, response, next) => {
      if (request.method === "GET" && response.locals.reportRoute) next();
      else response.status(404).json({ error: "Route not available" });
    });
  }

  const web = new URL("../apps/web/out/", import.meta.url);
  const scriptHashes = new Set<string>();
  for (const page of ["index.html", "dashboard/index.html", "404.html"]) {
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
      ...(walletProject ? [
        "connect-src 'self' https://relay.walletconnect.org wss://relay.walletconnect.org https://verify.walletconnect.org https://verify.walletconnect.com",
        "frame-src https://verify.walletconnect.org https://verify.walletconnect.com", "img-src 'self' data:",
      ] : []),
    ].join("; "));
    response.set("X-Content-Type-Options", "nosniff");
    next();
  });
  if (dependencies.additionalQuants?.size) app.use((request, response, next) => {
    const label = /^\/a\/(quant-[a-z0-9-]+)\/(?:tokens\/[^/]+|decide)$/.exec(request.path)?.[1];
    const quant = label && dependencies.additionalQuants?.get(label);
    if (!quant) return next();
    quant(request, response, next);
  });
  app.use(express.static(fileURLToPath(web)));

  app.get("/health", (_request, response) => {
    response.json({
      app: "clade", network: "hedera:testnet", payments: payTo ? "x402" : "disabled",
      forge: Boolean(provider) || publicForge, paidDecisions: Boolean(forge),
      ...(env.CLADE_EPOCH_WORKER === "off" && { standby: true }),
    });
  });

  app.get("/api/control", (_request, response) => {
    response.set("Cache-Control", "no-store").json(control?.status() ?? null);
  });

  function snapshot() {
    const sources = [ledger.reportEntries, ...(dependencies.fleetLedgers ?? [])];
    return summarizeLedgers(sources.map((entries) => entries(ledgerTopic)));
  }

  app.get("/api/ledger", (_request, response) => {
    response.set("Cache-Control", "no-store");
    response.json(snapshot());
  });

  app.get("/api/treasury/audit", (_request, response) => {
    response.set("Cache-Control", "no-store").json(dependencies.treasuryAudit?.() ?? null);
  });

  app.get("/api/ledger/settlements/:transaction", (request, response) => {
    response.set("Cache-Control", "no-store");
    let receipt;
    try { receipt = ledger.settlement(request.params.transaction); } catch {
      response.status(400).json({ error: "Enter a Hedera testnet transaction ID" });
      return;
    }
    response.json(receipt ? {
      transaction: receipt.transaction, consensusTimestamp: receipt.consensusTimestamp,
      ...(receipt.consensusTimestamp && publicOrigin &&
        ledger.hasSettledWalletReport(receipt.transaction, publicOrigin.origin) ? { walletReport: true } : {}),
      ...(receipt.consensusTimestamp && publicOrigin &&
        ledger.hasVerifiedWalletCheckout(receipt.transaction, publicOrigin.origin) ? { walletCheckout: true } : {}),
    } : null);
  });

  app.get("/api/ledger.csv", (_request, response) => {
    response.set("Cache-Control", "no-store");
    response.attachment("clade-ledger.csv").type("text/csv").send(ledgerCsv(snapshot().entries));
  });

  app.get("/api/fleet", (_request, response) => {
    response.set("Cache-Control", "no-store");
    const decision = selector.latestEpoch() ?? null;
    response.json({
      decision, epochs: selector.epochs(genealogyTopic), births: selector.births(genealogyTopic), retirements: selector.retirements(genealogyTopic),
      bootstraps: selector.bootstraps(genealogyTopic),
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

  function fleetDecision() {
    return enforceSelector && payTo ? selector.latestEpoch()?.accounts.find(({ account }) => account === payTo) : undefined;
  }

  function allowControl(response: express.Response) {
    const status = control?.status();
    if (!status?.paused) return true;
    const error = status.ready ? `Paused by control topic #${status.sequence}` : "Waiting for the control topic";
    response.status(503).json({ error });
    return false;
  }

  function allowAgent(response: express.Response, agent: "Quant" | "Forge") {
    if (!allowControl(response)) return false;
    if (payTo && selector.retirement(payTo)) {
      response.status(410).json({ error: `${agent} was retired by the selector` });
      return false;
    }
    if (fleetDecision()?.action !== "pause") return true;
    response.status(503).json({ error: `${agent} is paused by the selector` });
    return false;
  }

  app.get(route, (request, response, next) => {
    if (!allowAgent(response, "Quant")) return;
    if (!isEntityId(request.params.tokenId)) {
      response.status(400).json({ error: "Enter a Hedera token ID such as 0.0.1234" });
      return;
    }
    next();
  });

  if (provider || forge || walletProject) app.use(express.json({ limit: "5kb" }));

  if (forge) app.post(decisionRoute, (request, response, next) => {
    if (!allowAgent(response, "Quant")) return;
    if (typeof request.body?.tokenId !== "string" || !isEntityId(request.body.tokenId)) {
      response.status(400).json({ error: "Enter a Hedera token ID" });
      return;
    }
    if (decisionRequest) decisionRequest.run({}, next);
    else next();
  });

  if (provider) app.post(forgeRoute, (request, response, next) => {
    if (!allowAgent(response, "Forge")) return;
    try {
      response.locals.facts = parseFacts(request.body);
    } catch {
      response.status(400).json({ error: "Provide valid Hedera token facts" });
      return;
    }
    next();
  });

  if (publicForge) {
    if (!forge || provider || forge.url.protocol !== "http:" || forge.url.hostname !== "127.0.0.1" ||
        forge.url.pathname !== forgeRoute || forge.url.search || forge.url.hash || forge.url.username || forge.url.password) {
      throw new Error("The public Forge route requires a dedicated loopback Forge service");
    }
    app.post(forgeRoute, async (request, response) => {
      if (!allowControl(response)) return;
      const headers = new Headers({ "Content-Type": "application/json", Accept: "application/json" });
      const signed = request.get("payment-signature");
      if (signed) headers.set("Payment-Signature", signed);
      try {
        const upstream = await fetch(forge.url, {
          method: "POST", headers, body: JSON.stringify(request.body ?? null),
          redirect: "error", signal: AbortSignal.timeout(45_000),
        });
        for (const name of ["payment-required", "payment-response"]) {
          const header = upstream.headers.get(name);
          if (header) response.set(name, header);
        }
        response.set("Cache-Control", "no-store").status(upstream.status).type("application/json").send(await upstream.text());
      } catch {
        response.status(502).json({ error: "Forge is temporarily unavailable" });
      }
    });
  }

  if (payTo) {
    const facilitator = dependencies.facilitator ?? new HTTPFacilitatorClient({ url: "https://api.testnet.blocky402.com" });
    const server = new x402ResourceServer(facilitator).register("hedera:testnet", new ExactHederaScheme());
    if (walletProject) server.onBeforeSettle(async ({ paymentPayload, requirements }) => {
      if (requirements.network !== "hedera:testnet" || requirements.asset !== "0.0.0") return;
      const item = walletRelay(paymentPayload.payload.transaction, requirements.payTo, requirements.amount, requirements.extra?.feePayer);
      if (!item) return;
      try { ledger.noteWalletRelay(item); } catch {
        return { abort: true, reason: "clade_receipt_unavailable", message: "Could not safely track this payment. Try again later." };
      }
    });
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
      const forecast = decisionRequest?.getStore()?.forecast;
      if (forecast && payTo === requirements.payTo) ledger.recordForecast(payTo, forecast, result.transaction);
    });
    await server.initialize();

    const price = async () => {
      const proposed = BigInt(fleetDecision()?.nextPriceTinybar ?? priceTinybar);
      const floor = forge?.quoteFloor ?? 1n;
      return { asset: "0.0.0", amount: String(proposed < floor ? floor : proposed) };
    };
    const accepts = { scheme: "exact", network: "hedera:testnet" as const, payTo, price };
    if (walletProject) {
      app.get("/api/wallet", (_request, response) => {
        response.set("Cache-Control", "no-store").json({ projectId: walletProject, recipient: payTo });
      });
      app.get("/api/wallet/report/:transaction", (request, response) => {
        response.set("Cache-Control", "private, no-store");
        const session = receiptSession(request.get("cookie"));
        let transaction: string;
        try { transaction = normalizeTransactionId(request.params.transaction); } catch {
          response.status(400).json({ error: "Enter a Hedera testnet transaction ID" });
          return;
        }
        const recovery = session && ledger.recoverWalletReport(transaction, receiptHash(session));
        if (!recovery) {
          response.status(404).json({ error: "No recoverable report for this payment in this browser" });
          return;
        }
        if (!recovery.report) {
          response.status(202).json({ error: "Waiting for Mirror Node to verify the payment" });
          return;
        }
        response.json(recovery.report);
      });
      app.post("/api/wallet/prepare", async (request, response) => {
        if (!allowAgent(response, "Quant")) return;
        const { buyer, tokenId, amount, recipient, feePayer } = request.body ?? {};
        if (typeof buyer !== "string" || !isEntityId(buyer) || buyer === "0.0.0" ||
            typeof tokenId !== "string" || !isEntityId(tokenId) || recipient !== payTo ||
            typeof feePayer !== "string" || !isEntityId(feePayer) || new Set([buyer, recipient, feePayer]).size !== 3) {
          response.status(400).json({ error: "Invalid Hedera payment details" });
          return;
        }
        const quoted = await price();
        if (amount !== quoted.amount || server.getSupportedKind(2, "hedera:testnet", "exact")?.extra?.feePayer !== feePayer) {
          response.status(409).json({ error: "Payment quote changed. Request a fresh quote." });
          return;
        }
        await getTokenReport(tokenId, dependencies.mirrorFetch);
        const session = receiptSession(request.get("cookie")) ?? randomBytes(32).toString("hex");
        response.cookie(receiptCookie, session, {
          httpOnly: true, secure: true, sameSite: "strict", path: "/", maxAge: receiptLifetimeMs,
        });
        response.set("Cache-Control", "no-store").json({ body: unsignedWalletPayment({ buyer, recipient, feePayer, amount }) });
      });
    }
    const routes: RoutesConfig = {
      [`GET /a/${quantLabel}/tokens/[tokenId]`]: {
        accepts,
        description: "A Hedera testnet token-control report with Mirror Node evidence",
        mimeType: "application/json",
      },
    };
    if (provider) routes[`POST ${forgeRoute}`] = { accepts, description: "Forge token-control inference", mimeType: "application/json" };
    if (forge) routes[`POST ${decisionRoute}`] = { accepts, description: "Quant assessment backed by paid Forge inference", mimeType: "application/json" };
    const httpServer = new x402HTTPResourceServer(server, routes);
    if (paymentOrigin) httpServer.onProtectedRequest(async (context) => {
      const resource = new URL(paymentOrigin);
      resource.pathname = context.path;
      context.adapter.getUrl = () => resource.href;
    });
    app.use(paymentMiddlewareFromHTTPServer(httpServer, undefined, undefined, false));
  }

  app.get(route, async (request, response) => {
    const report = await getTokenReport(request.params.tokenId, dependencies.mirrorFetch);
    const session = walletProject && receiptSession(request.get("cookie"));
    const header = session && request.get("payment-signature");
    if (session && header && payTo) {
      const { accepted, payload } = decodePaymentSignatureHeader(header);
      if (accepted.network === "hedera:testnet" && accepted.asset === "0.0.0") {
        const payment = walletRelay(payload.transaction, payTo, accepted.amount, accepted.extra?.feePayer);
        if (payment) ledger.saveWalletReport(payment, receiptHash(session), report, receiptLifetimeMs, publicOrigin?.origin);
      }
    }
    response.set("Cache-Control", "no-store");
    response.json(report);
  });

  if (provider) app.post(forgeRoute, async (_request, response) => {
    try {
      const assessment = await provider.infer(response.locals.facts, () => {
        if (!allowControl(response)) return false;
        if (ledger.reserveBudget("forge-provider-calls", 1n, provider.dailyLimit)) return true;
        response.status(429).json({ error: "Forge reached its daily inference limit" });
        return false;
      });
      if (assessment) response.json(assessment);
    } catch {
      response.status(502).json({ error: "Forge could not produce an assessment" });
    }
  });

  if (forge && payTo) app.post(decisionRoute, async (request, response) => {
    const report = await getTokenReport(request.body.tokenId, dependencies.mirrorFetch);
    if (!allowControl(response)) return;
    if (!ledger.reserveBudget("quant-inference-tinybar", forge.cap, forge.dailyLimit)) {
      response.status(429).json({ error: "Quant reached its daily inference limit" });
      return;
    }
    try {
      const { response: inference, settlement, amountTinybar } = await forge.pay(forge.url, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(factsFromReport(report)),
      });
      ledger.record({
        transaction: settlement.transaction, from: payTo, to: forge.supplier, amountTinybar, kind: "cost",
      });
      const assessment = parseSignal(await inference.json());
      const now = Math.floor(Date.now() / 1000);
      const closes = forecastEnabled ? await hbarCloses(now, dependencies.marketFetch).catch(() => undefined) : undefined;
      const forecast = closes && makeForecast(closes, now);
      const context = decisionRequest?.getStore();
      if (context && forecast) context.forecast = forecast;
      response.json({ report, assessment, inferenceTransaction: settlement.transaction,
        ...(forecast ? { forecast: { ...forecast, source: marketSource } } : {}),
      });
    } catch (error) {
      if (error instanceof PaidRequestError && (error.status === 429 || error.status === 503)) {
        const message = error.status === 429 ? "Forge reached its daily inference limit" : "Forge is paused or awaiting control state";
        response.status(error.status).json({ error: message });
        return;
      }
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
  let poll: Promise<void> | undefined;
  function refreshControl() {
    if (!control) return;
    poll ??= control.poll().catch(() => undefined).finally(() => { poll = undefined; });
  }
  const controlTimer = control ? setInterval(refreshControl, 3000) : undefined;
  controlTimer?.unref();
  refreshControl();
  return {
    app, reconcile, paid: Boolean(payTo),
    ledgerEntries: ledger.reportEntries,
    spendingAllowed: () => !control?.status().paused,
    close() {
      clearInterval(controlTimer);
      if (selector !== ledger) selector.close();
      ledger.close();
    },
  };
}
