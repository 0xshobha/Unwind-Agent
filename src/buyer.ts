import { x402Client } from "@x402/core/client";
import { decodePaymentRequiredHeader } from "@x402/core/http";
import type { PaymentRequired, PaymentRequirements } from "@x402/core/types";
import { decodePaymentResponseHeader, wrapFetchWithPayment } from "@x402/fetch";
import { createClientHederaSigner, PrivateKey } from "@x402/hedera";
import { ExactHederaScheme } from "@x402/hedera/exact/client";
import { factsFromReport } from "./inference.ts";
import { normalizeTransactionId } from "./ledger.ts";
import { getTokenReport, isEntityId } from "./token-report.ts";
import { walletRelay } from "./wallet-payment.ts";

export class PaidRequestError extends Error {
  readonly status: number;

  constructor(status: number) {
    super(`Paid request did not return a Hedera testnet settlement (HTTP ${status})`);
    this.status = status;
  }
}

export function createHbarPaymentPolicy(recipient: string, maxTinybar: string) {
  if (!isEntityId(recipient) || recipient === "0.0.0") throw new Error("Expected a nonzero Hedera recipient");
  if (!/^[1-9]\d{0,17}$/.test(maxTinybar)) throw new Error("Expected a positive tinybar limit");
  const limit = BigInt(maxTinybar);

  return (version: number, quotes: PaymentRequirements[]) => version === 2
    ? quotes.filter((quote) =>
        quote.scheme === "exact" && quote.network === "hedera:testnet" &&
        quote.asset === "0.0.0" && quote.payTo === recipient &&
        /^[1-9]\d{0,17}$/.test(quote.amount) && BigInt(quote.amount) <= limit &&
        (quote.extra?.assetTransferMethod === undefined || quote.extra.assetTransferMethod === "cryptoTransfer")
      )
    : [];
}

export function readHostedHbarQuote(response: Response, endpoint: URL, recipient: string) {
  const encoded = response.headers.get("payment-required");
  if (response.status !== 402 || !encoded) throw new Error(`${endpoint.pathname} did not issue an x402 quote`);
  return matchHostedHbarQuote(decodePaymentRequiredHeader(encoded), endpoint, recipient);
}

function matchHostedHbarQuote(offer: PaymentRequired, endpoint: URL, recipient: string, cap = "999999999999999999") {
  const [terms, extra] = createHbarPaymentPolicy(recipient, cap)(offer.x402Version, offer.accepts);
  const feePayer = terms?.extra?.feePayer;
  if (!terms || extra || offer.resource?.url !== endpoint.href || typeof feePayer !== "string" ||
      !isEntityId(feePayer) || feePayer === recipient || feePayer === "0.0.0") {
    throw new Error(`${endpoint.pathname} did not quote its exact resource and expected Hedera HBAR recipient`);
  }
  return { recipient, amountTinybar: terms.amount, resource: endpoint.href };
}

export async function paidRequestForToken(endpoint: URL, tokenId: string | undefined, mirror = fetch): Promise<RequestInit | undefined> {
  const forge = endpoint.pathname === "/a/forge/assess";
  if (!tokenId && !forge) return;
  if (!tokenId || !isEntityId(tokenId)) throw new Error("Provide a Hedera token ID for the paid request");
  const body = forge ? factsFromReport(await getTokenReport(tokenId, mirror)) : { tokenId };
  return { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" }, body: JSON.stringify(body) };
}

export function createPaidFetch(account: string, privateKey: string, recipient: string, maxTinybar: string, transport = fetch) {
  if (!isEntityId(account) || account === "0.0.0" || account === recipient) {
    throw new Error("Expected a Hedera testnet buyer account distinct from the recipient");
  }
  const policy = createHbarPaymentPolicy(recipient, maxTinybar);
  const network = "hedera:testnet";
  const signer = createClientHederaSigner(account, PrivateKey.fromStringECDSA(privateKey), { network });
  return async (endpoint: URL, init: RequestInit = {}, { requireHostedQuote = false } = {}) => {
    if (endpoint.username || endpoint.password || endpoint.hash ||
        (endpoint.protocol !== "https:" && !(endpoint.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(endpoint.hostname)))) {
      throw new Error("Use HTTPS or loopback HTTP for the paid endpoint");
    }

    let amountTinybar: string | undefined;
    let signedTransaction: string | undefined;
    const client = new x402Client()
      .register(network, new ExactHederaScheme(signer))
      .registerPolicy(policy)
      .setSpendControls({ allowedAssets: [{ network, asset: "0.0.0", maxAmountPerPayment: maxTinybar }] })
      .onBeforePaymentCreation(async ({ paymentRequired }) => {
        if (requireHostedQuote) matchHostedHbarQuote(paymentRequired, endpoint, recipient, maxTinybar);
      })
      .onAfterPaymentCreation(async ({ selectedRequirements, paymentPayload }) => {
        amountTinybar = selectedRequirements.amount;
        if (requireHostedQuote) {
          const relay = walletRelay(paymentPayload.payload.transaction, recipient, amountTinybar, selectedRequirements.extra?.feePayer);
          if (!relay || relay.from !== account) throw new Error("The signed transaction does not match the discovered Hedera quote");
          signedTransaction = relay.transaction;
        }
      });
    const request = wrapFetchWithPayment(transport, client);

    const response = await request(endpoint, {
      ...init,
      redirect: "error",
      signal: init.signal ?? AbortSignal.timeout(45_000),
    }).catch((error: unknown) => {
      if (!signedTransaction) throw error;
      throw new Error(`The signed request did not complete. Check Mirror Node for ${signedTransaction} before retrying.`, { cause: error });
    });
    const header = response.headers.get("payment-response");
    const settlement = header ? decodePaymentResponseHeader(header) : undefined;
    if (!response.ok || !settlement?.success || !settlement.transaction || settlement.network !== network || !amountTinybar) {
      if (signedTransaction) {
        throw new Error(`The signed request returned HTTP ${response.status} without a settlement. Check Mirror Node for ${signedTransaction} before retrying.`);
      }
      throw new PaidRequestError(response.status);
    }
    if (requireHostedQuote && normalizeTransactionId(settlement.transaction) !== signedTransaction) {
      throw new Error(`The facilitator returned a different transaction. Check Mirror Node for ${signedTransaction} before retrying.`);
    }

    return { response, settlement, amountTinybar };
  };
}
