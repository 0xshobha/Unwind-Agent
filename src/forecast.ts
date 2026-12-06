export const candleSeconds = 3600;
export const marketSource = "https://api.kraken.com/0/public/OHLC?pair=HBARUSD&interval=60";

export type Forecast = {
  direction: "UP" | "DOWN";
  probabilityUp: number;
  baselineAt: number;
  baselineUsd: number;
  targetAt: number;
};

export type GradedForecast = Forecast & {
  observedUsd: number;
  brier: number;
  settlement: string;
  settlementTimestamp: string;
  source: typeof marketSource;
};

export async function hbarCloses(now: number, get = fetch) {
  const response = await get(marketSource, { redirect: "error", signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error("HBAR reference market is unavailable");
  const data = await response.json();
  const rows: unknown = data?.result?.HBARUSD;
  if (!Array.isArray(data?.error) || data.error.length || !Array.isArray(rows) || rows.length < 2) {
    throw new Error("Invalid HBAR reference market");
  }
  const closes = new Map<number, number>();
  for (const row of rows.slice(0, -1)) {
    if (!Array.isArray(row)) throw new Error("Invalid HBAR reference candle");
    const [opened, , , , price] = row;
    const close = opened + candleSeconds;
    if (typeof opened !== "number" || !Number.isSafeInteger(opened) || opened % candleSeconds !== 0 ||
        typeof price !== "string" || !/^\d{1,8}(?:\.\d{1,12})?$/.test(price) || Number(price) <= 0) {
      throw new Error("Invalid HBAR reference candle");
    }
    if (close <= now) closes.set(close, Number(price));
  }
  return closes;
}

export function makeForecast(closes: ReadonlyMap<number, number>, now: number): Forecast | undefined {
  const baselineAt = Math.floor(now / candleSeconds) * candleSeconds;
  const baselineUsd = closes.get(baselineAt);
  const previous = closes.get(baselineAt - candleSeconds);
  if (!baselineUsd || !previous || baselineUsd === previous) return;
  const change = baselineUsd / previous - 1;
  // Bound this momentum estimate until it has accumulated an out-of-sample record.
  const probabilityUp = Math.round((0.5 + Math.max(-0.15, Math.min(0.15, 5 * change))) * 10_000) / 10_000;
  return { direction: change > 0 ? "UP" : "DOWN", probabilityUp, baselineAt, baselineUsd, targetAt: baselineAt + 2 * candleSeconds };
}

export function gradeForecast(forecast: Forecast, targetPrice: number) {
  const outcome = targetPrice > forecast.baselineUsd ? 1 : 0;
  return (forecast.probabilityUp - outcome) ** 2;
}

export function skillFromBrier(brier: number | null) {
  return brier === null ? null : Math.max(0, Math.min(1, 1 - brier / 0.25));
}

export function fitness(net: bigint, skill: number | null | undefined) {
  // No evaluated track record earns the base weight.
  const weight = 500_000n + BigInt(Math.round((skill ?? 0) * 500_000));
  return net * weight;
}
