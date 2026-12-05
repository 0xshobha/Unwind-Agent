import { fileURLToPath } from "node:url";
import { HTTPFacilitatorClient, x402ResourceServer } from "@x402/core/server";
import { paymentMiddleware } from "@x402/express";
import { ExactHederaScheme } from "@x402/hedera/exact/server";
import express, { type ErrorRequestHandler } from "express";
import { openLedger } from "./ledger.ts";
import { getTokenReport, isEntityId, TokenReportError } from "./token-report.ts";

const port = Number(process.env.PORT ?? "4021");
const host = process.env.HOST ?? "127.0.0.1";
const payTo = process.env.CLADE_PAY_TO;
const priceTinybar = process.env.CLADE_PRICE_TINYBAR ?? "5000000";
const route = "/a/quant/tokens/:tokenId";

if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("PORT must be between 1 and 65535");
if (payTo !== undefined && (!isEntityId(payTo) || payTo === "0.0.0")) {
  throw new Error("CLADE_PAY_TO must be a Hedera testnet account ID");
}
if (!/^[1-9]\d{0,17}$/.test(priceTinybar)) throw new Error("CLADE_PRICE_TINYBAR must be a positive tinybar amount");

function accounts(value: string | undefined) {
  const ids = (value ?? "").split(",").map((id) => id.trim()).filter(Boolean);
  if (ids.some((id) => !isEntityId(id) || id === "0.0.0")) throw new Error("Invalid ledger account list");
  return new Set(ids);
}

const team = accounts(process.env.CLADE_TEAM_ACCOUNTS);
if (payTo) team.add(payTo);
const ledger = openLedger(process.env.CLADE_LEDGER_PATH ?? "data/ledger.sqlite", team, accounts(process.env.CLADE_INDEPENDENT_ACCOUNTS));
let reconciling = false;
async function reconcile() {
  if (reconciling) return;
  reconciling = true;
  try {
    await ledger.reconcile();
  } catch (error) {
    console.error("Ledger reconciliation failed:", error instanceof Error ? error.message : "unknown error");
  } finally {
    reconciling = false;
  }
}

const app = express();
app.disable("x-powered-by");
app.use((_request, response, next) => {
  response.set("Content-Security-Policy", "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
  response.set("X-Content-Type-Options", "nosniff");
  next();
});
app.use(express.static(fileURLToPath(new URL("../public/", import.meta.url))));

app.get("/health", (_request, response) => {
  response.json({ app: "clade", network: "hedera:testnet", payments: payTo ? "x402" : "disabled" });
});

app.get("/api/ledger", (_request, response) => {
  response.set("Cache-Control", "no-store");
  response.json(ledger.snapshot());
});

app.get(route, (request, response, next) => {
  if (!isEntityId(request.params.tokenId)) {
    response.status(400).json({ error: "Enter a Hedera token ID such as 0.0.1234" });
    return;
  }
  next();
});

if (payTo) {
  const facilitator = new HTTPFacilitatorClient({ url: "https://api.testnet.blocky402.com" });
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

  app.use(paymentMiddleware({
    "GET /a/quant/tokens/[tokenId]": {
      accepts: {
        scheme: "exact",
        network: "hedera:testnet",
        payTo,
        price: { asset: "0.0.0", amount: priceTinybar },
      },
      description: "A Hedera testnet token-control report with Mirror Node evidence",
      mimeType: "application/json",
    },
  }, server, undefined, undefined, false));
}

app.get(route, async (request, response) => {
  response.set("Cache-Control", "no-store");
  response.json(await getTokenReport(request.params.tokenId));
});

const handleError: ErrorRequestHandler = (error, _request, response, next) => {
  if (response.headersSent) return next(error);
  if (error instanceof TokenReportError) {
    response.status(error.status).json({ error: error.message });
    return;
  }
  console.error(error);
  response.status(500).json({ error: "Unexpected server error" });
};
app.use(handleError);

setInterval(() => void reconcile(), 7000).unref();
void reconcile();

app.listen(port, host, () => {
  console.log(`Clade listening on http://${host}:${port} (${payTo ? "Hedera testnet x402" : "free local mode"})`);
});
