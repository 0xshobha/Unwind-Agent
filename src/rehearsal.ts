import { once } from "node:events";
import { readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { PrivateKey } from "@hiero-ledger/sdk";
import { createCladeService } from "./app.ts";
import { isEntityId } from "./token-report.ts";

async function run() {
  const [input, extra] = process.argv.slice(2);
  if (!input || !isAbsolute(input) || extra) throw new Error("Usage: pnpm rehearsal <absolute private setup directory>");
  const directory = await realpath(input);
  const fromRepo = relative(fileURLToPath(new URL("../", import.meta.url)), directory);
  if (fromRepo !== ".." && !fromRepo.startsWith(`..${sep}`)) {
    throw new Error("Use a private setup directory outside the repository");
  }
  const bootstrap = JSON.parse(await readFile(join(directory, "bootstrap-result.json"), "utf8"));
  const { payer, quant, forge } = bootstrap;
  const parties: unknown[] = [payer, quant?.id, forge?.id];
  if (bootstrap.network !== "testnet" || new Set(parties).size !== 3 ||
      !parties.every((id) => typeof id === "string" && isEntityId(id) && id !== "0.0.0")) {
    throw new Error("The bootstrap result must identify the three distinct Hedera testnet accounts");
  }
  const keyPath = join(directory, "testnet-quant.key");
  if ((await stat(keyPath)).mode & 0o077) throw new Error("Use mode 600 for testnet-quant.key");
  const key = PrivateKey.fromStringECDSA((await readFile(keyPath, "utf8")).trim());
  const wallet = key.publicKey.toEvmAddress().replace(/^0x/i, "");
  if (typeof quant.wallet !== "string" || quant.wallet.toLowerCase() !== `0x${wallet.toLowerCase()}`) {
    throw new Error("The Quant key must match the bootstrapped Hedera wallet");
  }
  const endpoint = process.env.CLADE_LLM_ENDPOINT;
  const model = process.env.CLADE_LLM_MODEL;
  if (!endpoint || !model) throw new Error("Set CLADE_LLM_ENDPOINT and CLADE_LLM_MODEL before starting the rehearsal");
  const calls = process.env.CLADE_LLM_DAILY_CALL_LIMIT ?? "3";
  if (!/^[1-9]\d?$/.test(calls)) throw new Error("Set a rehearsal daily call limit between 1 and 99");
  const quantPort = Number(process.env.CLADE_REHEARSAL_PORT ?? "4021");
  if (!Number.isInteger(quantPort) || quantPort < 1024 || quantPort >= 65535) throw new Error("Choose a rehearsal port from 1024 to 65534");
  const forgePort = quantPort + 1;
  const url = (port: number) => `http://127.0.0.1:${port}`;
  const cap = 1_000_000n;
  const shared = {
    CLADE_TEAM_ACCOUNTS: [parties.join(","), process.env.CLADE_TEAM_ACCOUNTS].filter(Boolean).join(","),
    CLADE_INDEPENDENT_ACCOUNTS: process.env.CLADE_INDEPENDENT_ACCOUNTS,
    CLADE_SELECTOR_PATH: join(directory, "selector.sqlite"),
    CLADE_SELECTOR_ENFORCE: "1",
    CLADE_GENEALOGY_TOPIC: process.env.CLADE_GENEALOGY_TOPIC,
  };

  const close: Array<() => Promise<void>> = [];
  const reconcile: Array<() => Promise<void>> = [];
  async function serve(port: number, options: NodeJS.ProcessEnv) {
    const service = await createCladeService({ ...shared, ...options });
    const server = service.app.listen(port, "127.0.0.1");
    close.push(async () => {
      try {
        if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
      } finally {
        service.close();
      }
    });
    await once(server, "listening");
    reconcile.push(service.reconcile);
  }

  try {
    await serve(forgePort, {
      CLADE_PAY_TO: forge.id, CLADE_PRICE_TINYBAR: String(cap), CLADE_LEDGER_PATH: join(directory, "forge.sqlite"),
      CLADE_LLM_ENDPOINT: endpoint, CLADE_LLM_MODEL: model, CLADE_LLM_API_KEY: process.env.CLADE_LLM_API_KEY,
      CLADE_LLM_DAILY_CALL_LIMIT: calls,
    });
    await serve(quantPort, {
      CLADE_PAY_TO: quant.id, CLADE_PRICE_TINYBAR: "5000000", CLADE_LEDGER_PATH: join(directory, "quant.sqlite"),
      CLADE_FORGE_URL: `${url(forgePort)}/a/forge/assess`, CLADE_FORGE_ACCOUNT: forge.id, CLADE_QUANT_PRIVATE_KEY: key.toStringDer(),
      CLADE_FORGE_MAX_TINYBAR: String(cap), CLADE_FORGE_DAILY_TINYBAR: String(cap * BigInt(calls)),
    });
    let reconciliation: Promise<void[]> | undefined;
    const refresh = () => {
      reconciliation ??= Promise.all(reconcile.map((callback) => callback())).finally(() => { reconciliation = undefined; });
    };
    refresh();
    const timer = setInterval(refresh, 7000);
    console.log(JSON.stringify({ network: "hedera:testnet", quant: url(quantPort), forge: url(forgePort), maxDailyInferenceCalls: Number(calls) }));
    try {
      await new Promise<void>((resolve) => {
        process.once("SIGINT", () => resolve());
        process.once("SIGTERM", () => resolve());
      });
    } finally {
      clearInterval(timer);
      await reconciliation;
    }
  } finally {
    await Promise.all(close.map((callback) => callback()));
  }
}

try {
  await run();
} catch (error) {
  console.error(error instanceof Error ? error.message : "Could not start the testnet rehearsal");
  process.exitCode = 1;
}
