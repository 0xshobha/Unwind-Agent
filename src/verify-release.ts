import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { checkBirthFunding, matchesChildAccount, readBirthEvidence, readBootstrapEvidence } from "./birth-policy.ts";
import { paidRequestForToken, readHostedHbarQuote } from "./buyer.ts";
import type { EpochDecision, FleetPublication, FleetSnapshot, LedgerSnapshot } from "./contracts.ts";
import { gradeForecast, hbarCloses, marketSource, skillFromBrier } from "./forecast.ts";
import { testnetMirror } from "./hedera-mirror.ts";
import { normalizeTransactionId, verifyTransfer } from "./ledger.ts";
import { ledgerCsv } from "./ledger-csv.ts";
import { confirmedRetirement, retirementTarget } from "./retirement-policy.ts";
import { isEntityId } from "./token-report.ts";

type CommerceEvidence = { wallet?: string; forge?: string };
type SettlementEvidence = { transaction: string; consensusTimestamp: string };

function releaseOrigin(base: string, requireHttps: boolean) {
  const origin = new URL(base);
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(origin.hostname);
  if (origin.href !== `${origin.origin}/` || (origin.protocol !== "https:" &&
      (origin.protocol !== "http:" || !loopback))) {
    throw new Error("Use a bare HTTPS origin or loopback HTTP");
  }
  if (requireHttps && (origin.protocol !== "https:" || loopback)) throw new Error("Public checkout evidence requires a non-loopback HTTPS origin");
  return origin;
}

function releaseRequest(get: typeof fetch): typeof fetch {
  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    const canRetry = method === "GET" || method === "HEAD";
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);

    async function attempt() {
      const timeout = AbortSignal.timeout(8_000);
      return get(input, { ...init, redirect: "error", signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
    }

    let response: Response | undefined;
    try {
      response = await attempt();
    } catch (error) {
      if (!canRetry || signal?.aborted) {
        throw new Error(`Could not read release evidence from ${method} ${url.origin}${url.pathname}`, { cause: error });
      }
    }
    if (response && (!canRetry || signal?.aborted || ![502, 503, 504].includes(response.status) ||
        response.headers.has("retry-after"))) return response;
    await response?.body?.cancel().catch(() => undefined);
    await delay(300, undefined, { signal });
    try {
      return await attempt();
    } catch (error) {
      throw new Error(`Could not read release evidence from ${method} ${url.origin}${url.pathname} after retry`, { cause: error });
    }
  };
}

export async function verifyOutsidePurchase(base: string, seller: string, transaction: string, get = fetch) {
  const origin = releaseOrigin(base, true);
  if (!isEntityId(seller) || seller === "0.0.0") throw new Error("Use a nonzero Hedera seller account");
  const tx = normalizeTransactionId(transaction);
  const request = releaseRequest(get);
  const book = await request(new URL("/api/ledger", origin));
  if (!book.ok) throw new Error(`Ledger returned HTTP ${book.status}`);
  const snapshot: LedgerSnapshot = await book.json();
  if (!Array.isArray(snapshot?.entries)) throw new Error("Invalid ledger entries");
  const matches = snapshot.entries.filter((entry) => entry.transaction === tx);
  const receipt = matches[0];
  if (matches.length !== 1 || receipt?.kind !== "revenue" || receipt.classification !== "independent" ||
      receipt.to !== seller || !receipt.consensusTimestamp || !isEntityId(receipt.from) ||
      receipt.from === seller || receipt.from === "0.0.0" || typeof receipt.amountTinybar !== "string" ||
      !/^[1-9]\d{0,17}$/.test(receipt.amountTinybar)) {
    throw new Error("The transaction is missing from verified independent revenue for this seller");
  }
  const transfer = await request(`${testnetMirror}/transactions/${tx}`);
  if (!transfer.ok) throw new Error(`Mirror Node returned HTTP ${transfer.status}`);
  if (verifyTransfer(await transfer.json(), receipt) !== receipt.consensusTimestamp) {
    throw new Error("The seller receipt does not match Hedera Mirror Node");
  }
  return {
    origin: origin.origin, transaction: tx, buyer: receipt.from, seller: receipt.to,
    amountTinybar: receipt.amountTinybar, consensusTimestamp: receipt.consensusTimestamp,
    classification: receipt.classification,
  };
}

