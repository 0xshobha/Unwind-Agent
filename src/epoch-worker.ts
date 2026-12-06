import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { openLedger } from "./ledger.ts";
import { epochSeconds } from "./selector.ts";
import { treasuryDryRun } from "./treasury-policy.ts";

const execute = promisify(execFile);
type EpochStore = Pick<ReturnType<typeof openLedger>, "epoch" | "epochPublications" | "reserveBudget">;
type LifecycleStore = Pick<ReturnType<typeof openLedger>, "birthPublications" | "bootstrapPublications" | "retirementPublications">;
type TreasuryStore = Pick<ReturnType<typeof openLedger>,
  "reconcile" | "pendingTreasurySwaps" | "hasTreasuryAdviceWork" | "treasuryPublications" | "marketPublications">;

export async function publishLifecycle(
  state: LifecycleStore, topic: string, publish: (kind: "birth" | "bootstrap" | "retirement") => Promise<void>,
) {
  try {
    if (state.birthPublications.next(topic)) await publish("birth");
  } finally {
    try {
      if (state.bootstrapPublications.next(topic)) await publish("bootstrap");
    } finally {
      if (state.retirementPublications.next(topic)) await publish("retirement");
    }
  }
}

export async function publishTreasuryAudit(
  treasury: TreasuryStore, topic: string, command: (script: string, args: string[]) => Promise<void>,
) {
  try {
    await treasury.reconcile();
    if (treasury.pendingTreasurySwaps().length || treasury.hasTreasuryAdviceWork()) await command("./treasury.js", ["--reconcile"]);
  } finally {
    try {
      if (treasury.treasuryPublications.next(topic)) await command("./hcs.js", ["treasury"]);
    } finally {
      if (treasury.marketPublications.next(topic)) await command("./hcs.js", ["market"]);
    }
  }
}

export async function runEpochCycle(state: EpochStore, fleet: string, environment: NodeJS.ProcessEnv,
  command: (script: string, args: string[]) => Promise<void>, now = new Date(), spendingAllowed = () => true) {
  const seconds = Math.floor(now.getTime() / 1000);
  const epoch = Math.floor(seconds / epochSeconds) - 1;
  const ready = seconds % epochSeconds >= 60;
  const topic = environment.CLADE_GENEALOGY_TOPIC;
  try {
    if (ready && !state.epoch(epoch)) await command("./run-selector.js", [fleet]);
  } finally {
    if (topic && state.epochPublications.next(topic)) await command("./hcs.js", ["epoch"]);
  }
  if (!ready || !state.epoch(epoch)) return;
  const amount = environment.CLADE_TREASURY_AUTO_AMOUNT_TINYBAR;
  const owner = environment.CLADE_TREASURY_ADDRESS;
  if (!amount || !owner) return;
  const dryRun = treasuryDryRun(environment.CLADE_TREASURY_DRY_RUN);
  const attempt = dryRun ? `treasury-simulation:${epoch}` : `treasury-epoch:${epoch}`;
  if ((dryRun || spendingAllowed()) && state.reserveBudget(attempt, 1n, 1n, now)) {
    // Reserve before invoking the command so a timeout or restart cannot repeat it.
    await command("./treasury.js", [amount, dryRun ? "--simulate" : "--send", owner]);
  }
}

export function startEpochWorker(fleet: string, selectorPath: string, environment: NodeJS.ProcessEnv, spendingAllowed?: () => boolean) {
  const state = openLedger(selectorPath, new Set(), new Set());
  const auditTopic = environment.CLADE_TREASURY_AUDIT_TOPIC;
  const treasury = auditTopic && environment.CLADE_LEDGER_PATH
    ? openLedger(environment.CLADE_LEDGER_PATH, new Set(), new Set()) : undefined;
  // Every agent ledger in the roster: their verified payments are published to the HCS ledger topic.
  const ledgerTopic = environment.CLADE_HCS_TOPIC;
  const roster: { ledger?: string }[] = ledgerTopic ? JSON.parse(readFileSync(fleet, "utf8")) : [];
  const agentLedgers = [...new Set(roster.flatMap(({ ledger }) => ledger ? [resolve(dirname(fleet), ledger)] : []))]
    .map((path) => ({ path, ledger: openLedger(path, new Set(), new Set()) }));
  let running: Promise<void> | undefined;
  let stopping = false;
  async function command(script: string, args: string[], extra: NodeJS.ProcessEnv = {}) {
    if (stopping) return;
    const path = fileURLToPath(new URL(script, import.meta.url));
    const result = await execute(process.execPath, [path, ...args], {
      env: { ...environment, CLADE_SELECTOR_PATH: selectorPath, ...extra }, timeout: 90_000, maxBuffer: 64 * 1024,
    });
    if (result.stdout.trim()) console.log(result.stdout.trim());
  }

  function logFailure(stage: string, error: unknown) {
    const cause = error as { stdout?: string; stderr?: string; code?: string };
    if (cause.stdout?.trim()) console.log(cause.stdout.trim());
    const detail = cause.stderr?.trim().split("\n").at(-1) || cause.code || (error instanceof Error ? error.message : undefined);
    console.error(`Clade ${stage}: ${detail || "command did not complete"}`);
  }

  // One message per verified payment, oldest first, a few per tick so a backlog drains without long stalls.
  async function publishSettlements() {
    if (!ledgerTopic) return;
    for (const { path, ledger } of agentLedgers) {
      for (let sent = 0; sent < 5 && !stopping && ledger.settlementPublications.next(ledgerTopic); sent++) {
        await command("./hcs.js", ["settlement"], { CLADE_LEDGER_PATH: path });
      }
    }
  }

  function tick() {
    running ??= runEpochCycle(state, fleet, environment, command, new Date(), () => !stopping && (spendingAllowed?.() ?? true))
      .catch((error: unknown) => logFailure("epoch cycle", error))
      .then(async () => {
        if (state.pendingBirths().length) await command("./birth.js", ["--reconcile"]);
      })
      .catch((error: unknown) => logFailure("birth reconciliation", error))
      .then(async () => {
        if (environment.CLADE_GENEALOGY_TOPIC) {
          await publishLifecycle(state, environment.CLADE_GENEALOGY_TOPIC, (kind) => command("./hcs.js", [kind]));
        }
      })
      .catch((error: unknown) => logFailure("fleet genealogy", error))
      .then(async () => {
        if (!environment.CLADE_ENS_PRICE_DELEGATES) return;
        await command("./ens-price.js", spendingAllowed?.() === false ? ["--auto", "--observe"] : ["--auto"]);
      })
      .catch((error: unknown) => logFailure("ENS pricing", error))
      .then(async () => {
        if (!stopping && treasury && auditTopic) await publishTreasuryAudit(treasury, auditTopic, command);
      })
      .catch((error: unknown) => logFailure("treasury audit", error))
      .then(publishSettlements)
      .catch((error: unknown) => logFailure("settlement ledger", error))
      .finally(() => { running = undefined; });
  }

  tick();
  const timer = setInterval(tick, 30_000);
  return async () => {
    stopping = true;
    clearInterval(timer);
    await running;
    state.close();
    treasury?.close();
    for (const { ledger } of agentLedgers) ledger.close();
  };
}
