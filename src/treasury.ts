import { createWalletClient, decodeFunctionData, encodeFunctionData, getAddress, http, isHex, keccak256, parseAbi, size, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { hederaTestnet } from "viem/chains";
import { identityClient } from "./identity.ts";
import { openLedger } from "./ledger.ts";
import { exceedsCombinedTreasuryBudget, guardAdviceBudget, guardTreasurySwap, treasuryExecutionMode, treasuryGasBudget, weibarsPerTinybar } from "./treasury-policy.ts";
import { adviceVote, chooseAdvisers, collectVerifiedAdvice, TreasuryAdviceError } from "./treasury-advice.ts";
import { treasurySenderMatches, treasuryTransferEvidence, verifyTreasuryPublication } from "./treasury-evidence.ts";
import { createControlTopic } from "./control-topic.ts";
import { isEntityId } from "./token-report.ts";
import { saucerswapFactory, saucerswapPath, saucerswapPool, saucerswapRouter } from "./saucerswap.ts";

const router = saucerswapRouter;
const factory = saucerswapFactory;
const pool = saucerswapPool;
const path = saucerswapPath;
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

function treasurySpendingControl() {
  const { CLADE_CONTROL_TOPIC: topic, CLADE_CONTROL_OPERATOR: operator } = process.env;
  if (!topic && !operator) return async () => {};
  if (!topic || !operator || ![topic, operator].every((id) => isEntityId(id) && id !== "0.0.0")) {
    throw new Error("Configure a valid HCS control topic and operator");
  }
  const control = createControlTopic(topic, operator);
  return async () => {
    await control.poll();
    if (control.status().paused) throw new Error("Treasury spending is paused on HCS");
  };
}

async function run() {
  const [amountInput, mode, ownerInput, ...extra] = process.argv.slice(2);
  const ledgerPath = process.env.CLADE_LEDGER_PATH ?? "data/ledger.sqlite";
  if (amountInput === "--reconcile") {
    if (mode !== undefined) throw new Error("Usage: pnpm treasury --reconcile");
    const ledger = openLedger(ledgerPath, new Set(), new Set());
    try {
      ledger.recoverTreasuryAdvice();
      await ledger.reconcileTreasuryAdviceRelays();
      ledger.expireUnsentTreasurySwaps();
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
    const [flag, topic, sequence] = extra;
    if (!mode || !ownerInput || (extra.length && (flag !== "--hcs" || !topic || !sequence || extra.length !== 3))) {
      throw new Error("Usage: pnpm treasury --verify <transaction-hash> <treasury-address> [--hcs <topic> <sequence>]");
    }
    const evidence = await verifySwap(mode.toLowerCase(), getAddress(ownerInput));
    if (topic && sequence) {
      if (evidence.state !== "verified") throw new Error("A failed swap cannot have a verified treasury HCS publication");
      const publication = await verifyTreasuryPublication(evidence, { topic, sequence });
      console.log(JSON.stringify({ ...evidence, publication }, null, 2));
    } else {
      console.log(JSON.stringify(evidence, null, 2));
    }
    return;
  }
  const amount = tinybars(amountInput, "HBAR tinybars");
  if ((mode !== "--quote" && mode !== "--simulate" && mode !== "--send") ||
      extra.length || (mode === "--quote" ? ownerInput !== undefined : !ownerInput)) {
    throw new Error("Usage: pnpm treasury <tinybars> --quote | --simulate <treasury address> | --send <treasury address>");
  }
  const owner = ownerInput ? getAddress(ownerInput) : undefined;
  const maximum = process.env.CLADE_TREASURY_MAX_NOTIONAL_TINYBAR;
  const execution = treasuryExecutionMode(
    mode === "--quote" ? "quote" : mode === "--simulate" ? "simulate" : "send",
    amount, mode !== "--quote" && maximum ? tinybars(maximum, "CLADE_TREASURY_MAX_NOTIONAL_TINYBAR") : undefined,
    process.env.CLADE_TREASURY_DRY_RUN,
  );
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
  if (!owner) {
    console.log(JSON.stringify(planView, null, 2));
    return;
  }

  function simulate(to: Address, minOut: bigint, deadline: bigint) {
    return client.simulateContract({
      address: router, abi: routerAbi, functionName: "swapExactETHForTokens",
      account: to, args: [minOut, path, to, deadline], value: amount * weibarsPerTinybar,
    });
  }

  const reserve = tinybars(process.env.CLADE_TREASURY_RESERVE_TINYBAR, "CLADE_TREASURY_RESERVE_TINYBAR");
  const fees = tinybars(process.env.CLADE_TREASURY_MAX_FEE_TINYBAR, "CLADE_TREASURY_MAX_FEE_TINYBAR");
  const minimumFloor = tinybars(process.env.CLADE_TREASURY_MIN_SAUCE_ATOMIC, "CLADE_TREASURY_MIN_SAUCE_ATOMIC");
  // Hard ceiling on one swap, independent of the balance-based 10% rule.
  const notionalCap = tinybars(process.env.CLADE_TREASURY_MAX_NOTIONAL_TINYBAR, "CLADE_TREASURY_MAX_NOTIONAL_TINYBAR");
  if (amount > notionalCap) throw new Error(`Swap of ${amount} tinybar exceeds CLADE_TREASURY_MAX_NOTIONAL_TINYBAR (${notionalCap})`);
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
    state: blocked ? "blocked" : "simulated", dryRun: mode === "--send" && execution === "simulate" }, null, 2));
  if (blocked) throw new Error("The padded gas estimate exceeds the fee cap or the 10% spending limit");

  if (execution !== "send") return;

  if (mode !== "--send") return;
  // Dry run is the default: a real swap needs the operator to set CLADE_TREASURY_DRY_RUN=false explicitly.
  if (process.env.CLADE_TREASURY_DRY_RUN !== "false") {
    throw new Error("CLADE_TREASURY_DRY_RUN is on, so the swap was only simulated. Set CLADE_TREASURY_DRY_RUN=false to send it");
  }


  const key = process.env.CLADE_TREASURY_PRIVATE_KEY;
  if (!key || !isHex(key) || size(key) !== 32) throw new Error("Set a dedicated Hedera testnet treasury signing key");
  const account = privateKeyToAccount(key as Hex);
  if (account.address !== owner) throw new Error("Treasury signer must match the simulated recipient");
  const allowSpending = treasurySpendingControl();
  await allowSpending();
  const ledger = openLedger(ledgerPath, new Set(), new Set());
  let adviceEpoch: number | undefined;
  let stopReason = "Advice did not reach a verified decision";
  try {
    ledger.recoverTreasuryAdvice();
    ledger.expireUnsentTreasurySwaps();
    if (ledger.hasPendingTreasurySwap(owner)) throw new Error("Reconcile the unresolved treasury transaction before another swap");
    const advisersConfig = process.env.CLADE_TREASURY_ADVISERS;
    let advice: ({ epoch: number } & Awaited<ReturnType<typeof collectVerifiedAdvice>>) | undefined;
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
      if (!ledger.beginTreasuryAdvice(decision.epoch, owner, treasury, adviceToken, advisers.map((adviser) => adviser.account))) {
        throw new Error("Advice was already attempted or the treasury has another unresolved decision");
      }
      adviceEpoch = decision.epoch;
      advice = {
        epoch: decision.epoch,
        ...await collectVerifiedAdvice(ledger, {
          epoch: decision.epoch, advisers, treasury, key: key.slice(2), cap, token: adviceToken,
        }, allowSpending),
      };
    }
    stopReason = "Treasury swap was blocked after the paid advice";
    if (!ledger.reserveBudget(`treasury-swap:${owner}`, 1n, 3n)) throw new Error("Daily treasury swap limit reached");
    const wallet = createWalletClient({
      account, chain: hederaTestnet, transport: http(process.env.CLADE_HEDERA_RPC, { timeout: 8000 }),
    });
    let sendDeadline = deadline;
    let sendGas = gas;
    let sendGasPrice = gasPrice;
    let sendFee = budget.estimatedFee;
    let sendMinimum = amountOutMin;
    if (advice) {
      stopReason = "Updated budget or forecast failed treasury limits";
      const [latestBlock, latestGasPrice, latestBalance, latestAmounts] = await Promise.all([
        client.getBlock(), client.getGasPrice(), client.getBalance({ address: owner }),
        client.readContract({ address: router, abi: routerAbi, functionName: "getAmountsOut", args: [amount, path] }),
      ]);
      if (latestAmounts[0] !== amount || !latestAmounts[1] || latestAmounts.length !== 2) throw new Error("Invalid updated SaucerSwap quote");
      const latestMin = guardTreasurySwap({
        amount, balance: latestBalance / weibarsPerTinybar, reserve, fees: 1n, quote: latestAmounts[1], minimumFloor, slippageBps: 100n,
      }).amountOutMin;
      if (latestMin > sendMinimum) sendMinimum = latestMin;
      sendDeadline = latestBlock.timestamp + 90n;
      sendGasPrice = latestGasPrice;
      sendGas = (await client.estimateContractGas((await simulate(owner, sendMinimum, sendDeadline)).request) * 120n + 99n) / 100n;
      const current = treasuryGasBudget({ gas: sendGas, gasPrice: sendGasPrice, amount,
        balance: latestBalance / weibarsPerTinybar, reserve, feeCap: fees });
      const spent = advice.opinions.reduce((sum, opinion) => sum + BigInt(opinion.amountTinybar), 0n);
      if (current.overFeeCap || current.shortfall > 0n ||
          exceedsCombinedTreasuryBudget(balance, reserve, amount, current.estimatedFee, spent) ||
          !adviceVote(advice.opinions)?.buy) {
        throw new Error(stopReason);
      }
      sendFee = current.estimatedFee;
    }
    stopReason = "Treasury could not prepare the approved swap";
    const transaction = await wallet.prepareTransactionRequest({
      account, to: router, chain: hederaTestnet, value: amount * weibarsPerTinybar,
      data: encodeFunctionData({ abi: routerAbi, functionName: "swapExactETHForTokens",
        args: [sendMinimum, path, owner, sendDeadline] }),
      type: "legacy", gas: sendGas, gasPrice: sendGasPrice,
    });
    const serializedTransaction = await account.signTransaction(transaction);
    const hash = keccak256(serializedTransaction);
    stopReason = "Treasury spending control blocked the approved swap";
    await allowSpending();
    const stored = ledger.noteTreasurySwap(hash, owner, amount, sendMinimum, sendFee, advice ? {
      epoch: advice.epoch,
      decision: { probabilityUp: advice.probabilityUp, tokenId: adviceToken, guard: "passed",
        amountTinybar: String(amount), reserveTinybar: String(reserve), feeCapTinybar: String(fees),
        minimumSauceAtomic: String(sendMinimum) },
    } : undefined, Number(sendDeadline));
    if (!stored) throw new Error("A treasury submission is already recorded; reconcile it before attempting another");
    if (!ledger.claimTreasurySwapDispatch(hash)) throw new Error("The prepared swap expired before relay");
    const submittedHash = await wallet.sendRawTransaction({ serializedTransaction });
    if (submittedHash !== hash) throw new Error("The relay returned an unexpected transaction hash");
    console.log(JSON.stringify({ hash, state: "submitted" }));
    const receipt = await client.waitForTransactionReceipt({ hash, timeout: 60_000 });
    console.log(JSON.stringify({ hash, state: receipt.status === "success" ? "confirmed" : "reverted", block: String(receipt.blockNumber) }));
    const evidence = await verifySwap(hash, owner);
    recordSwapOutcome(ledger, evidence);
    if (evidence.state === "failed") process.exitCode = 1;
    console.log(JSON.stringify(evidence, null, 2));
  } catch (error) {
    if (adviceEpoch !== undefined) {
      ledger.stopTreasuryAdvice(adviceEpoch, error instanceof TreasuryAdviceError ? error.message : stopReason);
    }
    throw error;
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
