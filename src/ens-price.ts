import { pathToFileURL } from "node:url";
import { encodeFunctionData, getAddress, isHash, isHex, keccak256, parseAbi, toHex, type Address } from "viem";
import { sepolia } from "viem/chains";
import { packetToBytes } from "viem/ens";
import { getAgentName, networkClient, universalResolver, validPrice } from "./ens.ts";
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

async function run() {
  const [label, resolverInput, delegateInput, proof, extra] = process.argv.slice(2);
  const { CLADE_ENS_ROOT: namespace, CLADE_SELECTOR_PATH: selectorPath, CLADE_MARKET_LEDGER_PATH: marketPath } = process.env;
  if (!label || !resolverInput || !delegateInput || !namespace || !selectorPath || extra) {
    throw new Error("Set CLADE_ENS_ROOT and CLADE_SELECTOR_PATH, then run pnpm ens:price <label> <dedicated-resolver> <delegate> [confirmed-sepolia-hash]");
  }
  const client = networkClient();
  if (await client.getChainId() !== sepolia.id) throw new Error("Use a Sepolia RPC for ENS");
  let mined;
  if (proof) {
    if (!isHex(proof) || !isHash(proof) || !marketPath) throw new Error("Use a Sepolia transaction hash and set CLADE_MARKET_LEDGER_PATH");
    const [transaction, receipt, finalized] = await Promise.all([
      client.getTransaction({ hash: proof }), client.getTransactionReceipt({ hash: proof }),
      client.getBlock({ blockTag: "finalized" }),
    ]);
    if (receipt.status !== "success" || receipt.blockNumber > finalized.number ||
        transaction.blockHash !== receipt.blockHash || transaction.blockNumber !== receipt.blockNumber) {
      throw new Error("Wait for a successful, finalized Sepolia price transaction");
    }
    const block = await client.getBlock({ blockNumber: receipt.blockNumber });
    if (block.hash !== receipt.blockHash) throw new Error("The Sepolia price transaction is outside the canonical chain");
    mined = { transaction, block, hash: proof.toLowerCase(), marketPath };
  }
  const ledger = openLedger(selectorPath, new Set(), new Set());
  let decision: ReturnType<typeof ledger.latestEpoch>;
  try {
    decision = mined ? ledger.epoch(ensPriceEpoch(mined.block.timestamp)) : ledger.latestEpoch();
  } finally { ledger.close(); }
  const agent = decision?.accounts.find((entry) => entry.label === label);
  if (!decision || agent?.action !== "keep") throw new Error("No active selector price for this agent");

  const name = getAgentName(`${label}.${namespace}`, namespace);
  const to = getAddress(resolverInput);
  const delegate = getAddress(delegateInput);
  const call = ensPriceCall(name, namespace, to, agent.nextPriceTinybar);
  const atBlock = mined ? { blockNumber: mined.block.number } : {};
  const lookup = { name, universalResolverAddress: universalResolver, strict: true, ...atBlock } as const;
  const [resolved, account, current, root] = await Promise.all([
    client.getEnsResolver(lookup),
    client.getEnsText({ ...lookup, key: "eth.clade.hedera-account" }),
    client.getEnsText({ ...lookup, key: priceKey }),
    client.readContract({ address: to, abi: resolverAbi, functionName: "ROOT_RESOURCE", ...atBlock }),
  ]);
  if (resolved !== to || account !== agent.account) throw new Error("The dedicated resolver and Hedera account must match the selector");
  const resource = BigInt(keccak256(toHex(priceKey)));
  const [rootRoles, priceRoles] = await Promise.all([root, resource].map((id) =>
    client.readContract({ address: to, abi: resolverAbi, functionName: "roles", args: [id, delegate], ...atBlock })));
  if (rootRoles !== 0n || priceRoles !== priceRole) throw new Error("Use a delegate with only the scoped price setter role");

  if (!mined) {
    if (current === agent.nextPriceTinybar) throw new Error("The ENS price already matches the latest decision");
    await client.call({ ...call, account: delegate });
    console.log(JSON.stringify({ chainId: sepolia.id, epoch: decision.epoch, name, from: delegate, ...call, value: "0" }));
    return;
  }
  const { transaction, block, hash } = mined;
  if (transaction.to !== to || transaction.from !== delegate || transaction.input !== call.data ||
      transaction.value !== 0n || current !== agent.nextPriceTinybar) throw new Error("The confirmed write does not match the selector price for its epoch");
  const audit = openLedger(mined.marketPath, new Set(), new Set());
  try {
    audit.recordMarketEvent(hash, block.timestamp.toString(), {
      event: "PRICE", epoch: decision.epoch, name, account, priceTinybar: current, sepoliaTx: hash,
    });
  } finally { audit.close(); }
  console.log(JSON.stringify({ epoch: decision.epoch, name, priceTinybar: current, sepoliaTx: hash }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { await run(); } catch (error) {
    console.error(error instanceof Error ? error.message : "Could not prepare ENS price");
    process.exitCode = 1;
  }
}
