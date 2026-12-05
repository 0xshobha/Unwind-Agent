import { createPaidFetch } from "./buyer.ts";
import type { EpochDecision, Settlement } from "./contracts.ts";
import { candleSeconds, marketSource } from "./forecast.ts";
import { fleetRole } from "./selector.ts";
import { parseSignal } from "./inference.ts";
import { normalizeTransactionId } from "./ledger.ts";

type Adviser = { account: string; endpoint: URL; skill: number };
type Opinion = { account: string; skill: number; probabilityUp: number; signal: ReturnType<typeof parseSignal>["signal"];
  transaction: string; baselineAt: number; baselineUsd: number; targetAt: number; amountTinybar: string };


export function adviceVote(opinions: Opinion[], now = Date.now() / 1000) {
  const [a, b] = opinions;
  if (opinions.length !== 2 || !a || !b || a.account === b.account ||
      a.baselineAt !== b.baselineAt || a.baselineUsd !== b.baselineUsd || a.targetAt !== b.targetAt ||
      a.baselineAt !== Math.floor(now / candleSeconds) * candleSeconds || a.targetAt <= now) return null;
  const weights = opinions.map(({ skill }) => skill);
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  if (!total) return null;
  const probabilityUp = opinions.reduce((sum, opinion) => sum + opinion.probabilityUp * opinion.skill, 0) / total;
  return { probabilityUp, buy: probabilityUp > 0.5 && opinions.every(({ signal }) => signal === "REVIEW") };
}

export function chooseAdvisers(decision: EpochDecision, endpoints: Record<string, string>, treasury: string): Adviser[] {
  return decision.accounts
    .filter((agent) => fleetRole(agent) === "quant" && agent.account !== treasury && agent.action === "keep" && agent.census === "active" &&
      (agent.gradedForecasts ?? 0) > 0 && (agent.skill ?? 0) > 0 && Object.hasOwn(endpoints, agent.account))
    .sort((a, b) => b.skill! - a.skill! || a.account.localeCompare(b.account)).slice(0, 2)
    .map((agent) => {
      const endpoint = new URL(endpoints[agent.account]!);
      if ((endpoint.pathname !== `/a/${agent.label}/decide` && endpoint.pathname !== "/a/quant/decide") || endpoint.search) throw new Error("Advisers must use the Quant decision route");
      return { account: agent.account, skill: agent.skill!, endpoint };
    });
}

export async function purchaseAdvice(adviser: Adviser, treasury: string, key: string, cap: bigint,
  token: string, record: (settlement: Settlement) => void) {
  const buy = createPaidFetch(treasury, key, adviser.account, String(cap));
  const { response, settlement, amountTinybar } = await buy(adviser.endpoint, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ tokenId: token }),
  });
  const transaction = normalizeTransactionId(settlement.transaction);
  record({ transaction, from: treasury, to: adviser.account, kind: "cost", amountTinybar });
  const data = await response.json();
  const forecast = data?.forecast;
  const now = Date.now() / 1000;
  if (data?.report?.tokenId !== token || typeof forecast?.baselineAt !== "number" || typeof forecast.targetAt !== "number" ||
      !Number.isSafeInteger(forecast.baselineAt) || forecast.baselineAt !== Math.floor(now / candleSeconds) * candleSeconds ||
      forecast.targetAt !== forecast.baselineAt + 2 * candleSeconds || forecast.source !== marketSource ||
      typeof forecast.baselineUsd !== "number" || !Number.isFinite(forecast.baselineUsd) || forecast.baselineUsd <= 0 ||
      typeof forecast.probabilityUp !== "number" || !Number.isFinite(forecast.probabilityUp) || forecast.probabilityUp < 0 || forecast.probabilityUp > 1) {
    throw new Error("Quant returned no current HBAR forecast for the requested token");
  }
  return { account: adviser.account, skill: adviser.skill, probabilityUp: forecast.probabilityUp,
    signal: parseSignal(data.assessment).signal, transaction, amountTinybar,
    baselineAt: forecast.baselineAt, baselineUsd: forecast.baselineUsd, targetAt: forecast.targetAt } satisfies Opinion;
}
