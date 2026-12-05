import { createWalletClient, getAddress, http, parseEventLogs, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { hederaTestnet } from "viem/chains";
import { identityAbi, identityClient, identityRegistry, paymentEndpoint } from "./identity.ts";

async function register() {
  const [endpointValue, ownerValue, option] = process.argv.slice(2);
  if (!endpointValue || !ownerValue || (option && option !== "--send")) {
    throw new Error("Usage: pnpm identity:register <HTTPS endpoint> <agent wallet address> [--send]");
  }
  const endpoint = paymentEndpoint(endpointValue).href;
  const owner = getAddress(ownerValue);
  const client = identityClient();
  if (await client.getChainId() !== hederaTestnet.id) throw new Error("Use a Hedera testnet RPC");
  const registration = {
    type: "https://eips.ethereum.org/EIPS/eip-8004#registration-v1",
    name: "Clade Quant",
    description: "Sells evidence-backed Hedera token-control assessments.",
    image: "",
    services: [{ name: "x402", endpoint, version: "2" }],
    x402Support: true,
    active: true,
    registrations: [],
  };
  const uri = `data:application/json;base64,${Buffer.from(JSON.stringify(registration)).toString("base64")}`;
  const { request, result } = await client.simulateContract({
    address: identityRegistry, abi: identityAbi, functionName: "register", args: [uri], account: owner,
  });
  if (option !== "--send") {
    console.log(JSON.stringify({
      chainId: hederaTestnet.id, registry: identityRegistry, owner, simulatedAgentId: String(result), registration,
    }, null, 2));
    return;
  }

  const privateKey = process.env.CLADE_IDENTITY_PRIVATE_KEY;
  if (!privateKey || !/^0x[0-9a-fA-F]{64}$/.test(privateKey)) throw new Error("Set the agent's testnet CLADE_IDENTITY_PRIVATE_KEY");
  const account = privateKeyToAccount(privateKey as Hex);
  if (account.address !== owner) throw new Error("Identity wallet address differs from the simulated owner");
  const wallet = createWalletClient({
    chain: hederaTestnet, account, transport: http(process.env.CLADE_HEDERA_RPC, { timeout: 8000 }),
  });
  const hash = await wallet.writeContract({ ...request, account });
  console.log(JSON.stringify({ testnetIdentityTransaction: hash }));
  const receipt = await client.waitForTransactionReceipt({ hash, timeout: 60_000 });
  const [registered] = parseEventLogs({
    abi: identityAbi, eventName: "Registered",
    logs: receipt.logs.filter((log) => getAddress(log.address) === identityRegistry),
  });
  if (receipt.status !== "success" || !registered || getAddress(registered.args.owner) !== owner) {
    throw new Error("Identity registration event could not be confirmed");
  }
  console.log(JSON.stringify({ owner, agentId: String(registered.args.agentId), hash }, null, 2));
}

try {
  await register();
} catch (error) {
  console.error(error instanceof Error ? error.message : "Identity registration failed");
  process.exitCode = 1;
}
