import { createWalletClient, getAddress, http, isHex, parseAbi, size, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { hederaTestnet } from "viem/chains";
import { identityClient } from "./identity.ts";
import { openLedger } from "./ledger.ts";
import { guardTreasurySwap, treasuryGasBudget, weibarsPerTinybar } from "./treasury-policy.ts";

const router = getAddress("0x0000000000000000000000000000000000004b40");
const factory = getAddress("0x00000000000000000000000000000000000026e7");
const pool = getAddress("0xfe7cc3ceb7b1128bfc3889184e2d5561bf74bfb3");
const path = [
  getAddress("0x0000000000000000000000000000000000003ad2"),
  getAddress("0x0000000000000000000000000000000000120f46"),
] as const;
const routerAbi = parseAbi([
  "function factory() view returns (address)",
  "function getAmountsOut(uint256 amountIn, address[] path) view returns (uint256[])",
  "function swapExactETHForTokens(uint256 amountOutMin, address[] path, address to, uint256 deadline) payable returns (uint256[])",
]);
const factoryAbi = parseAbi(["function getPair(address tokenA, address tokenB) view returns (address)"]);

function tinybars(value: string | undefined, name: string) {
  if (!value || !/^[1-9]\d{0,17}$/.test(value)) throw new Error(`Provide ${name} as a positive integer`);
  return BigInt(value);
}

async function run() {
  const [amountInput, mode, ownerInput] = process.argv.slice(2);
  const amount = tinybars(amountInput, "HBAR tinybars");
  if (mode !== "--quote" && mode !== "--simulate" && mode !== "--send") {
    throw new Error("Usage: pnpm treasury <tinybars> --quote | --simulate <treasury address> | --send <treasury address>");
  }
  const client = identityClient();
  if (await client.getChainId() !== hederaTestnet.id) throw new Error("Treasury requires Hedera testnet");
  const [liveFactory, livePool, amounts] = await Promise.all([
    client.readContract({ address: router, abi: routerAbi, functionName: "factory" }),
    client.readContract({ address: factory, abi: factoryAbi, functionName: "getPair", args: path }),
    client.readContract({ address: router, abi: routerAbi, functionName: "getAmountsOut", args: [amount, path] }),
  ]);
  if (getAddress(liveFactory) !== factory || getAddress(livePool) !== pool) throw new Error("SaucerSwap route changed");
  const quote = amounts[1];
  if (amounts[0] !== amount || !quote || amounts.length !== 2) throw new Error("Invalid SaucerSwap quote");
  const planView = { chainId: hederaTestnet.id, router, pool, inputTinybar: String(amount), quoteSauceAtomic: String(quote) };
  if (mode === "--quote") {
    console.log(JSON.stringify(planView, null, 2));
    return;
  }

  function simulate(to: Address, minOut: bigint, deadline: bigint) {
    return client.simulateContract({
      address: router, abi: routerAbi, functionName: "swapExactETHForTokens",
      account: to, args: [minOut, path, to, deadline], value: amount * weibarsPerTinybar,
    });
  }

  if (!ownerInput) throw new Error("Provide the treasury wallet address used for the simulation");
  const owner = getAddress(ownerInput);
  const reserve = tinybars(process.env.CLADE_TREASURY_RESERVE_TINYBAR, "CLADE_TREASURY_RESERVE_TINYBAR");
  const fees = tinybars(process.env.CLADE_TREASURY_MAX_FEE_TINYBAR, "CLADE_TREASURY_MAX_FEE_TINYBAR");
  const minimumFloor = tinybars(process.env.CLADE_TREASURY_MIN_SAUCE_ATOMIC, "CLADE_TREASURY_MIN_SAUCE_ATOMIC");
  const [balanceWei, block, gasPrice] = await Promise.all([
    client.getBalance({ address: owner }), client.getBlock(), client.getGasPrice(),
  ]);
  const balance = balanceWei / weibarsPerTinybar;
  const { amountOutMin } = guardTreasurySwap({
    amount, balance, reserve, fees: 1n, quote, minimumFloor, slippageBps: 100n,
  });
  const deadline = block.timestamp + 90n;
  const simulation = await simulate(owner, amountOutMin, deadline);
  const gasEstimate = await client.estimateContractGas(simulation.request);
  const gas = (gasEstimate * 120n + 99n) / 100n;
  const budget = treasuryGasBudget({ gas, gasPrice, amount, balance, reserve, feeCap: fees });
  const blocked = budget.overFeeCap || budget.shortfall > 0n;

  console.log(JSON.stringify({ ...planView, owner, reserveTinybar: String(reserve), minSauceAtomic: String(amountOutMin),
    deadline: String(deadline), gas: String(gas), gasPrice: String(gasPrice), balanceTinybar: String(balance),
    estimatedFeeTinybar: String(budget.estimatedFee), availableFeeTinybar: String(budget.availableFee),
    feeCapTinybar: String(fees), fundingShortfallTinybar: String(budget.shortfall), overFeeCap: budget.overFeeCap,
    state: blocked ? "blocked" : "simulated" }, null, 2));
  if (blocked) throw new Error("The padded gas estimate exceeds the fee cap or the 10% spending limit");
  if (mode !== "--send") return;

  const key = process.env.CLADE_TREASURY_PRIVATE_KEY;
  if (!key || !isHex(key) || size(key) !== 32) throw new Error("Set a dedicated Hedera testnet treasury signing key");
  const account = privateKeyToAccount(key as Hex);
  if (account.address !== owner) throw new Error("Treasury signer must match the simulated recipient");
  const ledger = openLedger(process.env.CLADE_LEDGER_PATH ?? "data/ledger.sqlite", new Set(), new Set());
  try {
    if (!ledger.reserveBudget(`treasury-swap:${owner}`, 1n, 3n)) throw new Error("Daily treasury swap limit reached");
    const wallet = createWalletClient({
      account, chain: hederaTestnet, transport: http(process.env.CLADE_HEDERA_RPC, { timeout: 8000 }),
    });
    const hash = await wallet.writeContract({
      account, address: router, abi: routerAbi, functionName: "swapExactETHForTokens",
      args: [amountOutMin, path, owner, deadline], value: amount * weibarsPerTinybar, type: "legacy", gas, gasPrice,
    });
    console.log(JSON.stringify({ hash, state: "submitted" }));
    const receipt = await client.waitForTransactionReceipt({ hash, timeout: 60_000 });
    if (receipt.status !== "success") throw new Error("Swap reverted on Hedera");
    console.log(JSON.stringify({ hash, state: "confirmed", block: String(receipt.blockNumber) }));
  } finally {
    ledger.close();
  }
}

try {
  await run();
} catch (error) {
  console.error(error instanceof Error ? error.message : "Treasury failed");
  process.exitCode = 1;
}
