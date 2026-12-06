import { once } from "node:events";
import { readFile, realpath, readdir, stat, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { PrivateKey } from "@hiero-ledger/sdk";
import { createCladeService } from "./app.ts";
import { additionalQuants, hostedPublicOrigin, isAdditionalQuantLabel } from "./fleet-config.ts";
import { openLedger, parseAccountList, type LedgerEntries } from "./ledger.ts";
import { startEpochWorker } from "./epoch-worker.ts";
import { ensPriceDelegates } from "./ens-price.ts";
import { isEntityId } from "./token-report.ts";
import { treasuryDryRun } from "./treasury-policy.ts";

async function verifyQuantKey(id: string, key: PrivateKey) {
  const wallet = key.publicKey.toEvmAddress().replace(/^0x/i, "");
  const response = await fetch(`https://testnet.mirrornode.hedera.com/api/v1/accounts/0x${wallet}`, { signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error("Could not verify a Quant payment key on Hedera testnet");
  const account = await response.json();
  if (account.account !== id || account.deleted !== false) throw new Error("Configured Quant key does not match the active testnet account");
}

async function run() {
  const [argument, extra] = process.argv.slice(2);
  const hosted = argument === "--hosted";
  const input = hosted ? process.env.CLADE_DATA_DIR : argument;
  if (!input || !isAbsolute(input) || extra) throw new Error("Usage: pnpm rehearsal <absolute private setup directory>");
  const publicOrigin = hosted ? hostedPublicOrigin(process.env) : process.env.CLADE_PUBLIC_ORIGIN;
  const directory = await realpath(input);
  const fromRepo = relative(fileURLToPath(new URL("../", import.meta.url)), directory);
  if (fromRepo !== ".." && !fromRepo.startsWith(`..${sep}`)) {
    throw new Error("Use a private setup directory outside the repository");
  }
  const bootstrap = hosted ? {
    network: "testnet", payer: process.env.CLADE_HCS_OPERATOR,
    quant: { id: process.env.CLADE_QUANT_ACCOUNT }, forge: { id: process.env.CLADE_FORGE_ACCOUNT },
  } : JSON.parse(await readFile(join(directory, "bootstrap-result.json"), "utf8"));
  const { payer, quant, forge } = bootstrap;
  const parties: unknown[] = [payer, quant?.id, forge?.id];
  if (bootstrap.network !== "testnet" || new Set(parties).size !== 3 ||
      !parties.every((id) => typeof id === "string" && isEntityId(id) && id !== "0.0.0")) {
    throw new Error("Configure three distinct Hedera testnet accounts for Quant, Forge, and the HCS payer");
  }
  let privateKey = process.env.CLADE_QUANT_PRIVATE_KEY;
  if (!hosted) {
    const keyPath = join(directory, "testnet-quant.key");
    if ((await stat(keyPath)).mode & 0o077) throw new Error("Use mode 600 for testnet-quant.key");
    privateKey = (await readFile(keyPath, "utf8")).trim();
  }
  if (!privateKey) throw new Error("Configure the Quant testnet signing key");
  const key = PrivateKey.fromStringECDSA(privateKey);
  const wallet = key.publicKey.toEvmAddress().replace(/^0x/i, "");
  if (!hosted && (typeof quant.wallet !== "string" || quant.wallet.toLowerCase() !== `0x${wallet.toLowerCase()}`)) {
    throw new Error("The Quant key must match the bootstrapped Hedera wallet");
  }
  if (hosted) {
    await verifyQuantKey(quant.id, key);
    if (!process.env.CLADE_GENEALOGY_TOPIC || !process.env.CLADE_HCS_OPERATOR_KEY || !process.env.CLADE_HCS_MAX_FEE_TINYBAR) {
      throw new Error("Configure the genealogy topic, HCS signer and HCS fee cap");
    }
    if (process.env.CLADE_ENS_PRICE_DELEGATES) {
      ensPriceDelegates(process.env.CLADE_ENS_PRICE_DELEGATES);
      const fee = process.env.CLADE_ENS_PRICE_MAX_FEE_WEI ?? "";
      if (!process.env.CLADE_ENS_ROOT || !process.env.CLADE_SEPOLIA_RPC ||
          !process.env.CLADE_TREASURY_AUDIT_TOPIC || !/^[1-9]\d{0,17}$/.test(fee)) {
        throw new Error("Configure the ENS namespace, Sepolia RPC, price fee cap and market audit topic");
      }
    }
    const dryRun = treasuryDryRun(process.env.CLADE_TREASURY_DRY_RUN);
    const treasury = ["CLADE_TREASURY_AUTO_AMOUNT_TINYBAR", "CLADE_TREASURY_ADDRESS",
      "CLADE_TREASURY_RESERVE_TINYBAR", "CLADE_TREASURY_MAX_FEE_TINYBAR", "CLADE_TREASURY_MIN_SAUCE_ATOMIC",
      "CLADE_TREASURY_MAX_NOTIONAL_TINYBAR"];
    if (treasury.some((name) => process.env[name]) && !treasury.every((name) => process.env[name])) {
      throw new Error("Configure the treasury address, automated amount, reserve, fee cap, output floor and notional cap together");
    }
    if (process.env.CLADE_TREASURY_AUTO_AMOUNT_TINYBAR && !dryRun && ![
      "CLADE_TREASURY_PRIVATE_KEY", "CLADE_TREASURY_ADVISERS", "CLADE_TREASURY_HEDERA_ACCOUNT",
      "CLADE_TREASURY_ADVICE_MAX_TINYBAR", "CLADE_TREASURY_AUDIT_TOPIC",
    ].every((name) => process.env[name])) {
      throw new Error("Automated swaps require a testnet signer, adviser roster, budget, treasury account, and audit topic");
    }
  }
  const endpoint = process.env.CLADE_LLM_ENDPOINT;
  const model = process.env.CLADE_LLM_MODEL;
  if (!endpoint || !model) throw new Error("Set CLADE_LLM_ENDPOINT and CLADE_LLM_MODEL before starting the rehearsal");
  const calls = process.env.CLADE_LLM_DAILY_CALL_LIMIT ?? "3";
  if (!/^[1-9]\d?$/.test(calls)) throw new Error("Set a rehearsal daily call limit between 1 and 99");
  const quantPort = Number((hosted ? process.env.PORT : process.env.CLADE_REHEARSAL_PORT) ?? "4021");
  if (!Number.isInteger(quantPort) || quantPort < 1024 || quantPort >= 65535) throw new Error("Choose a rehearsal port from 1024 to 65534");
  const forgePort = quantPort + 1;
  const url = (port: number) => `http://127.0.0.1:${port}`;
  const loopbackOrigin = new URL(url(quantPort));
  const cap = 1_000_000n;
  const additionalApps = new Map<string, Awaited<ReturnType<typeof createCladeService>>["app"]>();
  const selectorPath = join(directory, "selector.sqlite");
  const { additions, retired } = (() => {
    if (!hosted) return { additions: [], retired: [] };
    const selector = openLedger(selectorPath, new Set(), new Set());
    try {
      return {
        additions: additionalQuants(
          process.env.CLADE_ADDITIONAL_QUANTS, new Set([payer, quant.id, forge.id]), selector.hostedQuantBirthPrice,
        ),
        retired: selector.retiredAccounts(),
      };
    } finally {
      selector.close();
    }
  })();
  const retiredLabels = new Set(retired.map(({ label }) => label));
  const retiredAccounts = new Set(retired.map(({ account }) => account));
  if (additions.some(({ label, account }) => retiredLabels.has(label) || retiredAccounts.has(account))) {
    throw new Error("Remove retired Quants from the live roster and use fresh labels for their replacements");
  }
  const team = parseAccountList([...parties, ...additions.map(({ account }) => account), ...retiredAccounts,
    ...parseAccountList(process.env.CLADE_TEAM_ACCOUNTS)].join(","));
  const standby = hosted && process.env.CLADE_EPOCH_WORKER === "off";
  const shared = {
    CLADE_TEAM_ACCOUNTS: [...team].join(","),
    CLADE_INDEPENDENT_ACCOUNTS: process.env.CLADE_INDEPENDENT_ACCOUNTS,
    CLADE_SELECTOR_PATH: selectorPath,
    CLADE_SELECTOR_ENFORCE: "1",
    CLADE_PUBLIC_ORIGIN: publicOrigin,
    CLADE_GENEALOGY_TOPIC: process.env.CLADE_GENEALOGY_TOPIC,
    CLADE_HCS_TOPIC: process.env.CLADE_HCS_TOPIC,
    CLADE_CONTROL_TOPIC: process.env.CLADE_CONTROL_TOPIC,
    CLADE_CONTROL_OPERATOR: process.env.CLADE_CONTROL_OPERATOR,
    CLADE_WEB_ORIGIN: process.env.CLADE_WEB_ORIGIN,
    CLADE_EPOCH_WORKER: standby ? "off" : undefined,
  };

  const close: Array<() => Promise<void>> = [];
  const marketLedgerPath = join(directory, "treasury.sqlite");
  const auditTopic = hosted ? process.env.CLADE_TREASURY_AUDIT_TOPIC : undefined;
  if (auditTopic && (!isEntityId(auditTopic) || auditTopic === "0.0.0")) throw new Error("Set a Hedera testnet audit topic");
  const auditLedger = auditTopic ? openLedger(marketLedgerPath, new Set(), new Set()) : undefined;
  if (auditLedger) close.push(async () => auditLedger.close());
  const treasuryAudit = auditTopic && auditLedger ? () => auditLedger.publishedTreasuryDecisions(auditTopic) : undefined;
  const reconcile: Array<() => Promise<void>> = [];
  const fleetLedgers: LedgerEntries[] = [];
  let frontDoor: Server | undefined;
  let shuttingDown = false;
  function drain(server: Server) {
    return server.listening ? new Promise<void>((resolve) => server.close(() => resolve())) : Promise.resolve();
  }
  async function serve(port: number, options: NodeJS.ProcessEnv, host = "127.0.0.1", primary = false) {
    const service = await createCladeService({ ...shared, ...options }, {
      loopbackOrigin, ...(primary ? { additionalQuants: additionalApps, fleetLedgers, treasuryAudit } : {}),
    });
    const server = createServer((request, response) => {
      if (!primary || !shuttingDown) {
        service.app(request, response);
        return;
      }
      response.writeHead(503, { Connection: "close", "Retry-After": "5" });
      response.end();
    });
    if (primary) frontDoor = server;
    close.push(async () => {
      try { await drain(server); } finally { service.close(); }
    });
    await once(server.listen(port, host), "listening");
    reconcile.push(service.reconcile);
    return service;
  }

  const quantOptions = {
    CLADE_FORGE_URL: `${url(forgePort)}/a/forge/assess`, CLADE_FORGE_ACCOUNT: forge.id,
    CLADE_HBAR_FORECAST: process.env.CLADE_HBAR_FORECAST,
    CLADE_FORGE_MAX_TINYBAR: String(cap), CLADE_FORGE_DAILY_TINYBAR: String(cap * BigInt(calls)),
  };
  try {
    if (retired.length) {
      const files = new Set(await readdir(directory));
      const independent = parseAccountList(process.env.CLADE_INDEPENDENT_ACCOUNTS);
      for (const label of retiredLabels) {
        const file = `${label}.sqlite`;
        if (!isAdditionalQuantLabel(label) || !files.has(file)) continue;
        const archive = openLedger(join(directory, file), team, independent);
        fleetLedgers.push(archive.reportEntries);
        close.push(async () => archive.close());
      }
    }
    const forgeService = await serve(forgePort, {
      CLADE_PAY_TO: forge.id, CLADE_PRICE_TINYBAR: String(cap), CLADE_LEDGER_PATH: join(directory, "forge.sqlite"),
      CLADE_LLM_ENDPOINT: endpoint, CLADE_LLM_MODEL: model, CLADE_LLM_API_KEY: process.env.CLADE_LLM_API_KEY,
      CLADE_LLM_DAILY_CALL_LIMIT: calls,
      CLADE_LLM_FALLBACK_ENDPOINT: process.env.CLADE_LLM_FALLBACK_ENDPOINT,
      CLADE_LLM_FALLBACK_MODEL: process.env.CLADE_LLM_FALLBACK_MODEL,
      CLADE_LLM_FALLBACK_API_KEY: process.env.CLADE_LLM_FALLBACK_API_KEY,
    });
    fleetLedgers.push(forgeService.ledgerEntries);
    for (const agent of additions) {
      let agentKey: PrivateKey;
      try { agentKey = PrivateKey.fromStringECDSA(agent.privateKey); } catch {
        throw new Error(`Invalid testnet signing key for ${agent.label}`);
      }
      await verifyQuantKey(agent.account, agentKey);
      const service = await createCladeService({
        ...shared, ...quantOptions,
        CLADE_QUANT_LABEL: agent.label, CLADE_PAY_TO: agent.account, CLADE_PRICE_TINYBAR: agent.priceTinybar,
        CLADE_QUANT_PRIVATE_KEY: agentKey.toStringDer(), CLADE_LEDGER_PATH: join(directory, `${agent.label}.sqlite`),
      }, { loopbackOrigin });
      additionalApps.set(agent.label, service.app);
      fleetLedgers.push(service.ledgerEntries);
      close.push(async () => service.close());
      reconcile.push(service.reconcile);
    }
    const quantService = await serve(quantPort, {
      CLADE_PAY_TO: quant.id, CLADE_PRICE_TINYBAR: "5000000", CLADE_LEDGER_PATH: join(directory, "quant.sqlite"),
      ...quantOptions,
      CLADE_QUANT_PRIVATE_KEY: key.toStringDer(), CLADE_FORGE_PUBLIC: "1",
      CLADE_WALLETCONNECT_PROJECT_ID: process.env.CLADE_WALLETCONNECT_PROJECT_ID,
    }, hosted ? process.env.HOST ?? "0.0.0.0" : undefined, true);
    let stopWorker: (() => Promise<void>) | undefined;
    // CLADE_EPOCH_WORKER=off runs a standby copy (for example the free Render service) that serves the same agents
    // but never closes epochs, publishes to HCS, births, retires or swaps, so two hosts cannot act twice.
    if (standby) console.log(JSON.stringify({ epochWorker: "off (standby host)" }));
    if (hosted && !standby) {
      const roster = join(directory, "hosted-fleet.json");
      await writeFile(roster, JSON.stringify([
        { label: "quant", role: "quant", account: quant.id, price: "5000000", min: "4500000", max: "20000000", ledger: "quant.sqlite", inferenceCapTinybar: String(cap) },
        { label: "forge", role: "forge", account: forge.id, price: String(cap), min: "900000", max: "4000000", ledger: "forge.sqlite" },
        ...additions.map(({ label, account, priceTinybar }) => ({
          label, role: "quant", account, price: priceTinybar, min: "4500000",
          max: "20000000", ledger: `${label}.sqlite`, inferenceCapTinybar: String(cap),
        })),
      ]), { mode: 0o600 });
      stopWorker = startEpochWorker(roster, shared.CLADE_SELECTOR_PATH, {
        ...process.env, ...shared, CLADE_LEDGER_PATH: marketLedgerPath, CLADE_MARKET_LEDGER_PATH: marketLedgerPath,
      }, quantService.spendingAllowed);
    }
    let reconciliation: Promise<void[]> | undefined;
    const refresh = () => {
      reconciliation ??= Promise.all(reconcile.map((callback) => callback())).finally(() => { reconciliation = undefined; });
    };
    refresh();
    const timer = setInterval(refresh, 7000);
    console.log(JSON.stringify({ network: "hedera:testnet", quant: url(quantPort), forge: url(forgePort), maxDailyInferenceCalls: Number(calls) }));
    try {
      await new Promise<void>((resolve) => {
        const shutdown = () => {
          shuttingDown = true;
          resolve();
        };
        process.on("SIGINT", shutdown);
        process.on("SIGTERM", shutdown);
      });
    } finally {
      clearInterval(timer);
      // Quant's in-flight requests still need the private Forge listener and the open ledgers.
      await Promise.all([frontDoor && drain(frontDoor), reconciliation, stopWorker?.()]);
    }
  } finally {
    for (const stop of close.reverse()) await stop();
  }
}

try {
  await run();
} catch (error) {
  console.error(error instanceof Error ? error.message : "Could not start the testnet rehearsal");
  process.exitCode = 1;
}
