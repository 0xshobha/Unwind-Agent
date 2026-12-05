import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { readFile } from "node:fs/promises";
import { openLedger, parseAccountList } from "./ledger.ts";
import { liveBalanceForClosedEpoch, selectEpoch, epochSeconds, inferencePriceFloor, type AgentEconomics } from "./selector.ts";
import { isEntityId } from "./token-report.ts";

type FleetMember = { label: string; account: string; price: string; min: string; max: string; ledger?: string; inferenceCapTinybar?: string };

function parseFleet(value: unknown): FleetMember[] {
  if (!Array.isArray(value) || value.length < 2 || value.length > 32) throw new Error("Configure 2 to 32 agents");
  const used = new Set<string>();
  return value.map((item: unknown) => {
    if (typeof item !== "object" || item === null) throw new Error("Invalid fleet member");
    const row = item as Record<string, unknown>;
    const { label, account, price, min, max, ledger, inferenceCapTinybar } = row;
    if (typeof label !== "string" || !/^[a-z][a-z0-9-]{0,30}$/.test(label) ||
        typeof account !== "string" || !isEntityId(account) || account === "0.0.0" || used.has(account) ||
        typeof price !== "string" || typeof min !== "string" || typeof max !== "string" ||
        ![price, min, max].every((value) => /^[1-9]\d{0,17}$/.test(value)) ||
        BigInt(min) > BigInt(price) || BigInt(price) > BigInt(max) ||
        (inferenceCapTinybar !== undefined && (typeof inferenceCapTinybar !== "string" ||
          !/^[1-9]\d{0,17}$/.test(inferenceCapTinybar) || inferencePriceFloor(BigInt(inferenceCapTinybar)) > BigInt(price))) ||
        (ledger !== undefined && (typeof ledger !== "string" || !ledger.trim() || ledger === ":memory:"))) throw new Error("Invalid fleet account, label or price bounds");
    used.add(account);
    return { label, account, price, min, max, ledger, inferenceCapTinybar };
  });
}

async function balance(account: string, close: number) {
  const response = await fetch(`https://testnet.mirrornode.hedera.com/api/v1/accounts/${account}`, {
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error(`Mirror Node balance unavailable for ${account}`);
  return liveBalanceForClosedEpoch(await response.json(), account, close);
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
    const receipts = new Map<string, ReturnType<typeof selector.settledInWindow>>();
    for (const path of paths) {
      const agentLedger = openLedger(path, team, independent);
      try {
        receipts.set(path, agentLedger.settledInWindow(epoch * epochSeconds, close));
      } finally {
        agentLedger.close();
      }
    }
    const participating = members.filter(({ account }) => !selector.retirement(account));
    const fleet = (await Promise.all(participating.map(async (member): Promise<AgentEconomics | undefined> => {
      const liveBalance = await balance(member.account, close);
      if (liveBalance === undefined) return;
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
        label: member.label, account: member.account, status: prior?.action === "pause" ? "paused" : "active",
        price: BigInt(prior?.nextPriceTinybar ?? member.price),
        minimumPrice: minimum > floor ? minimum : floor, maximumPrice: maximum,
        revenue: sum(sales), costs: sum(costs), externalOrders: sales.length, balance: liveBalance,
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
