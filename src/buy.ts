import { createPaidFetch, paidRequestForToken } from "./buyer.ts";
import { discoverAgent, validPrice } from "./ens.ts";

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Set ${name} before using ENS discovery or making a signed testnet purchase`);
  return value;
}

function discover(name: string) {
  return discoverAgent(name, required("CLADE_ENS_ROOT"), required("BUYER_TRUSTED_ORIGIN"));
}

async function run() {
  const [endpoint, tokenId, extra] = process.argv.slice(2);
  if (!endpoint || extra || (endpoint === "--discover" && !tokenId)) {
    throw new Error("Usage: pnpm buy <HTTPS URL or ENS name> [token ID] or pnpm buy --discover <ENS name>");
  }
  if (endpoint === "--discover") {
    console.log(JSON.stringify(await discover(tokenId!), null, 2));
    return;
  }
  const agent = endpoint.includes("://") ? undefined : await discover(endpoint);
  const url = agent?.endpoint ?? new URL(endpoint);
  const buyerCap = validPrice(required("BUYER_MAX_PRICE_TINYBAR"));
  const cap = agent && BigInt(agent.priceTinybar) < BigInt(buyerCap) ? agent.priceTinybar : buyerCap;
  const pay = createPaidFetch(
    required("BUYER_ACCOUNT_ID"), required("BUYER_PRIVATE_KEY"), agent?.recipient ?? required("BUYER_EXPECTED_RECIPIENT"), cap,
  );
  if (agent && !tokenId) throw new Error("Provide a Hedera token ID for the discovered agent");
  const { response, settlement, amountTinybar } = await pay(url, await paidRequestForToken(url, tokenId));
  console.log(JSON.stringify({ transaction: settlement.transaction, amountTinybar, result: await response.json() }, null, 2));
}

try { await run(); } catch (error) {
  console.error(error instanceof Error ? error.message : "Purchase failed");
  process.exitCode = 1;
}
