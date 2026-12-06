import { createPaidFetch, paidRequestForToken, readHostedHbarQuote } from "./buyer.ts";
import { discoverAgent, validPrice } from "./ens.ts";
import { testnetMirror } from "./hedera-mirror.ts";
import { normalizeTransactionId, verifyTransfer } from "./ledger.ts";

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Set ${name} before using ENS discovery or making a signed testnet purchase`);
  return value;
}

function discover(name: string) {
  return discoverAgent(name, required("CLADE_ENS_ROOT"), required("BUYER_TRUSTED_ORIGIN"));
}

async function run() {
  const [endpoint, tokenId, discoveryToken, extra] = process.argv.slice(2);
  if (!endpoint || extra || (endpoint === "--discover" ? !tokenId : discoveryToken)) {
    throw new Error("Usage: pnpm buy <HTTPS URL or ENS name> [token ID] or pnpm buy --discover <ENS name> [token ID]");
  }
  if (endpoint === "--discover") {
    const agent = await discover(tokenId!);
    if (!discoveryToken) {
      console.log(JSON.stringify(agent, null, 2));
      return;
    }
    const response = await fetch(agent.endpoint, {
      ...await paidRequestForToken(agent.endpoint, discoveryToken), redirect: "error", signal: AbortSignal.timeout(8000),
    });
    const quote = readHostedHbarQuote(response, agent.endpoint, agent.recipient);
    if (BigInt(quote.amountTinybar) > BigInt(agent.priceTinybar)) throw new Error("The current quote exceeds the ENS price");
    console.log(JSON.stringify({ ...agent, quote }, null, 2));
    return;
  }
  const agent = endpoint.includes("://") ? undefined : await discover(endpoint);
  const url = agent?.endpoint ?? new URL(endpoint);
  const buyerCap = validPrice(required("BUYER_MAX_PRICE_TINYBAR"));
  const cap = agent && BigInt(agent.priceTinybar) < BigInt(buyerCap) ? agent.priceTinybar : buyerCap;
  const buyer = required("BUYER_ACCOUNT_ID");
  const recipient = agent?.recipient ?? required("BUYER_EXPECTED_RECIPIENT");
  const pay = createPaidFetch(buyer, required("BUYER_PRIVATE_KEY"), recipient, cap);
  if (agent && !tokenId) throw new Error("Provide a Hedera token ID for the discovered agent");
  const { response, settlement, amountTinybar } = await pay(url, await paidRequestForToken(url, tokenId), { requireHostedQuote: Boolean(agent) });
  const transaction = normalizeTransactionId(settlement.transaction);
  const receipt = { transaction, from: buyer, to: recipient, amountTinybar, kind: "revenue" } as const;
  const mirror = await fetch(`${testnetMirror}/transactions/${transaction}`, {
    redirect: "error", signal: AbortSignal.timeout(7000),
  }).catch(() => undefined);
  const consensusTimestamp = mirror?.ok ? verifyTransfer(await mirror.json().catch(() => null), receipt) : undefined;
  console.log(JSON.stringify({
    ...(agent ? { name: agent.name } : {}), transaction, amountTinybar,
    settlementStatus: consensusTimestamp ? "verified" : "awaiting-verification", consensusTimestamp: consensusTimestamp ?? null,
    mirror: `${testnetMirror}/transactions/${transaction}`, result: await response.json(),
  }, null, 2));
}

try { await run(); } catch (error) {
  console.error(error instanceof Error ? error.message : "Purchase failed");
  process.exitCode = 1;
}
