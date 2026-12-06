// pnpm ens:setup <root.eth> [--send]
//
// Creates Clade's ENSv2 namespace on Sepolia and publishes each agent's records, from live facts only:
//   1. a UserRegistry for the root's subnames (owned by the Sepolia wallet)
//   2. the root .eth name, rented through the official ETHRegistrar (commit, wait, register)
//   3. one PermissionedResolver per agent, created with its records in the same transaction
//   4. <agent>.<root> registered in the UserRegistry, pointing at that agent's resolver
// Agent records come from the ERC-8004 identity on Hedera testnet, Mirror Node and the agent's live x402 quote.
// Without --send it only reports what it would do. Every step is skipped when the chain already shows it done,
// so a rerun continues where it stopped. Results are written back into .env.
import { parseArgs } from "node:util";
import { BaseError, createWalletClient, getAddress, http, keccak256, zeroAddress, zeroHash, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import { readHostedHbarQuote, paidRequestForToken } from "./buyer.ts";
import { agentRecordCalls, discoverAgent, networkClient, universalResolver } from "./ens.ts";
import {
  ensV2, erc20Abi, ethLabel, factoryAbi, oneYear, proxySalt, registrarAbi, registryAbi,
  resolverInit, subnameRoles, userRegistryInit,
} from "./ens-v2.ts";
import { setEnvValues } from "./env-file.ts";
import { identityAbi, identityClient, identityRegistry, paymentEndpoint } from "./identity.ts";

const etherscan = (hash: Hex) => `https://sepolia.etherscan.io/tx/${hash}`;
const agents = [
  { label: "quant", path: "/a/quant/decide", idEnv: "CLADE_QUANT_AGENT_ID", accountEnv: "CLADE_QUANT_ACCOUNT", resolverEnv: "CLADE_ENS_QUANT_RESOLVER" },
  { label: "forge", path: "/a/forge/assess", idEnv: "CLADE_FORGE_AGENT_ID", accountEnv: "CLADE_FORGE_ACCOUNT", resolverEnv: "CLADE_ENS_FORGE_RESOLVER" },
] as const;

function required(name: string) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Set ${name} in .env`);
  return value;
}

// Everything an agent's ENS records must say, read from the agent's ERC-8004 identity and its live quote.
async function agentFacts(agent: (typeof agents)[number], root: string, origin: string) {
  const id = BigInt(required(agent.idEnv));
  const account = required(agent.accountEnv);
  const hedera = identityClient();
  const [wallet, uri] = await Promise.all([
    hedera.readContract({ address: identityRegistry, abi: identityAbi, functionName: "getAgentWallet", args: [id] }),
    hedera.readContract({ address: identityRegistry, abi: identityAbi, functionName: "tokenURI", args: [id] }),
  ]);
  const registration = JSON.parse(Buffer.from(uri.slice(uri.indexOf(",") + 1), "base64").toString("utf8"));
  const endpoint = paymentEndpoint(`${origin}${agent.path}`);
  const init = await paidRequestForToken(endpoint, "0.0.1183558");
  const quote = readHostedHbarQuote(
    await fetch(endpoint, { ...init, redirect: "error", signal: AbortSignal.timeout(10_000) }), endpoint, account,
  );
  if (typeof registration?.description !== "string" || !registration.description) throw new Error(`${agent.label}: ERC-8004 registration has no description`);
  const records = await agentRecordCalls({
    name: `${agent.label}.${root}`, namespace: root, endpoint: endpoint.href, price: quote.amountTinybar,
    wallet: getAddress(wallet), id: String(id), context: registration.description, status: "active",
  });
  if (records.recipient !== account) throw new Error(`${agent.label}: ${agent.accountEnv} does not match the identity wallet's Hedera account`);
  return { ...agent, id, wallet: getAddress(wallet), ...records };
}

