import { parseArgs } from "node:util";
import { createWalletClient, getAddress, http, isHash, isHex, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { hederaTestnet } from "viem/chains";
import { cladeIdentity, identityAbi, identityClient, identityRegistry, paymentEndpoint, registeredEndpoint, registrationFromReceipt,
  verifyIdentityQuote, verifyIdentityWallet } from "./identity.ts";
import { setEnvValues } from "./env-file.ts";

// --agent quant|forge signs with that agent's own key from .env and records its agentId there.
const agentKeys = { quant: "CLADE_QUANT_PRIVATE_KEY", forge: "CLADE_FORGE_PRIVATE_KEY" } as const;
const agentIds = { quant: "CLADE_QUANT_AGENT_ID", forge: "CLADE_FORGE_AGENT_ID" } as const;

async function identityProof(client: ReturnType<typeof identityClient>, hash: Hex) {
  const [receipt, transaction] = await Promise.all([
    client.getTransactionReceipt({ hash }),
    client.getTransaction({ hash }),
  ]);
  const { owner, id, uri } = registrationFromReceipt(receipt, transaction);
  const endpoint = registeredEndpoint(uri);
  const current = await verifyIdentityWallet(id, owner, endpoint);
  if (current !== uri) throw new Error("The agent's registry metadata changed after this registration");
  return {
    chainId: hederaTestnet.id, registry: identityRegistry, owner, agentId: String(id),
    endpoint: endpoint.href, hash, hashscan: `https://hashscan.io/testnet/transaction/${hash}`,
  };
}

async function register() {
  const args = process.argv.slice(2);
  const client = identityClient();
  if (args[0] === "--verify") {
    const hash = args[1];
    if (args.length !== 2 || !hash || !isHex(hash) || !isHash(hash)) throw new Error("Use a Hedera testnet EVM transaction hash");
    if (await client.getChainId() !== hederaTestnet.id) throw new Error("Use a Hedera testnet RPC");
    console.log(JSON.stringify(await identityProof(client, hash), null, 2));
    return;
  }
  const { positionals, values } = parseArgs({ args, allowPositionals: true,
    options: { send: { type: "boolean" }, ens: { type: "string" }, agent: { type: "string" } },
  });
  const [endpointValue, ownerValue] = positionals;
  if (positionals.length !== 2 || !endpointValue || !ownerValue) {
    throw new Error("Usage: pnpm identity:register <HTTPS endpoint> <agent wallet address> [--agent quant|forge] [--ens <subname>] [--send]");
  }
  const agent = values.agent;
  if (agent !== undefined && agent !== "quant" && agent !== "forge") throw new Error("--agent must be quant or forge");
  if (await client.getChainId() !== hederaTestnet.id) throw new Error("Use a Hedera testnet RPC");

  const endpoint = paymentEndpoint(endpointValue);
  const owner = getAddress(ownerValue);
  const { registration, uri } = cladeIdentity(endpoint, values.ens);
  const { request, result } = await client.simulateContract({
    address: identityRegistry, abi: identityAbi, functionName: "register", args: [uri], account: owner,
  });
  if (!values.send) {
    console.log(JSON.stringify({
      chainId: hederaTestnet.id, registry: identityRegistry, owner, simulatedAgentId: String(result), registration,
    }, null, 2));
    return;
  }

  const keyName = agent ? agentKeys[agent] : "CLADE_IDENTITY_PRIVATE_KEY";
  const privateKey = process.env[keyName]?.trim();
  if (!privateKey || !/^0x[0-9a-fA-F]{64}$/.test(privateKey)) throw new Error(`Set the agent's testnet ${keyName} (0x followed by 64 hex characters)`);
  const account = privateKeyToAccount(privateKey as Hex);
  if (account.address !== owner) throw new Error("Identity wallet address differs from the simulated owner");
  await verifyIdentityQuote(endpoint, owner);
  const wallet = createWalletClient({
    chain: hederaTestnet, account, transport: http(process.env.CLADE_HEDERA_RPC, { timeout: 8000 }),
  });
  const hash = await wallet.writeContract({ ...request, account });
  console.log(JSON.stringify({ testnetIdentityTransaction: hash }));
  await client.waitForTransactionReceipt({ hash, timeout: 60_000 });
  const proof = await identityProof(client, hash);
  console.log(JSON.stringify(proof, null, 2));
  if (agent) {
    await setEnvValues({ [agentIds[agent]]: proof.agentId });
    console.log(`Updated .env: ${agentIds[agent]}=${proof.agentId}`);
  }
}

try {
  await register();
} catch (error) {
  console.error(error instanceof Error ? error.message : "Identity registration failed");
  process.exitCode = 1;
}
