import { birthFeeCap } from "./birth-policy.ts";
import { fitness, type GradedForecast } from "./forecast.ts";
import type { EpochDecision } from "./contracts.ts";

export const epochSeconds = 3 * 60 * 60;

export function inferencePriceFloor(cost: bigint) {
  return (3n * cost + 1n) / 2n;
}

export type AgentEconomics = {
  label: string;
  account: string;
  role?: "quant" | "forge";
  price: bigint;
  minimumPrice: bigint;
  maximumPrice: bigint;
  balance: bigint;
  balanceSnapshotTimestamp?: string;
  revenue: bigint;
  costs: bigint;
  externalOrders: number;
  skill?: number | null;
  gradedForecasts?: number;
  forecastEvidence?: GradedForecast;
  status: "active" | "paused";
};

export function fleetRole(agent: { role?: "quant" | "forge"; label: string }) {
  return agent.role ?? (agent.label === "forge" ? "forge" : "quant");
}

export function selectEpoch(
  epoch: number, agents: AgentEconomics[], previous?: EpochDecision, seed = 400_000_000n,
): EpochDecision {
  const profit = (agent: AgentEconomics) => agent.revenue - agent.costs;
  const rank = agents.filter((agent) => agent.status === "active" && fleetRole(agent) === "quant").sort((a, b) => {
    const difference = fitness(profit(b), b.skill) - fitness(profit(a), a.skill);
    return difference === 0n ? a.account.localeCompare(b.account) : difference > 0n ? 1 : -1;
  });
  const previousAccounts = previous?.epoch === epoch - 1 ? previous.accounts : [];
  const previousWeakest = (previousAccounts ?? []).filter((agent) => agent.census === "active" && fleetRole(agent) === "quant").sort((a, b) => {
    const difference = fitness(BigInt(a.revenueTinybar) - BigInt(a.costTinybar), a.skill) -
      fitness(BigInt(b.revenueTinybar) - BigInt(b.costTinybar), b.skill);
    return difference === 0n ? b.account.localeCompare(a.account) : difference > 0n ? 1 : -1;
  })[0];
  const atRisk = new Map<string, string>();
  for (const agent of rank) {
    const earlier = previousAccounts?.find(({ account }) => account === agent.account);
    if (agent.costs > 0n && agent.balance < agent.costs * 2n) {
      atRisk.set(agent.account, "Runway is below two epochs of observed costs");
    } else if (agent.externalOrders === 0 && earlier?.externalOrders === 0) {
      atRisk.set(agent.account, "No verified outside orders for two consecutive epochs");
    } else if (rank.at(-1)?.account === agent.account && previousWeakest?.account === agent.account) {
      atRisk.set(agent.account, "Lowest operating fitness for two consecutive epochs");
    }
  }
  const paused = new Set(rank.slice().reverse().filter(({ account }) => atRisk.has(account))
    .slice(0, Math.max(0, rank.length - 2)).map(({ account }) => account));
  const birthCost = seed + birthFeeCap;
  const eligible = rank.find((agent) =>
    !paused.has(agent.account) && profit(agent) >= birthCost && agent.balance >= birthCost + agent.costs * 2n
  );

  return {
    epoch,
    accounts: agents.map((agent) => {
      const pause = agent.status === "paused" || paused.has(agent.account);
      let next = agent.price;
      const candidate = agent.externalOrders >= 3 ? (agent.price * 11n + 9n) / 10n : agent.price * 9n / 10n;
      if (!pause && (agent.externalOrders === 0 || agent.externalOrders >= 3)) {
        next = candidate;
      }
      next = keepPriceInBounds(next, agent);
      return {
        skill: agent.skill ?? null,
        gradedForecasts: agent.gradedForecasts ?? 0,
        ...(agent.forecastEvidence ? { forecastEvidence: agent.forecastEvidence } : {}),
        fitnessTinybar: String(fitness(profit(agent), agent.skill) / 1_000_000n),
        label: agent.label,
        role: fleetRole(agent),
        account: agent.account,
        action: pause ? "pause" : "keep",
        census: agent.status,
        reason: agent.status === "paused" ? "Already paused" : paused.has(agent.account)
          ? atRisk.get(agent.account) ?? "Paused by epoch policy" : "Eligible to continue",
        nextPriceTinybar: String(next),
        revenueTinybar: String(agent.revenue),
        costTinybar: String(agent.costs),
        balanceTinybar: String(agent.balance),
        ...(agent.balanceSnapshotTimestamp ? { balanceSnapshotTimestamp: agent.balanceSnapshotTimestamp } : {}),
        externalOrders: agent.externalOrders,
      };
    }),
    childCandidate: eligible ? {
      parent: eligible.account,
      priceTinybar: String(keepPriceInBounds(eligible.price - 1n, eligible)),
      seedTinybar: String(seed),
    } : null,
  };
}

function keepPriceInBounds(price: bigint, agent: AgentEconomics) {
  return price > agent.maximumPrice ? agent.maximumPrice : price < agent.minimumPrice ? agent.minimumPrice : price;
}
