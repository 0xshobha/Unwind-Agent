import { createWalletClient, decodeFunctionData, encodeFunctionData, getAddress, http, isHex, keccak256, parseAbi, size, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { hederaTestnet } from "viem/chains";
import { identityClient } from "./identity.ts";
import { openLedger } from "./ledger.ts";
import { exceedsCombinedTreasuryBudget, guardAdviceBudget, guardTreasurySwap, treasuryGasBudget, weibarsPerTinybar } from "./treasury-policy.ts";
import { hbarCloses } from "./forecast.ts";
import { adviceVote, chooseAdvisers, purchaseAdvice } from "./treasury-advice.ts";
import { setTimeout as wait } from "node:timers/promises";
import { treasurySenderMatches, treasuryTransferEvidence } from "./treasury-evidence.ts";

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

async function verifySwap(hash: string, owner: Address) {
  if (!/^0x[a-f0-9]{64}$/i.test(hash)) throw new Error("Use a Hedera testnet Ethereum transaction hash");
  const mirror = "https://testnet.mirrornode.hedera.com/api/v1";
  async function read(endpoint: string) {
    const response = await fetch(`${mirror}/${endpoint}`, { signal: AbortSignal.timeout(8000) });
    if (!response.ok) throw new Error(`Mirror Node could not verify the swap (HTTP ${response.status})`);
    return response.json();
  }
  const [result, account] = await Promise.all([read(`contracts/results/${hash}`), read(`accounts/${owner}`)]);
  if (result.hash?.toLowerCase() !== hash.toLowerCase() || typeof result.result !== "string" ||
      result.contract_id !== "0.0.19264" || typeof result.timestamp !== "string" || !/^\d{1,12}\.\d{9}$/.test(result.timestamp) ||
      !treasurySenderMatches(result.from, owner, account.account)) {
    throw new Error("Contract result does not match the treasury and allowlisted router");
  }
  const call = decodeFunctionData({ abi: routerAbi, data: result.function_parameters });
  if (call.functionName !== "swapExactETHForTokens") throw new Error("The swap used a different router method");
  const [minimum, actualPath, recipient] = call.args;
  if (actualPath.length !== path.length || !actualPath.every((token, index) => token === path[index]) || getAddress(recipient) !== owner) {
    throw new Error("The swap used a different token route or recipient");
  }
  if (result.result !== "SUCCESS") return {
    state: "failed" as const, hash, owner, result: result.result, consensusTimestamp: result.timestamp as string,
  };
  if (!Number.isSafeInteger(result.amount)) throw new Error("Mirror Node returned an invalid treasury input amount");
  const parent = await read(`transactions?timestamp=${result.timestamp}`);
  const transaction = parent.transactions.find((row: { nonce: number; consensus_timestamp: string }) =>
    row.nonce === 0 && row.consensus_timestamp === result.timestamp)?.transaction_id;
  if (typeof transaction !== "string" || !/^\d+\.\d+\.\d+-\d+-\d{9}$/.test(transaction)) {
    throw new Error("The Hedera parent transaction is not indexed yet");
  }
  const detail = await read(`transactions/${transaction}`);
  return { hash, state: "verified" as const, ...treasuryTransferEvidence(detail.transactions, {
    transaction, consensusTimestamp: result.timestamp, account: account.account,
    inputTinybar: BigInt(result.amount), minSauceAtomic: minimum,
  }) };
}

function recordSwapOutcome(ledger: ReturnType<typeof openLedger>, evidence: Awaited<ReturnType<typeof verifySwap>>) {
  if (evidence.state === "failed") ledger.recordTreasurySwapFailure(evidence);
  else ledger.confirmTreasurySwap(evidence);
}

const adviceToken = "0.0.1183558";
const nowTimestamp = () => (Date.now() / 1000).toFixed(3).padEnd(20, "0");

async function run() {
  const [amountInput, mode, ownerInput] = process.argv.slice(2);
  const ledgerPath = process.env.CLADE_LEDGER_PATH ?? "data/ledger.sqlite";
  if (amountInput === "--reconcile") {
    const ledger = openLedger(ledgerPath, new Set(), new Set());
    try {
      for (const pending of ledger.pendingTreasurySwaps()) {
        try {
          const evidence = await verifySwap(pending.hash, getAddress(pending.owner));
          recordSwapOutcome(ledger, evidence);
          console.log(JSON.stringify(evidence));
        } catch (error) {
          console.error(`Swap ${pending.hash}: ${error instanceof Error ? error.message : "evidence unavailable"}`);
        }
      }
    } finally {
      ledger.close();
    }
    return;
  }
  if (amountInput === "--verify") {
    if (!mode || !ownerInput) throw new Error("Usage: pnpm treasury --verify <transaction-hash> <treasury-address>");
    console.log(JSON.stringify(await verifySwap(mode, getAddress(ownerInput)), null, 2));
    return;
  }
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
  const ledger = openLedger(ledgerPath, new Set(), new Set());
  try {
    if (ledger.hasPendingTreasurySwap(owner)) throw new Error("Reconcile the unresolved treasury transaction before another swap");
    const advisersConfig = process.env.CLADE_TREASURY_ADVISERS;
    let advice: { epoch: number; opinions: Awaited<ReturnType<typeof purchaseAdvice>>[]; probabilityUp: number } | undefined;
    if (advisersConfig) {
      const { CLADE_SELECTOR_PATH: selectorPath, CLADE_TREASURY_HEDERA_ACCOUNT: treasury,
        CLADE_TREASURY_AUDIT_TOPIC: auditTopic } = process.env;
      if (!selectorPath || !treasury || !auditTopic) throw new Error("Advised swaps require selector, treasury account, and audit topic");
      const ownerInfo = await fetch(`https://testnet.mirrornode.hedera.com/api/v1/accounts/${owner}`, { signal: AbortSignal.timeout(5000) });
      if (!ownerInfo.ok || (await ownerInfo.json()).account !== treasury) throw new Error("The treasury EVM and Hedera account IDs do not match");
      const selector = openLedger(selectorPath, new Set(), new Set());
      let decision: ReturnType<typeof selector.latestEpoch>;
      try { decision = selector.latestEpoch(); } finally { selector.close(); }
      if (!decision) throw new Error("No saved selector epoch for the treasury");
      const endpoints = JSON.parse(advisersConfig);
      if (!endpoints || typeof endpoints !== "object" || Array.isArray(endpoints) ||
          Object.values(endpoints).some((value) => typeof value !== "string")) throw new Error("Map Quant account IDs to paid decision URLs");
      const advisers = chooseAdvisers(decision, endpoints, treasury);
      if (advisers.length < 2) throw new Error("Two active quants with graded skill are required");
      const cap = tinybars(process.env.CLADE_TREASURY_ADVICE_MAX_TINYBAR, "per-adviser tinybar cap");
      guardAdviceBudget(balance, reserve, amount, budget.estimatedFee, cap);
      if (!ledger.reserveBudget(`treasury-advice:${decision.epoch}`, 1n, 1n)) throw new Error("Advice was already attempted in this epoch");
      const opinions: Awaited<ReturnType<typeof purchaseAdvice>>[] = [];
      const payments: string[] = [];
      const verifyAdvice = async () => {
        for (let attempt = 0; attempt < 5; attempt++) {
          await ledger.reconcile();
          if (payments.every((tx) => ledger.verifiedSettlement(tx))) return;
          await wait(2000);
        }
        throw new Error("Mirror Node has not verified both advice payments");
      };
      try {
        for (const adviser of advisers) {
          opinions.push(await purchaseAdvice(adviser, treasury, key.slice(2), cap, adviceToken, (payment) => {
            ledger.record(payment);
            payments.push(payment.transaction);
          }));
        }
        await verifyAdvice();
        const vote = adviceVote(opinions);
        if (!vote?.buy) throw new Error("Advisers did not approve the same current HBAR forecast window");
        const candles = await hbarCloses(Date.now() / 1000);
        if (candles.get(opinions[0]!.baselineAt) !== opinions[0]!.baselineUsd) {
          throw new Error("The advisers' baseline did not match the public HBAR reference candle");
        }
        advice = { epoch: decision.epoch, opinions, probabilityUp: vote.probabilityUp };
      } catch (error) {
        ledger.recordMarketEvent(`decision:${decision.epoch}`, nowTimestamp(), {
          event: "DECISION", epoch: decision.epoch, tokenId: adviceToken, payments, opinions,
          guard: error instanceof Error ? error.message.slice(0, 90) : "Advice unavailable", swap: null,
        }, payments);
        throw error;
      }
    }
    if (!ledger.reserveBudget(`treasury-swap:${owner}`, 1n, 3n)) throw new Error("Daily treasury swap limit reached");
    const wallet = createWalletClient({
      account, chain: hederaTestnet, transport: http(process.env.CLADE_HEDERA_RPC, { timeout: 8000 }),
    });
    let sendDeadline = deadline;
    let sendGas = gas;
    let sendGasPrice = gasPrice;
    let sendFee = budget.estimatedFee;
    if (advice) {
      const [latestBlock, latestGasPrice, latestBalance] = await Promise.all([
        client.getBlock(), client.getGasPrice(), client.getBalance({ address: owner }),
      ]);
      sendDeadline = latestBlock.timestamp + 90n;
      sendGasPrice = latestGasPrice;
      sendGas = (await client.estimateContractGas((await simulate(owner, amountOutMin, sendDeadline)).request) * 120n + 99n) / 100n;
      const current = treasuryGasBudget({ gas: sendGas, gasPrice: sendGasPrice, amount,
        balance: latestBalance / weibarsPerTinybar, reserve, feeCap: fees });
      const spent = advice.opinions.reduce((sum, opinion) => sum + BigInt(opinion.amountTinybar), 0n);
      if (current.overFeeCap || current.shortfall > 0n ||
          exceedsCombinedTreasuryBudget(balance, reserve, amount, current.estimatedFee, spent) ||
          !adviceVote(advice.opinions)?.buy) {
        ledger.recordMarketEvent(`decision:${advice.epoch}`, nowTimestamp(), {
          event: "DECISION", ...advice, tokenId: adviceToken, guard: "Updated budget or forecast failed", swap: null,
        });
        throw new Error("Updated budget or forecast failed treasury limits");
      }
      sendFee = current.estimatedFee;
    }
    const transaction = await wallet.prepareTransactionRequest({
      account, to: router, chain: hederaTestnet, value: amount * weibarsPerTinybar,
      data: encodeFunctionData({ abi: routerAbi, functionName: "swapExactETHForTokens",
        args: [amountOutMin, path, owner, sendDeadline] }),
      type: "legacy", gas: sendGas, gasPrice: sendGasPrice,
    });
    const serializedTransaction = await account.signTransaction(transaction);
    const hash = keccak256(serializedTransaction);
    const stored = ledger.noteTreasurySwap(hash, owner, amount, amountOutMin, sendFee, advice ? {
      epoch: advice.epoch,
      decision: { opinions: advice.opinions, probabilityUp: advice.probabilityUp, tokenId: adviceToken, guard: "passed",
        amountTinybar: String(amount), reserveTinybar: String(reserve), feeCapTinybar: String(fees),
        minimumSauceAtomic: String(amountOutMin) },
    } : undefined);
    if (!stored) throw new Error("A treasury submission is already recorded; reconcile it before attempting another");
    const submittedHash = await wallet.sendRawTransaction({ serializedTransaction });
    if (submittedHash !== hash) throw new Error("The relay returned an unexpected transaction hash");
    console.log(JSON.stringify({ hash, state: "submitted" }));
    const receipt = await client.waitForTransactionReceipt({ hash, timeout: 60_000 });
    console.log(JSON.stringify({ hash, state: receipt.status === "success" ? "confirmed" : "reverted", block: String(receipt.blockNumber) }));
    const evidence = await verifySwap(hash, owner);
    recordSwapOutcome(ledger, evidence);
    if (evidence.state === "failed") process.exitCode = 1;
    console.log(JSON.stringify(evidence, null, 2));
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
