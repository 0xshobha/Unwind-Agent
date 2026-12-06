import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { readFile } from "node:fs/promises";
import { openLedger, parseAccountList } from "./ledger.ts";
import { selectEpoch, epochSeconds, inferencePriceFloor, type AgentEconomics } from "./selector.ts";
import { gradeForecast, hbarCloses, skillFromBrier, type GradedForecast } from "./forecast.ts";
import { closedEpochBalance } from "./epoch-balances.ts";
import { mirrorReachedWatermark } from "./hedera-mirror.ts";
import { isEntityId } from "./token-report.ts";

type FleetMember = { label: string; role?: "quant" | "forge"; account: string; price: string; min: string; max: string; ledger?: string; inferenceCapTinybar?: string };

function parseFleet(value: unknown): FleetMember[] {
  if (!Array.isArray(value) || value.length < 2 || value.length > 32) throw new Error("Configure 2 to 32 agents");
  const used = new Set<string>();
  const labels = new Set<string>();
  return value.map((item: unknown) => {
    if (typeof item !== "object" || item === null) throw new Error("Invalid fleet member");
    const row = item as Record<string, unknown>;
    const { label, role, account, price, min, max, ledger, inferenceCapTinybar } = row;
    if (typeof label !== "string" || !/^[a-z][a-z0-9-]{0,30}$/.test(label) || labels.has(label) ||
        (role !== undefined && role !== "quant" && role !== "forge") ||
        typeof account !== "string" || !isEntityId(account) || account === "0.0.0" || used.has(account) ||
        typeof price !== "string" || typeof min !== "string" || typeof max !== "string" ||
        ![price, min, max].every((value) => /^[1-9]\d{0,17}$/.test(value)) ||
        BigInt(min) > BigInt(price) || BigInt(price) > BigInt(max) ||
        (inferenceCapTinybar !== undefined && (typeof inferenceCapTinybar !== "string" ||
          !/^[1-9]\d{0,17}$/.test(inferenceCapTinybar) || inferencePriceFloor(BigInt(inferenceCapTinybar)) > BigInt(price))) ||
        (ledger !== undefined && (typeof ledger !== "string" || !ledger.trim() || ledger === ":memory:"))) throw new Error("Invalid fleet account, label or price bounds");
    used.add(account);
    labels.add(label);
    return { label, role, account, price, min, max, ledger, inferenceCapTinybar };
  });
}

async function run() {
  const file = process.argv[2];
  if (!file) throw new Error("Usage: pnpm select <fleet config file>");
  const fleetPath = resolve(file);
  const members = parseFleet(JSON.parse(await readFile(fleetPath, "utf8")));
  const team = parseAccountList(process.env.CLADE_TEAM_ACCOUNTS);
  for (const { account } of members) team.add(account);
  const independent = parseAccountList(process.env.CLADE_INDEPENDENT_ACCOUNTS);
  const fallback = resolve(process.env.CLADE_LEDGER_PATH ?? "data/ledger.sqlite");
  const sources = new Map(members.map((member) => [
    member.account,
    member.ledger ? resolve(dirname(fleetPath), member.ledger) : fallback,
  ]));
  const paths = new Set(sources.values());
  for (const path of paths) {
    if (!existsSync(path)) throw new Error(`Agent ledger does not exist: ${path}`);
  }
  const selector = openLedger(process.env.CLADE_SELECTOR_PATH ?? fallback, team, independent);
  const epoch = Math.floor(Date.now() / 1000 / epochSeconds) - 1;
  const close = (epoch + 1) * epochSeconds;
  try {
    const previous = selector.latestEpoch();
    if (previous?.epoch === epoch) {
      console.log(JSON.stringify(previous, null, 2));
      return;
    }
    if (!await mirrorReachedWatermark(close)) throw new Error(`Mirror Node has not indexed past epoch ${epoch} close`);
    const participating = members.filter(({ account }) => !selector.retirement(account));
    const receipts = new Map<string, ReturnType<typeof selector.settledInWindow>>();
    const skill = new Map<string, { skill: number | null; gradedForecasts: number; forecastEvidence?: GradedForecast }>();
    let prices: ReturnType<typeof hbarCloses> | undefined;
    for (const path of paths) {
      const accounts = new Set(participating.filter(({ account }) => sources.get(account) === path).map(({ account }) => account));
      if (!accounts.size) continue;
      const agentLedger = openLedger(path, team, independent);
      try {
        const start = epoch * epochSeconds;
        const pending = await agentLedger.reconcileEpoch(start, close, accounts);
        if (pending.length) throw new Error(`Epoch ${epoch} is waiting for ${pending.length} payment(s) on Mirror Node, including ${pending[0]}`);
        receipts.set(path, agentLedger.settledInWindow(start, close));
        const ungraded = agentLedger.ungradedForecasts(close);
        if (ungraded.length) {
          prices ??= hbarCloses(close);
          const candles = await prices;
          for (const { account, forecast } of ungraded) {
            const observed = candles.get(forecast.targetAt);
            if (observed !== undefined) agentLedger.gradeForecast(account, forecast.targetAt, observed, gradeForecast(forecast, observed));
          }
        }
        for (const account of accounts) {
          const track = agentLedger.forecastRecord(account, close);
          skill.set(account, {
            skill: skillFromBrier(track.brier), gradedForecasts: track.count, forecastEvidence: agentLedger.forecastEvidence(account, close),
          });
        }
      } finally {
        agentLedger.close();
      }
    }
    const fleet = (await Promise.all(participating.map(async (member): Promise<AgentEconomics | undefined> => {
      const snapshot = await closedEpochBalance(member.account, close);
      if (!snapshot) return;
      const rows = receipts.get(sources.get(member.account) ?? fallback) ?? [];
      const prior = previous?.accounts.find(({ account }) => account === member.account);
      const sales = rows.filter((row) => row.kind === "revenue" && row.to === member.account && row.classification === "independent");
      const costs = rows.filter((row) => row.kind === "cost" && row.from === member.account);
      const sum = (items: typeof rows) => items.reduce((total, entry) => total + BigInt(entry.amountTinybar), 0n);
      const maxInput = costs.reduce((largest, entry) => {
        const amount = BigInt(entry.amountTinybar);
        return amount > largest ? amount : largest;
      }, BigInt(member.inferenceCapTinybar ?? "0"));
      const floor = inferencePriceFloor(maxInput);
      const minimum = BigInt(member.min);
      const maximum = BigInt(member.max);
      if (floor > maximum) throw new Error(`The inference margin exceeds the configured maximum price for ${member.label}`);
      return {
        ...skill.get(member.account), label: member.label, role: member.role, account: member.account, status: prior?.action === "pause" ? "paused" : "active",
        price: BigInt(prior?.nextPriceTinybar ?? member.price),
        minimumPrice: minimum > floor ? minimum : floor, maximumPrice: maximum,
        revenue: sum(sales), costs: sum(costs), externalOrders: sales.length, ...snapshot,
      };
    }))).filter((agent) => agent !== undefined);
    if (fleet.length < 2) {
      throw new Error(`Epoch ${epoch} closed before at least two configured agents were eligible. Next epoch closes at ${new Date((close + epochSeconds) * 1000).toISOString()}`);
    }
    const decision = selectEpoch(epoch, fleet, previous);
    selector.recordEpoch(decision);
    console.log(JSON.stringify(selector.latestEpoch(), null, 2));
  } finally {
    selector.close();
  }
}

try {
  await run();
} catch (error) {
  console.error(error instanceof Error ? error.message : "Selector failed");
  process.exitCode = 1;
}
