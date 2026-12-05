import { readFile } from "node:fs/promises";
import { openLedger, parseAccountList } from "./ledger.ts";
import { selectEpoch, epochSeconds, type AgentEconomics } from "./selector.ts";
import { isEntityId } from "./token-report.ts";

type FleetMember = { label: string; account: string; price: string; min: string; max: string };

function parseFleet(value: unknown): FleetMember[] {
  if (!Array.isArray(value) || value.length < 2 || value.length > 32) throw new Error("Configure 2 to 32 agents");
  const used = new Set<string>();
  return value.map((item: unknown) => {
    if (typeof item !== "object" || item === null) throw new Error("Invalid fleet member");
    const row = item as Record<string, unknown>;
    const { label, account, price, min, max } = row;
    if (typeof label !== "string" || !/^[a-z][a-z0-9-]{0,30}$/.test(label) ||
        typeof account !== "string" || !isEntityId(account) || account === "0.0.0" || used.has(account) ||
        typeof price !== "string" || typeof min !== "string" || typeof max !== "string" ||
        ![price, min, max].every((value) => /^[1-9]\d{0,17}$/.test(value)) ||
        BigInt(min) > BigInt(price) || BigInt(price) > BigInt(max)) throw new Error("Invalid fleet account, label or price bounds");
    used.add(account);
    return { label, account, price, min, max };
  });
}

async function balance(account: string) {
  const response = await fetch(`https://testnet.mirrornode.hedera.com/api/v1/accounts/${account}`, {
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error(`Mirror Node balance unavailable for ${account}`);
  const item = await response.json();
  const amount = item?.balance?.balance;
  if (item.account !== account || item.deleted || !Number.isSafeInteger(amount) || amount < 0) {
    throw new Error(`Invalid Mirror Node balance for ${account}`);
  }
  return BigInt(amount);
}

async function run() {
  if (!process.argv[2]) throw new Error("Usage: pnpm select <fleet config file>");
  const members = parseFleet(JSON.parse(await readFile(process.argv[2], "utf8")));
  const team = parseAccountList(process.env.CLADE_TEAM_ACCOUNTS);
  for (const { account } of members) team.add(account);
  const independent = parseAccountList(process.env.CLADE_INDEPENDENT_ACCOUNTS);
  const ledger = openLedger(process.env.CLADE_LEDGER_PATH ?? "data/ledger.sqlite", team, independent);
  const epoch = Math.floor(Date.now() / 1000 / epochSeconds) - 1;
  try {
    const previous = ledger.latestEpoch();
    if (previous?.epoch === epoch) {
      console.log(JSON.stringify(previous, null, 2));
      return;
    }
    const rows = ledger.settledInWindow(epoch * epochSeconds, (epoch + 1) * epochSeconds);
    const fleet = await Promise.all(members.map(async (member): Promise<AgentEconomics> => {
      const prior = previous?.accounts.find(({ account }) => account === member.account);
      const sales = rows.filter((row) => row.kind === "revenue" && row.to === member.account && row.classification === "independent");
      const costs = rows.filter((row) => row.kind === "cost" && row.from === member.account);
      const sum = (items: typeof rows) => items.reduce((total, entry) => total + BigInt(entry.amountTinybar), 0n);
      return {
        label: member.label, account: member.account, status: prior?.action === "pause" ? "paused" : "active",
        price: BigInt(prior?.nextPriceTinybar ?? member.price),
        minimumPrice: BigInt(member.min), maximumPrice: BigInt(member.max),
        revenue: sum(sales), costs: sum(costs), externalOrders: sales.length, balance: await balance(member.account),
      };
    }));
    const decision = selectEpoch(epoch, fleet, previous);
    ledger.recordEpoch(decision);
    console.log(JSON.stringify(ledger.latestEpoch(), null, 2));
  } finally {
    ledger.close();
  }
}

try {
  await run();
} catch (error) {
  console.error(error instanceof Error ? error.message : "Selector failed");
  process.exitCode = 1;
}
