import { createPaidFetch } from "./buyer.ts";

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Set ${name} before running a signed testnet purchase`);
  return value;
}

try {
  const endpoint = process.argv[2];
  if (!endpoint) throw new Error("Usage: pnpm buy <report URL> [token ID for a decision POST]");
  const pay = createPaidFetch(
    required("BUYER_ACCOUNT_ID"),
    required("BUYER_PRIVATE_KEY"),
    required("BUYER_EXPECTED_RECIPIENT"),
    required("BUYER_MAX_PRICE_TINYBAR"),
  );
  const tokenId = process.argv[3];
  const init = tokenId ? {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ tokenId }),
  } : undefined;
  const { response, settlement, amountTinybar } = await pay(new URL(endpoint), init);
  console.log(JSON.stringify({ transaction: settlement.transaction, amountTinybar, result: await response.json() }, null, 2));
} catch (error) {
  console.error(error instanceof Error ? error.message : "Purchase failed");
  process.exitCode = 1;
}
