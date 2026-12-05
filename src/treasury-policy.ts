export function guardTreasurySwap({
  amount, balance, reserve, fees, quote, minimumFloor, slippageBps,
}: {
  amount: bigint; balance: bigint; reserve: bigint; fees: bigint;
  quote: bigint; minimumFloor: bigint; slippageBps: bigint;
}) {
  if (amount <= 0n || balance <= 0n || reserve <= 0n || fees <= 0n || minimumFloor <= 0n) {
    throw new Error("Treasury amounts and reserve must be positive");
  }
  if (slippageBps < 0n || slippageBps > 100n) throw new Error("Treasury slippage is capped at 1%");
  const free = balance - reserve;
  if (free <= 0n || amount + fees > free / 10n) {
    throw new Error("Swap would exceed 10% of spendable treasury after preserving its reserve");
  }
  if (quote < minimumFloor) throw new Error("Pool quote is below the treasury's minimum output");
  const marketFloor = (quote * (10_000n - slippageBps) + 9_999n) / 10_000n;
  return { amountOutMin: marketFloor > minimumFloor ? marketFloor : minimumFloor };
}