export async function verifyRelease(
  base: string, quant: string, forge: string, tokenId: string, get = fetch, commerce?: CommerceEvidence,
) {
  const origin = releaseOrigin(base, Boolean(commerce));
  if (![quant, forge, tokenId].every((id) => isEntityId(id) && id !== "0.0.0") || quant === forge) {
    throw new Error("Use distinct nonzero Quant and Forge accounts and a Hedera token ID");
  }
  const request = releaseRequest(get);
  const local = (path: string) => new URL(path, origin);
  async function read<T>(url: URL | string, label: string): Promise<T> {
    const response = await request(url);
    if (!response.ok) throw new Error(`${label} returned HTTP ${response.status}`);
    return response.json() as Promise<T>;
  }

  async function hcsMessage(publication: FleetPublication) {
    if (!isEntityId(publication.topic) || !/^[1-9]\d*$/.test(publication.sequence)) throw new Error("Invalid HCS message reference");
    const message = await read<{ topic_id?: string; sequence_number?: number; message?: string }>(
      `${testnetMirror}/topics/${publication.topic}/messages/${publication.sequence}`, "HCS message",
    );
    if (message.topic_id !== publication.topic || String(message.sequence_number) !== publication.sequence ||
        typeof message.message !== "string") throw new Error("Mirror Node returned a different HCS message");
    return Buffer.from(message.message, "base64").toString("utf8");
  }

  function epochCommitment(id: number, json: string, message: string) {
    const hash = createHash("sha256").update(json).digest("hex");
    const commitment = JSON.parse(message);
    if (commitment.v !== 1 || commitment.event !== "EPOCH" || commitment.epoch !== id || commitment.decisionSha256 !== hash) {
      throw new Error("The exact saved epoch JSON does not match its HCS commitment");
    }
    return hash;
  }

  async function quote(url: URL, recipient: string, init?: RequestInit) {
    const response = await request(url, init ?? { headers: { Accept: "application/json" } });
    if (response.status !== 402) throw new Error(`${url.pathname} returned HTTP ${response.status}; expected an x402 quote (HTTP 402)`);
    return readHostedHbarQuote(response, url, recipient);
  }

  const health = await read<{
    network?: string; payments?: string; forge?: boolean; paidDecisions?: boolean; standby?: boolean;
  }>(local("/health"), "Health");
  if (health.network === "hedera:testnet" && health.payments === "disabled") {
    throw new Error(`${origin.origin} is a preview with payments disabled; use the paid Hedera testnet origin`);
  }
  if (health.network !== "hedera:testnet" || health.payments !== "x402" || !health.forge || !health.paidDecisions) {
    throw new Error("The hosted health response is missing the Hedera testnet paid Quant or Forge capability");
  }
  if (health.standby === true) throw new Error(`${origin.origin} is a standby with the epoch worker disabled; use the primary paid origin`);
  const control = await read<{ ready?: boolean; paused?: boolean; sequence?: number } | null>(
    local("/api/control"), "Spending control",
  );
  if (!control?.ready || control.paused !== false) throw new Error("The spending control feed is unavailable or paused");

  const forgeEndpoint = local("/a/forge/assess");
  const [dashboard, fleet, quantTerms, forgeTerms, wallet] = await Promise.all([
    request(local("/dashboard/")),
    read<FleetSnapshot>(local("/api/fleet"), "Fleet"),
    quote(local(`/a/quant/tokens/${tokenId}`), quant),
    paidRequestForToken(forgeEndpoint, tokenId, request).then((init) => quote(forgeEndpoint, forge, init)),
    request(local("/api/wallet")),
  ]);
  if (!dashboard.ok || !dashboard.headers.get("content-security-policy")?.includes("script-src 'self'")) {
    throw new Error("The dashboard is unavailable or missing its script policy");
  }

  let walletCheckoutConfigured = false;
  if (wallet.ok) {
    const config = await wallet.json();
    if (config.recipient !== quant || typeof config.projectId !== "string" || !/^[a-f0-9]{32}$/i.test(config.projectId)) {
      throw new Error("The wallet quote configuration lacks a valid WalletConnect project or the expected recipient");
    }
    walletCheckoutConfigured = true;
  } else if (wallet.status !== 404) throw new Error(`Wallet configuration returned HTTP ${wallet.status}`);
  if (commerce?.wallet && !walletCheckoutConfigured) throw new Error("Public checkout evidence requires configured WalletConnect");

  const decision = fleet.decision;
  const publication = fleet.epochPublication;
  if (!decision || !publication) {
    throw new Error("The latest epoch needs an indexed HCS commitment");
  }
  const [savedEpoch, epochMessage] = await Promise.all([
    request(local(`/api/fleet/epochs/${decision.epoch}`)),
    hcsMessage(publication),
  ]);
  if (!savedEpoch.ok) throw new Error("The saved epoch is unavailable");
  const epochJson = await savedEpoch.text();
  if (JSON.stringify(decision) !== epochJson) throw new Error("The fleet summary differs from its saved epoch JSON");
  const epochHash = epochCommitment(decision.epoch, epochJson, epochMessage);

  const lifecycleEpochs = new Map<number, EpochDecision>([[decision.epoch, decision]]);
  const newestEpoch = decision.epoch;
  const genealogyTopic = publication.topic;
  async function lifecycleEpoch(id: number) {
    if (!Number.isSafeInteger(id) || id < 1 || id > newestEpoch) throw new Error("Invalid lifecycle epoch reference");
    const cached = lifecycleEpochs.get(id);
    if (cached) return cached;
    const response = await request(local(`/api/fleet/epochs/${id}`));
    if (!response.ok) throw new Error(`Lifecycle epoch returned HTTP ${response.status}`);
    const json = await response.text();
    const saved: EpochDecision = JSON.parse(json);
    if (saved.epoch !== id || !Array.isArray(saved.accounts)) throw new Error("The lifecycle event points to a different selector epoch");
    const historical = fleet.epochs?.find(({ decision }) => decision.epoch === id)?.publication;
    if (historical) {
      if (historical.topic !== genealogyTopic) throw new Error("The historical epoch uses a different HCS genealogy topic");
      epochCommitment(id, json, await hcsMessage(historical));
    }
    lifecycleEpochs.set(id, saved);
    return saved;
  }

  async function matchLifecycleMessage(message: FleetPublication | null, event: "BOOTSTRAP" | "BIRTH" | "DEATH", item: object) {
    if (!message) return;
    if (message.topic !== genealogyTopic || await hcsMessage(message) !== JSON.stringify({ v: 1, event, ...item })) {
      throw new Error(`Fleet ${event} evidence does not match its HCS message`);
    }
  }

  const bootstrapEvidence = await Promise.all((fleet.bootstraps ?? []).map(async ({ publication: message, ...item }) => {
    if (!isEntityId(item.account) || !isEntityId(item.payer) || !/^[1-9]\d{0,17}$/.test(item.seedTinybar)) {
      throw new Error("The fleet contains invalid team-funded creation evidence");
    }
    const tx = normalizeTransactionId(item.transaction);
    const [record, account] = await Promise.all([
      read<{ transactions?: unknown[] }>(`${testnetMirror}/transactions/${tx}`, "Fleet creation transaction"),
      read<{ account?: string; created_timestamp?: string }>(`${testnetMirror}/accounts/${item.account}`, "Fleet account"),
    ]);
    const { label, payer, seedTinybar } = item;
    const proof = readBootstrapEvidence(record, account, { label, account: item.account, payer, transaction: tx, seedTinybar });
    if (!proof || proof.feeTinybar !== item.feeTinybar || proof.consensusTimestamp !== item.consensusTimestamp) {
      throw new Error(`Fleet creation for ${item.account} does not match Mirror Node`);
    }
    await matchLifecycleMessage(message, "BOOTSTRAP", item);
    return { account: item.account, transaction: tx, publication: message ?? null };
  }));

  const birthEvidence = [];
  for (const { publication: message, ...item } of fleet.births ?? []) {
    if (item.account === null && item.consensusTimestamp === null && !message) continue;
    if (!item.account || !isEntityId(item.account) || !item.consensusTimestamp ||
        !/^[1-9]\d{0,17}$/.test(item.seedTinybar) || !/^0x[0-9a-f]{40}$/i.test(item.wallet)) {
      throw new Error("The fleet contains incomplete parent-funded creation evidence");
    }
    const tx = normalizeTransactionId(item.transaction);
    const [epoch, record, account] = await Promise.all([
      lifecycleEpoch(item.epoch),
      read<{ transactions?: unknown[] }>(`${testnetMirror}/transactions/${tx}`, "Parent-funded creation transaction"),
      read<{ account?: string; created_timestamp?: string; evm_address?: string }>(`${testnetMirror}/accounts/${item.account}`, "Child account"),
    ]);
    const parent = epoch.accounts.find((candidate) => candidate.account === item.parent);
    const candidate = checkBirthFunding(epoch, BigInt(parent?.balanceTinybar ?? "0"));
    const proof = readBirthEvidence(record, { ...item, transaction: tx });
    if (!proof || proof.account !== item.account || proof.timestamp !== item.consensusTimestamp ||
        candidate.parent !== item.parent || candidate.seedTinybar !== item.seedTinybar ||
        candidate.priceTinybar !== item.priceTinybar || !matchesChildAccount(account, item.account, proof.timestamp, item.wallet)) {
      throw new Error(`Parent-funded creation for ${item.account} does not match the selector and Mirror Node`);
    }
    await matchLifecycleMessage(message, "BIRTH", item);
    birthEvidence.push({ account: item.account, transaction: tx, publication: message });
  }

  const retirementEvidence = [];
  for (const { publication: message, ...item } of fleet.retirements ?? []) {
    const tx = normalizeTransactionId(item.transaction);
    const [epoch, record, account] = await Promise.all([
      lifecycleEpoch(item.epoch),
      read<unknown>(`${testnetMirror}/transactions/${tx}`, "Retirement transaction"),
      read<{ account?: string; deleted?: boolean }>(`${testnetMirror}/accounts/${item.account}`, "Retired account"),
    ]);
    const { label, memo } = retirementTarget(epoch, item.account, item.treasury);
    const proof = confirmedRetirement(record, { ...item, transaction: tx, memo });
    if (label !== item.label || account.account !== item.account || account.deleted !== true || !proof ||
        proof.consensusTimestamp !== item.consensusTimestamp || proof.sweptTinybar !== item.sweptTinybar) {
      throw new Error(`Retirement for ${item.account} does not match the selector and Mirror Node`);
    }
    await matchLifecycleMessage(message, "DEATH", item);
    retirementEvidence.push({ account: item.account, transaction: tx, publication: message });
  }

  let snapshot: LedgerSnapshot | undefined;
  for (let attempt = 0; attempt < 3; attempt++) {
    const [book, csv] = await Promise.all([
      read<LedgerSnapshot>(local("/api/ledger"), "Ledger"),
      request(local("/api/ledger.csv")),
    ]);
    if (!csv.ok || !Array.isArray(book.entries)) throw new Error("The ledger or CSV is unavailable");
    if ((await csv.text()) === ledgerCsv(book.entries)) {
      snapshot = book;
      break;
    }
  }
  if (!snapshot) throw new Error("The ledger and CSV consistently disagree");
  if (new Set(snapshot.entries.map((entry) => entry.transaction)).size !== snapshot.entries.length) {
    throw new Error("The ledger repeats a transaction");
  }
  const verified = snapshot.entries.filter((entry) => entry.consensusTimestamp);
  if (!verified.length) throw new Error("The current ledger has no verified payments");
  for (let offset = 0; offset < verified.length; offset += 5) {
    await Promise.all(verified.slice(offset, offset + 5).map(async (receipt) => {
      const tx = normalizeTransactionId(receipt.transaction);
      const observed = await read<unknown>(`${testnetMirror}/transactions/${tx}`, "Hedera transaction");
      if (verifyTransfer(observed, receipt) !== receipt.consensusTimestamp) throw new Error(`Ledger receipt ${tx} does not match Mirror Node`);
    }));
  }

  let checkoutEvidence: { wallet?: SettlementEvidence; forge?: SettlementEvidence } | undefined;
  if (commerce?.wallet) {
    const walletTx = normalizeTransactionId(commerce.wallet);
    const reportSale = verified.find((row) => row.transaction === walletTx && row.to === quant && row.kind === "revenue");
    if (!reportSale?.consensusTimestamp) throw new Error("The wallet transaction is missing from verified Quant revenue");
    const report = await read<{
      transaction?: string; consensusTimestamp?: string; walletReport?: boolean; walletCheckout?: boolean;
    } | null>(local(`/api/ledger/settlements/${walletTx}`), "Wallet report settlement");
    if (report?.transaction !== walletTx || report.consensusTimestamp !== reportSale.consensusTimestamp ||
        (report.walletCheckout !== true && report.walletReport !== true)) {
      throw new Error("The Quant settlement lacks a matching verified wallet checkout");
    }
    checkoutEvidence = { wallet: { transaction: walletTx, consensusTimestamp: reportSale.consensusTimestamp } };
  }
  if (commerce?.forge) {
    const forgeTx = normalizeTransactionId(commerce.forge);
    const forgeSale = verified.find((row) => row.transaction === forgeTx && row.to === forge &&
      row.kind === "revenue" && row.classification === "independent");
    if (!forgeSale?.consensusTimestamp) throw new Error("The Forge transaction is missing from verified independent revenue");
    checkoutEvidence = { ...checkoutEvidence, forge: { transaction: forgeTx, consensusTimestamp: forgeSale.consensusTimestamp } };
  }

  const graded = decision.accounts.filter((agent) => agent.forecastEvidence);
  const forecastChecks = [];
  if (graded.length) {
    const closes = await hbarCloses(Math.floor(Date.now() / 1000), request);
    for (const agent of graded) {
      const evidence = agent.forecastEvidence!;
      const paidAt = Number(evidence.settlementTimestamp.split(".")[0]);
      if (evidence.source !== marketSource || closes.get(evidence.baselineAt) !== evidence.baselineUsd ||
          closes.get(evidence.targetAt) !== evidence.observedUsd || evidence.brier !== gradeForecast(evidence, evidence.observedUsd) ||
          !Number.isFinite(paidAt) || paidAt < evidence.baselineAt || paidAt >= evidence.targetAt ||
          (agent.gradedForecasts === 1 && agent.skill !== skillFromBrier(evidence.brier))) {
        throw new Error(`The forecast evidence for ${agent.label} does not match its reference prices or skill`);
      }
      const transaction = normalizeTransactionId(evidence.settlement);
      const receipt = verified.find((row) => row.transaction === transaction);
      if (!receipt || receipt.to !== agent.account || receipt.kind !== "revenue" ||
          receipt.consensusTimestamp !== evidence.settlementTimestamp) {
        const indexed = await read<{ transactions?: { transaction_id?: string; consensus_timestamp?: string; result?: string;
          name?: string; transfers?: { account?: string; amount?: number }[] }[] }>(
          `${testnetMirror}/transactions/${transaction}`, "Forecast sale",
        );
        if (!indexed.transactions?.some((row) => row.transaction_id === transaction &&
            row.result === "SUCCESS" && row.name === "CRYPTOTRANSFER" && row.consensus_timestamp === evidence.settlementTimestamp &&
            row.transfers?.some((item) => item.account === agent.account && Number.isSafeInteger(item.amount) && item.amount! > 0))) {
          throw new Error(`The forecast for ${agent.label} has no matching Hedera sale`);
        }
      }
      forecastChecks.push({ agent: agent.label, target: evidence.targetAt, brier: evidence.brier, transaction });
    }
  }
  const recentIndependentForgePayments = verified.filter((entry) =>
    entry.classification === "independent" && entry.kind === "revenue" && entry.to === forge).length;
  return {
    origin: origin.origin, usesHttps: origin.protocol === "https:", walletCheckoutConfigured, controlSequence: control.sequence,
    quant: quantTerms, forge: forgeTerms, verifiedLedgerRows: verified.length, pendingLedgerRows: snapshot.entries.length - verified.length,
    externalPayers: snapshot.externalPayerCount, recentIndependentForgePayments,
    bootstrapEvidence, birthEvidence, retirementEvidence, forecastChecks, checkoutEvidence,
    epoch: { id: decision.epoch, sha256: epochHash, topic: publication.topic, sequence: publication.sequence },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { positionals, values } = parseArgs({ allowPositionals: true,
      options: { "wallet-settlement": { type: "string" }, "forge-settlement": { type: "string" },
        "outside-settlement": { type: "string" } },
    });
    const [base, quant, forge, tokenId = "0.0.1183558", extra] = positionals;
    const { "wallet-settlement": wallet, "forge-settlement": outside, "outside-settlement": firstSale } = values;
    if (firstSale !== undefined) {
      if (!base || !quant || !firstSale || positionals.length !== 2 || wallet !== undefined || outside !== undefined) {
        throw new Error("Usage: pnpm release:verify <origin> <seller-account> --outside-settlement <tx>");
      }
      console.log(JSON.stringify(await verifyOutsidePurchase(base, quant, firstSale), null, 2));
    } else {
      if (!base || !quant || !forge || extra || wallet === "" || outside === "") {
        throw new Error("Usage: pnpm release:verify <origin> <quant-account> <forge-account> [token-id] [--wallet-settlement <tx>] [--forge-settlement <tx>]");
      }
      const commerce = wallet || outside ? { wallet, forge: outside } : undefined;
      console.log(JSON.stringify(await verifyRelease(base, quant, forge, tokenId, fetch, commerce), null, 2));
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Clade release check failed");
    process.exitCode = 1;
  }
}
