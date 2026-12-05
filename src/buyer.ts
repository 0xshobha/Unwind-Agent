import { x402Client } from "@x402/core/client";
import type { PaymentRequirements } from "@x402/core/types";
import { decodePaymentResponseHeader, wrapFetchWithPayment } from "@x402/fetch";
import { createClientHederaSigner, PrivateKey } from "@x402/hedera";
import { ExactHederaScheme } from "@x402/hedera/exact/client";
import { factsFromReport } from "./inference.ts";
import { getTokenReport, isEntityId } from "./token-report.ts";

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
  return async (endpoint: URL, init: RequestInit = {}) => {
    if (endpoint.username || endpoint.password || endpoint.hash ||
        (endpoint.protocol !== "https:" && !(endpoint.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(endpoint.hostname)))) {
      throw new Error("Use HTTPS or loopback HTTP for the paid endpoint");
    }

    let amountTinybar: string | undefined;
    const client = new x402Client()
      .register(network, new ExactHederaScheme(signer))
      .registerPolicy(policy)
      .setSpendControls({ allowedAssets: [{ network, asset: "0.0.0", maxAmountPerPayment: maxTinybar }] })
      .onAfterPaymentCreation(async ({ selectedRequirements }) => {
        amountTinybar = selectedRequirements.amount;
      });
    const request = wrapFetchWithPayment(transport, client);

    const response = await request(endpoint, {
      ...init,
      redirect: "error",
      signal: init.signal ?? AbortSignal.timeout(45_000),
    });
    const header = response.headers.get("payment-response");
    const settlement = header ? decodePaymentResponseHeader(header) : undefined;
    if (!response.ok || !settlement?.success || !settlement.transaction || settlement.network !== network || !amountTinybar) {
      throw new PaidRequestError(response.status);
    }

    return { response, settlement, amountTinybar };
  };
}
