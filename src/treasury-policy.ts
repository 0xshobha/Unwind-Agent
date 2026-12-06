export const weibarsPerTinybar = 10_000_000_000n;

export function treasuryDryRun(dryRun: string | undefined) {
  if (dryRun && dryRun !== "true" && dryRun !== "false") {
    throw new Error("CLADE_TREASURY_DRY_RUN must be true or false");
  }
  return dryRun !== "false";
}

export function treasuryExecutionMode(
  mode: "quote" | "simulate" | "send", amount: bigint, maximum: bigint | undefined, dryRun: string | undefined,
) {
  if (mode === "quote") return mode;
  const simulate = treasuryDryRun(dryRun);
  if (maximum !== undefined && amount > maximum) throw new Error("Swap amount exceeds CLADE_TREASURY_MAX_NOTIONAL_TINYBAR");
  return mode === "send" && simulate ? "simulate" : mode;
}

export function treasuryFeeBudget(amount: bigint, balance: bigint, reserve: bigint) {
  const budget = (balance - reserve) / 10n - amount;
  if (budget <= 0n) throw new Error("Swap would exceed 10% of spendable treasury after preserving its reserve");
  return budget;
}

export function treasuryGasBudget(input: {
  gas: bigint; gasPrice: bigint; amount: bigint; balance: bigint; reserve: bigint; feeCap: bigint;
}) {
  const { gas, gasPrice, amount, reserve, balance, feeCap } = input;
  if (gas <= 0n || gasPrice <= 0n) throw new Error("No valid Hedera gas estimate was returned");
  const estimatedFee = (gas * gasPrice + weibarsPerTinybar - 1n) / weibarsPerTinybar;
  const availableFee = treasuryFeeBudget(amount, balance, reserve);
  const required = reserve + 10n * (amount + estimatedFee);
  return {
    estimatedFee, availableFee,
    shortfall: required > balance ? required - balance : 0n,
    overFeeCap: estimatedFee > feeCap,
  };
}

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
  if (fees > treasuryFeeBudget(amount, balance, reserve)) {
    throw new Error("Swap would exceed 10% of spendable treasury after preserving its reserve");
  }
  if (quote < minimumFloor) throw new Error("Pool quote is below the treasury's minimum output");
  const marketFloor = (quote * (10_000n - slippageBps) + 9_999n) / 10_000n;
  return { amountOutMin: marketFloor > minimumFloor ? marketFloor : minimumFloor };
}

export function guardAdviceBudget(balance: bigint, reserve: bigint, swapAmount: bigint, estimatedFee: bigint, perAdviser: bigint) {
  if (perAdviser <= 0n || exceedsCombinedTreasuryBudget(balance, reserve, swapAmount, estimatedFee, 2n * perAdviser)) {
    throw new Error("The swap fee and both advice caps would exceed the 10% spending limit");
  }
}


export function exceedsCombinedTreasuryBudget(balance: bigint, reserve: bigint, swapAmount: bigint, fee: bigint, advice: bigint) {
  return fee + advice > treasuryFeeBudget(swapAmount, balance, reserve);
}
