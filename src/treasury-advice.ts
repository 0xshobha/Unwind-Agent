import { decodePaymentSignatureHeader } from "@x402/core/http";
import { setTimeout as wait } from "node:timers/promises";
import { createPaidFetch } from "./buyer.ts";
import type { EpochDecision, Settlement, WalletRelay } from "./contracts.ts";
import { candleSeconds, hbarCloses, marketSource } from "./forecast.ts";
import { fleetRole } from "./selector.ts";
import { parseSignal } from "./inference.ts";
import { normalizeTransactionId, type openLedger } from "./ledger.ts";
import { walletRelay } from "./wallet-payment.ts";

type Adviser = { account: string; endpoint: URL; skill: number };
type Opinion = { account: string; skill: number; probabilityUp: number; signal: ReturnType<typeof parseSignal>["signal"];
  transaction: string; baselineAt: number; baselineUsd: number; targetAt: number; amountTinybar: string };

export class TreasuryAdviceError extends Error {}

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
  token: string, record: (settlement: Settlement) => void, options: {
    allowSpending?: () => Promise<void>;
    noteRelay?: (relay: WalletRelay) => void;
    fetch?: typeof fetch;
  } = {}) {
  let expectedTransaction: string | undefined;
  const get = options.fetch ?? fetch;
  const transport: typeof fetch = async (input, init) => {
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    const signature = headers.get("payment-signature");
    if (signature) {
      await options.allowSpending?.();
      const { accepted, payload } = decodePaymentSignatureHeader(signature);
      const relay = walletRelay(payload.transaction, adviser.account, accepted.amount, accepted.extra?.feePayer);
      if (!relay || relay.from !== treasury) throw new Error("Could not record the exact signed advice payment");
      expectedTransaction = relay.transaction;
      options.noteRelay?.({ ...relay, kind: "cost" });
    }
    return get(input, init);
  };
  const buy = createPaidFetch(treasury, key, adviser.account, String(cap), transport);
  const { response, settlement, amountTinybar } = await buy(adviser.endpoint, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ tokenId: token }),
  });
  const transaction = normalizeTransactionId(settlement.transaction);
  if (transaction !== expectedTransaction) throw new Error("The facilitator returned a different advice transaction");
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

type AdviceLedger = Pick<ReturnType<typeof openLedger>, "recordTreasuryAdviceIntent" | "recordTreasuryAdvicePayment" |
  "recordTreasuryAdviceOpinion" | "reconcileTransactions" | "verifiedSettlement">;

export async function collectVerifiedAdvice(
  ledger: AdviceLedger, request: { epoch: number; advisers: Adviser[]; treasury: string; token: string; key: string; cap: bigint },
  allowSpending: () => Promise<void>, get = fetch,
) {
  const { epoch, advisers, treasury, token, key, cap } = request;
  const opinions: Opinion[] = [];
  for (const adviser of advisers) {
    await allowSpending();
    const opinion = await purchaseAdvice(adviser, treasury, key, cap, token,
      (payment) => ledger.recordTreasuryAdvicePayment(epoch, payment),
      { allowSpending, noteRelay: (relay) => ledger.recordTreasuryAdviceIntent(epoch, relay), fetch: get });
    ledger.recordTreasuryAdviceOpinion(epoch, opinion.transaction, opinion);
    opinions.push(opinion);
  }
  const payments = opinions.map(({ transaction }) => transaction);
  for (let attempt = 0; attempt < 5; attempt++) {
    await ledger.reconcileTransactions(payments, get);
    if (payments.every((tx) => ledger.verifiedSettlement(tx))) {
      const vote = adviceVote(opinions);
      if (!vote?.buy) throw new TreasuryAdviceError("Advisers did not approve the same current HBAR forecast window");
      const candles = await hbarCloses(Date.now() / 1000, get);
      if (candles.get(opinions[0]!.baselineAt) !== opinions[0]!.baselineUsd) {
        throw new TreasuryAdviceError("The advisers' baseline did not match the public HBAR reference candle");
      }
      return { opinions, probabilityUp: vote.probabilityUp };
    }
    if (attempt < 4) await wait(2000);
  }
  throw new TreasuryAdviceError("Mirror Node has not verified both advice payments");
}
