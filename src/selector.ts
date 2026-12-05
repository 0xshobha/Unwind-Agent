export const epochSeconds = 3 * 60 * 60;

export type AgentEconomics = {
  label: string;
  account: string;
  price: bigint;
  minimumPrice: bigint;
  maximumPrice: bigint;
  balance: bigint;
  revenue: bigint;
  costs: bigint;
  externalOrders: number;
  status: "active" | "paused";
};

export type EpochDecision = {
  epoch: number;
  accounts: {
    account: string;
    label: string;
    action: "keep" | "pause";
    census: "active" | "paused";
    reason: string;
    nextPriceTinybar: string;
    revenueTinybar: string;
    costTinybar: string;
    balanceTinybar: string;
    externalOrders: number;
  }[];
  childCandidate: { parent: string; priceTinybar: string; seedTinybar: string } | null;
};

export function selectEpoch(
  epoch: number, agents: AgentEconomics[], previous?: EpochDecision, seed = 400_000_000n,
): EpochDecision {
  const profit = (agent: AgentEconomics) => agent.revenue - agent.costs;
  const rank = agents.filter(({ status }) => status === "active").sort((a, b) => {
    const difference = profit(b) - profit(a);
    return difference === 0n ? a.account.localeCompare(b.account) : difference > 0n ? 1 : -1;
  });
  const previousAccounts = previous?.epoch === epoch - 1 ? previous.accounts : [];
  const previousWeakest = (previousAccounts ?? []).filter(({ census }) => census === "active").sort((a, b) => {
    const difference = BigInt(a.revenueTinybar) - BigInt(a.costTinybar) - BigInt(b.revenueTinybar) + BigInt(b.costTinybar);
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
      atRisk.set(agent.account, "Lowest verified operating profit for two consecutive epochs");
    }
  }
  const paused = new Set(rank.slice().reverse().filter(({ account }) => atRisk.has(account))
    .slice(0, Math.max(0, rank.length - 2)).map(({ account }) => account));
  const eligible = rank.find((agent) => !paused.has(agent.account) && profit(agent) >= seed && agent.balance >= seed + agent.costs * 2n);

  return {
    epoch,
    accounts: agents.map((agent) => {
      const pause = agent.status === "paused" || paused.has(agent.account);
      let next = agent.price;
      const candidate = agent.externalOrders >= 3 ? (agent.price * 11n + 9n) / 10n : agent.price * 9n / 10n;
      if (!pause && (agent.externalOrders === 0 || agent.externalOrders >= 3)) {
        next = candidate > agent.maximumPrice ? agent.maximumPrice : candidate < agent.minimumPrice ? agent.minimumPrice : candidate;
      }
      return {
        label: agent.label,
        account: agent.account,
        action: pause ? "pause" : "keep",
        census: agent.status,
        reason: agent.status === "paused" ? "Already paused" : paused.has(agent.account)
          ? atRisk.get(agent.account) ?? "Paused by epoch policy" : "Eligible to continue",
        nextPriceTinybar: String(next),
        revenueTinybar: String(agent.revenue),
        costTinybar: String(agent.costs),
        balanceTinybar: String(agent.balance),
        externalOrders: agent.externalOrders,
      };
    }),
    childCandidate: eligible ? {
      parent: eligible.account,
      priceTinybar: String(eligible.price > eligible.minimumPrice ? eligible.price - 1n : eligible.price),
      seedTinybar: String(seed),
    } : null,
  };
}
