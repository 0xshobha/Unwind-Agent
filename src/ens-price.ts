import { pathToFileURL } from "node:url";
import { BaseError, TransactionNotFoundError, TransactionReceiptNotFoundError, encodeFunctionData, getAddress, isHash, isHex,
  keccak256, parseAbi, parseTransaction, toHex, type Address, type Hash, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import type { EpochDecision } from "./contracts.ts";
import { sepolia } from "viem/chains";
import { packetToBytes } from "viem/ens";
import { getAgentName, networkClient, universalResolver, validPrice } from "./ens.ts";
import { updateGeneratedSecret } from "./env-file.ts";
import { openLedger } from "./ledger.ts";
import { epochSeconds } from "./selector.ts";

const priceKey = "eth.clade.price";
const priceRole = 1n << 4n;
const resolverAbi = parseAbi([
  "function ROOT_RESOURCE() view returns (uint256)",
  "function roles(uint256 resource, address account) view returns (uint256)",
  "function setText(bytes name, string key, string value)",
]);

export function ensPriceCall(name: string, namespace: string, resolver: Address, nextPrice: string) {
  return {
    to: resolver,
    data: encodeFunctionData({ abi: resolverAbi, functionName: "setText",
      args: [toHex(packetToBytes(getAgentName(name, namespace))), priceKey, validPrice(nextPrice)],
    }),
  };
}

export function ensPriceEpoch(timestamp: bigint) {
  const window = timestamp / BigInt(epochSeconds);
  if (window < 1n || window > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("Invalid price transaction timestamp");
  return Number(window) - 1;
}

type Client = ReturnType<typeof networkClient>;
type Ledger = ReturnType<typeof openLedger>;
type DecisionAgent = EpochDecision["accounts"][number];
type PriceDelegate = { label: string; resolver: Address; delegate: Address };

async function checkPrice(client: Client, namespace: string, identity: PriceDelegate, agent: DecisionAgent, blockNumber?: bigint) {
  const { label, resolver, delegate } = identity;
  const name = getAgentName(`${label}.${namespace}`, namespace);
  const lookup = { name, universalResolverAddress: universalResolver, strict: true, blockNumber } as const;
  const [resolved, account, current, root] = await Promise.all([
    client.getEnsResolver(lookup),
    client.getEnsText({ ...lookup, key: "eth.clade.hedera-account" }),
    client.getEnsText({ ...lookup, key: priceKey }),
    client.readContract({ address: resolver, abi: resolverAbi, functionName: "ROOT_RESOURCE", blockNumber }),
  ]);
  if (resolved !== resolver || account !== agent.account) throw new Error("The dedicated resolver and Hedera account must match the selector");
  const resource = BigInt(keccak256(toHex(priceKey)));
  const [rootRoles, priceRoles] = await Promise.all([root, resource].map((id) =>
    client.readContract({ address: resolver, abi: resolverAbi, functionName: "roles", args: [id, delegate], blockNumber })));
  if (rootRoles !== 0n || priceRoles !== priceRole) throw new Error("Use a delegate with only the scoped price setter role");
  return { name, account, current, call: ensPriceCall(name, namespace, resolver, agent.nextPriceTinybar) };
}

async function finalizedPrice(client: Client, hash: Hash) {
  const receipt = await client.getTransactionReceipt({ hash }).catch((error: unknown) => {
    if (error instanceof TransactionReceiptNotFoundError) return;
    throw error;
  });
  if (!receipt) return;
  if (receipt.transactionHash !== hash) throw new Error("Unexpected Sepolia receipt hash");
  const finalized = await client.getBlock({ blockTag: "finalized" });
  if (receipt.blockNumber > finalized.number) return;
  const block = await client.getBlock({ blockNumber: receipt.blockNumber });
  if (block.hash !== receipt.blockHash) return;
  return { receipt, block };
}

async function queuePriceProof(client: Client, state: Ledger, audit: Ledger, namespace: string, identity: PriceDelegate,
  hash: Hash, mined: NonNullable<Awaited<ReturnType<typeof finalizedPrice>>>) {
  const { receipt, block } = mined;
  const epoch = ensPriceEpoch(block.timestamp);
  const agent = state.epoch(epoch)?.accounts.find((entry) => entry.label === identity.label);
  if (agent?.action !== "keep") throw new Error("No active selector price for this agent");
  const transaction = await client.getTransaction({ hash });
  const { name, account, current, call } = await checkPrice(client, namespace, identity, agent, block.number);
  if (receipt.status !== "success" || transaction.blockHash !== receipt.blockHash || transaction.blockNumber !== receipt.blockNumber ||
      transaction.to !== identity.resolver || transaction.from !== identity.delegate || transaction.input !== call.data ||
      transaction.value !== 0n || current !== agent.nextPriceTinybar) {
    throw new Error("The confirmed write does not match the selector price for its epoch");
  }
  audit.recordMarketEvent(hash, block.timestamp.toString(), {
    event: "PRICE", epoch, name, account, priceTinybar: current, sepoliaTx: hash,
  });
  console.log(JSON.stringify({ epoch, name, priceTinybar: current, sepoliaTx: hash }));
}

export function ensPriceDelegates(raw: string) {
  let roster: unknown;
  try { roster = JSON.parse(raw); } catch { throw new Error("Invalid ENS price delegate roster"); }
  if (!Array.isArray(roster) || !roster.length || roster.length > 8) throw new Error("Configure one to eight ENS price delegates");
  const labels = new Set<string>();
  const resolvers = new Set<Address>();
  const delegates = new Set<Address>();
  return roster.map((entry: unknown) => {
    const { label, resolver, privateKey } = (entry ?? {}) as Record<string, unknown>;
    if (typeof label !== "string" || !/^(forge|quant(?:-[a-z0-9][a-z0-9-]{0,23})?)$/.test(label) ||
        typeof resolver !== "string" || !/^0x[a-f0-9]{40}$/i.test(resolver) || /^0x0{40}$/i.test(resolver) ||
        typeof privateKey !== "string" || !/^0x[a-f0-9]{64}$/i.test(privateKey)) throw new Error("Invalid ENS price delegate entry");
    const address = getAddress(resolver);
    let signer;
    try { signer = privateKeyToAccount(privateKey as Hex); } catch { throw new Error("Invalid ENS price delegate key"); }
    if (labels.has(label) || resolvers.has(address) || delegates.has(signer.address)) throw new Error("ENS price delegates must use distinct labels, resolvers and signing keys");
    labels.add(label);
    resolvers.add(address);
    delegates.add(signer.address);
    return { label, resolver: address, delegate: signer.address, signer };
  });
}

export async function ensureEnsPriceDelegate(label: string, resolver: Address, path?: string) {
  const raw = await updateGeneratedSecret("CLADE_ENS_PRICE_DELEGATES", (current) => {
    const existing = current ? ensPriceDelegates(current) : [];
    const found = existing.find((entry) => entry.label === label);
    if (found) {
      if (found.resolver !== resolver) throw new Error("Stored delegate points at a different resolver");
      return current!;
    }
    const entries = current ? JSON.parse(current) as unknown[] : [];
    const next = JSON.stringify([...entries, { label, resolver, privateKey: generatePrivateKey() }]);
    ensPriceDelegates(next);
    return next;
  }, path);
  return ensPriceDelegates(raw).find((entry) => entry.label === label)!.signer;
}

export const ensPriceWindowOpen = (epoch: number, now = BigInt(Math.floor(Date.now() / 1000))) =>
  ensPriceEpoch(now) === epoch && now % BigInt(epochSeconds) < BigInt(epochSeconds - 120);

async function relayPrice(client: Client, hash: Hash, signed: Hex) {
  try {
    if (await client.sendRawTransaction({ serializedTransaction: signed }) !== hash) throw new Error();
  } catch {
    // Providers vary in their treatment of duplicate raw transactions. Keep the saved hash.
    throw new Error(`Price submission awaits reconciliation for ${hash}`);
  }
  console.log(JSON.stringify({ state: "submitted", sepoliaTx: hash }));
}

async function autoPrice(client: Client, state: Ledger, audit: Ledger, namespace: string, spendingAllowed: boolean) {
  const { CLADE_ENS_PRICE_DELEGATES: raw, CLADE_ENS_PRICE_MAX_FEE_WEI: feeLimit, CLADE_SEPOLIA_RPC: rpc } = process.env;
  if (!raw || !feeLimit || !/^[1-9]\d{0,17}$/.test(feeLimit) || !rpc) throw new Error("Configure the ENS price delegate roster, Sepolia RPC and fee cap");
  await runEnsPriceCycle(client, state, audit, namespace, ensPriceDelegates(raw), BigInt(feeLimit), spendingAllowed);
}

export async function runEnsPriceCycle(client: Client, state: Ledger, audit: Ledger, namespace: string,
  roster: ReturnType<typeof ensPriceDelegates>, feeLimit: bigint, spendingAllowed: boolean,
  clock = () => BigInt(Math.floor(Date.now() / 1000))) {
  const pending = audit.pendingEnsPrices();
  const decision = state.latestEpoch();
  const results = await Promise.allSettled([
    ...pending.map(async (attempt) => {
      const mined = await finalizedPrice(client, attempt.hash);
      if (mined) {
        if (mined.receipt.status === "reverted") audit.finishEnsPrice(attempt.hash, "reverted");
        else if (ensPriceEpoch(mined.block.timestamp) !== attempt.epoch) {
          audit.finishEnsPrice(attempt.hash, "late");
          console.error(`ENS price write ${attempt.hash} landed outside its epoch`);
        } else {
          await queuePriceProof(client, state, audit, namespace, attempt, attempt.hash, mined);
          audit.finishEnsPrice(attempt.hash, "verified");
        }
      } else {
        const visible = await client.getTransaction({ hash: attempt.hash }).catch((error: unknown) => {
          if (error instanceof TransactionNotFoundError) return;
          throw error;
        });
        if (visible) return;
        const { nonce, gas, maxFeePerGas } = parseTransaction(attempt.signed);
        const finalizedNonce = await client.getTransactionCount({ address: attempt.delegate, blockTag: "finalized" });
        if (nonce !== undefined && finalizedNonce > nonce) {
          audit.finishEnsPrice(attempt.hash, "replaced");
        } else if (spendingAllowed && ensPriceWindowOpen(attempt.epoch, clock()) && gas && maxFeePerGas &&
            gas * maxFeePerGas <= feeLimit && roster.some(({ label, resolver, delegate }) =>
              label === attempt.label && resolver === attempt.resolver && delegate === attempt.delegate)) {
          // Rebroadcast has the original signature and nonce. A fresh transaction is never substituted.
          await relayPrice(client, attempt.hash, attempt.signed);
        }
      }
    }),
    ...roster.map(async (identity) => {
      if (!spendingAllowed || !decision || !ensPriceWindowOpen(decision.epoch, clock()) ||
          pending.some(({ label, delegate }) => label === identity.label || delegate === identity.delegate)) return;
      const agent = decision.accounts.find(({ label }) => label === identity.label);
      if (agent?.action !== "keep") return;
      const { current, call } = await checkPrice(client, namespace, identity, agent);
      if (current === agent.nextPriceTinybar) return;
      const request = await client.prepareTransactionRequest({
        ...call, account: identity.signer, chain: sepolia, value: 0n, type: "eip1559",
      });
      if (!request.gas || !request.maxFeePerGas || request.gas * request.maxFeePerGas > feeLimit) {
        throw new Error(`ENS price write exceeds the fee cap for ${identity.label}`);
      }
      if (!ensPriceWindowOpen(decision.epoch, clock())) return;
      const signed = await identity.signer.signTransaction(request);
      const hash = keccak256(signed);
      const { label, resolver, delegate } = identity;
      if (audit.prepareEnsPrice({ label, resolver, delegate, hash, epoch: decision.epoch, signed })) {
        await relayPrice(client, hash, signed);
      }
    }),
  ]);
  const failures = results.filter((result) => result.status === "rejected");
  if (failures.length) throw new Error(`${failures.length} ENS price operation(s) need reconciliation or configuration review`);
}

async function run() {
  const [label, resolver, delegate, proof, extra] = process.argv.slice(2);
  const { CLADE_ENS_ROOT: namespace, CLADE_SELECTOR_PATH: selectorPath, CLADE_MARKET_LEDGER_PATH: marketPath } = process.env;
  if (!label || !namespace || !selectorPath) throw new Error("Configure the ENS namespace and selector ledger");
  const client = networkClient();
  if (await client.getChainId() !== sepolia.id) throw new Error("Use a Sepolia RPC for ENS");
  const state = openLedger(selectorPath, new Set(), new Set());
  const audit = marketPath ? openLedger(marketPath, new Set(), new Set()) : undefined;
  try {
    if (label === "--auto" && (!resolver || resolver === "--observe") && !delegate && audit) {
      await autoPrice(client, state, audit, namespace, resolver !== "--observe");
      return;
    }
    if (!resolver || !delegate || extra) throw new Error("Usage: pnpm ens:price <label> <dedicated-resolver> <delegate> [finalized-sepolia-hash]");
    const identity = { label, resolver: getAddress(resolver), delegate: getAddress(delegate) };
    if (proof) {
      if (!isHex(proof) || !isHash(proof) || !audit) throw new Error("Use a Sepolia transaction hash and set CLADE_MARKET_LEDGER_PATH");
      const hash = proof.toLowerCase() as Hash;
      const mined = await finalizedPrice(client, hash);
      if (!mined || mined.receipt.status !== "success") throw new Error("Wait for a successful, finalized Sepolia price transaction");
      await queuePriceProof(client, state, audit, namespace, identity, hash, mined);
      return;
    }
    const decision = state.latestEpoch();
    const agent = decision?.accounts.find((entry) => entry.label === label);
    if (!decision || agent?.action !== "keep") throw new Error("No active selector price for this agent");
    const { current, call, name } = await checkPrice(client, namespace, identity, agent);
    if (current === agent.nextPriceTinybar) throw new Error("The ENS price already matches the latest decision");
    await client.call({ ...call, account: identity.delegate });
    console.log(JSON.stringify({ chainId: sepolia.id, epoch: decision.epoch, name, from: identity.delegate, ...call, value: "0" }));
  } finally {
    audit?.close();
    state.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { await run(); } catch (error) {
    console.error(error instanceof BaseError ? error.name : error instanceof Error ? error.message : "Could not prepare ENS price");
    process.exitCode = 1;
  }
}