async function setup() {
  const { positionals, values } = parseArgs({ args: process.argv.slice(2), allowPositionals: true, options: { send: { type: "boolean" } } });
  const [root, extra] = positionals;
  if (!root || extra) throw new Error("Usage: pnpm ens:setup <root.eth> [--send]");
  const label = ethLabel(root);
  const send = values.send === true;
  const key = required("CLADE_SEPOLIA_PRIVATE_KEY");
  if (!/^0x[0-9a-fA-F]{64}$/.test(key)) throw new Error("CLADE_SEPOLIA_PRIVATE_KEY must be 0x followed by 64 hex characters");
  const account = privateKeyToAccount(key as Hex);
  const me = account.address;
  const origin = new URL(required("CLADE_PUBLIC_ORIGIN")).origin;

  const client = networkClient();
  if (await client.getChainId() !== sepolia.id) throw new Error("CLADE_SEPOLIA_RPC must be a Sepolia RPC");
  const wallet = createWalletClient({ chain: sepolia, account, transport: http(process.env.CLADE_SEPOLIA_RPC, { timeout: 15_000 }) });
  const sent: { step: string; hash: Hex; etherscan: string }[] = [];
  const planned: string[] = [];

  // Simulate first so a call that would revert never costs gas, then send and wait for success.
  async function tx(step: string, request: Parameters<typeof client.simulateContract>[0]) {
    if (!send) { planned.push(step); return; }
    const { request: checked } = await client.simulateContract({ ...request, account });
    const hash = await wallet.writeContract(checked as Parameters<typeof wallet.writeContract>[0]);
    console.log(`${step}: ${etherscan(hash)}`);
    const receipt = await client.waitForTransactionReceipt({ hash, timeout: 180_000 });
    if (receipt.status !== "success") throw new Error(`${step} reverted: ${etherscan(hash)}`);
    sent.push({ step, hash, etherscan: etherscan(hash) });
  }
  const hasCode = async (address: Address) => ((await client.getCode({ address })) ?? "0x") !== "0x";
  const read = client.readContract.bind(client) as typeof client.readContract;

  console.log(`ENS setup for ${root} from ${me} (${send ? "SENDING" : "dry run, add --send to execute"})`);
  const facts = [];
  for (const agent of agents) facts.push(await agentFacts(agent, root, origin));
  for (const fact of facts) console.log(`  ${fact.name}: agent ${fact.id}, wallet ${fact.wallet}, Hedera ${fact.recipient}, price ${fact.text["eth.clade.price"]} tinybar`);

  // 1. Subname registry
  const registrySalt = proxySalt(`user-registry:${root}`);
  const userRegistry = await read({ address: ensV2.verifiableFactory, abi: factoryAbi, functionName: "predictProxyAddress", args: [me, registrySalt] });
  if (!(await hasCode(userRegistry))) {
    await tx(`create UserRegistry ${userRegistry}`, {
      address: ensV2.verifiableFactory, abi: factoryAbi, functionName: "deployProxy",
      args: [ensV2.userRegistryImpl, registrySalt, userRegistryInit(me)],
    });
  }

  // 2. Root .eth name
  const currentSub = await read({ address: ensV2.ethRegistry, abi: registryAbi, functionName: "getSubregistry", args: [label] });
  if (getAddress(currentSub) !== userRegistry) {
    if (!(await read({ address: ensV2.ethRegistrar, abi: registrarAbi, functionName: "isAvailable", args: [label] }))) {
      throw new Error(`${root} is already registered and does not point at ${userRegistry}. Stopping without changes.`);
    }
    const [base, premium] = await read({ address: ensV2.ethRegistrar, abi: registrarAbi, functionName: "getRegisterPrice", args: [label, oneYear, ensV2.mockUsdc] });
    const price = base + premium;
    console.log(`  ${root} rent for 1 year: ${price} MockUSDC base units (6 decimals)`);
    const balance = await read({ address: ensV2.mockUsdc, abi: erc20Abi, functionName: "balanceOf", args: [me] });
    if (balance < price) await tx(`mint ${price - balance} MockUSDC (ENS Sepolia rent token)`, {
      address: ensV2.mockUsdc, abi: erc20Abi, functionName: "mint", args: [me, price - balance],
    });
    const allowance = await read({ address: ensV2.mockUsdc, abi: erc20Abi, functionName: "allowance", args: [me, ensV2.ethRegistrar] });
    if (allowance < price) await tx(`approve ETHRegistrar for ${price} MockUSDC`, {
      address: ensV2.mockUsdc, abi: erc20Abi, functionName: "approve", args: [ensV2.ethRegistrar, price],
    });
    // A secret only this wallet can reproduce, so a rerun can finish an earlier commitment. Never printed.
    const secret = keccak256(await account.signMessage({ message: `Clade ENSv2 registration secret for ${root}` }));
    const commitment = await read({
      address: ensV2.ethRegistrar, abi: registrarAbi, functionName: "makeCommitment",
      args: [label, me, secret, userRegistry, zeroAddress, oneYear, zeroHash],
    });
    const [minAge, maxAge] = await Promise.all([
      read({ address: ensV2.ethRegistrar, abi: registrarAbi, functionName: "MIN_COMMITMENT_AGE" }),
      read({ address: ensV2.ethRegistrar, abi: registrarAbi, functionName: "MAX_COMMITMENT_AGE" }),
    ]);
    let committedAt = await read({ address: ensV2.ethRegistrar, abi: registrarAbi, functionName: "commitmentAt", args: [commitment] });
    const now = (await client.getBlock()).timestamp;
    if (committedAt === 0n || now > committedAt + maxAge) {
      await tx(`commit to ${root}`, { address: ensV2.ethRegistrar, abi: registrarAbi, functionName: "commit", args: [commitment] });
      if (send) committedAt = await read({ address: ensV2.ethRegistrar, abi: registrarAbi, functionName: "commitmentAt", args: [commitment] });
    }
    if (send) {
      console.log(`  waiting ${minAge}s commitment age…`);
      while ((await client.getBlock()).timestamp <= committedAt + minAge) await new Promise((resolve) => setTimeout(resolve, 6000));
    }
    await tx(`register ${root} for 1 year`, {
      address: ensV2.ethRegistrar, abi: registrarAbi, functionName: "register",
      args: [label, me, secret, userRegistry, zeroAddress, oneYear, ensV2.mockUsdc, zeroHash],
    });
  }
  const expiry = send || getAddress(currentSub) === userRegistry
    ? await read({ address: ensV2.ethRegistry, abi: registryAbi, functionName: "findExpiry", args: [label] })
    : 0n;

  // 3 + 4. One resolver per agent, created with its records, then the subname.
  const resolvers: Record<string, Address> = {};
  for (const fact of facts) {
    const salt = proxySalt(`resolver:${fact.name}`);
    const resolver = await read({ address: ensV2.verifiableFactory, abi: factoryAbi, functionName: "predictProxyAddress", args: [me, salt] });
    resolvers[fact.resolverEnv] = resolver;
    if (!(await hasCode(resolver))) {
      await tx(`create resolver for ${fact.name} with its records ${resolver}`, {
        address: ensV2.verifiableFactory, abi: factoryAbi, functionName: "deployProxy",
        args: [ensV2.permissionedResolverImpl, salt, resolverInit(me, fact.calls)],
      });
    }
    const pointed = send || (await hasCode(userRegistry))
      ? await read({ address: userRegistry, abi: registryAbi, functionName: "getResolver", args: [fact.label] }).catch(() => zeroAddress)
      : zeroAddress;
    if (getAddress(pointed) !== resolver) {
      if (pointed !== zeroAddress) throw new Error(`${fact.name} already points at another resolver ${pointed}. Stopping.`);
      await tx(`register ${fact.name}`, {
        address: userRegistry, abi: registryAbi, functionName: "register",
        args: [fact.label, me, zeroAddress, resolver, subnameRoles, expiry],
      });
    }
  }

  if (!send) {
    console.log(JSON.stringify({ wallet: me, userRegistry, resolvers, wouldSend: planned }, null, 2));
    return;
  }

  // Bring records up to date if a resolver already existed with older values.
  for (const fact of facts) {
    const resolver = resolvers[fact.resolverEnv]!;
    const lookup = { name: fact.name, universalResolverAddress: universalResolver } as const;
    const stale = [];
    for (const [key, value] of Object.entries(fact.text)) if (await client.getEnsText({ ...lookup, key }) !== value) stale.push(key);
    if (stale.length) {
      await tx(`update ${fact.name} records (${stale.join(", ")})`, {
        address: resolver, abi: [{ type: "function", name: "multicall", stateMutability: "nonpayable", inputs: [{ type: "bytes[]", name: "data" }], outputs: [{ type: "bytes[]", name: "" }] }],
        functionName: "multicall", args: [fact.calls],
      });
    }
  }

  await setEnvValues({ CLADE_ENS_ROOT: root, CLADE_ENS_USER_REGISTRY: userRegistry, ...resolvers });
  console.log(`Updated .env: CLADE_ENS_ROOT, CLADE_ENS_USER_REGISTRY, ${Object.keys(resolvers).join(", ")}`);

  // Proof: resolve each agent through the live Universal Resolver exactly as a buyer would.
  const discovered = [];
  for (const fact of facts) discovered.push(await discoverAgent(fact.name, root, origin));
  console.log(JSON.stringify({ wallet: me, root, userRegistry, resolvers, expiry: String(expiry), transactions: sent, discovered }, null, 2));
}

try {
  await setup();
} catch (error) {
  // shortMessage keeps the revert reason but never echoes call arguments (the commit secret is one).
  console.error(error instanceof BaseError ? error.shortMessage : error instanceof Error ? error.message : "ENS setup failed");
  process.exitCode = 1;
}
