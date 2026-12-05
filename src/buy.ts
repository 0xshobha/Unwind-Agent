import { createPaidFetch } from "./buyer.ts";
import { discoverAgent, validPrice } from "./ens.ts";

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Set ${name} before running a signed testnet purchase`);
  return value;
}

try {
  const endpoint = process.argv[2];
  if (!endpoint) throw new Error("Usage: pnpm buy <report URL or agent ENS name> [token ID for a decision POST]");
  const agent = endpoint.includes("://") ? undefined : await discoverAgent(
    endpoint, required("CLADE_ENS_ROOT"), required("BUYER_TRUSTED_ORIGIN"),
  );
  const buyerCap = validPrice(required("BUYER_MAX_PRICE_TINYBAR"));
  const cap = agent && BigInt(agent.priceTinybar) < BigInt(buyerCap) ? agent.priceTinybar : buyerCap;
  const pay = createPaidFetch(
    required("BUYER_ACCOUNT_ID"),
    required("BUYER_PRIVATE_KEY"),
    agent?.recipient ?? required("BUYER_EXPECTED_RECIPIENT"),
    cap,
  );
  const tokenId = process.argv[3];
  const init = tokenId ? {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ tokenId }),
  } : undefined;
  const { response, settlement, amountTinybar } = await pay(agent?.endpoint ?? new URL(endpoint), init);
  console.log(JSON.stringify({ transaction: settlement.transaction, amountTinybar, result: await response.json() }, null, 2));
} catch (error) {
  console.error(error instanceof Error ? error.message : "Purchase failed");
  process.exitCode = 1;
}
