"use client";

import type { SignClient } from "@walletconnect/sign-client";
import type { PaymentRequired } from "@x402/core/types";
import { useRef, useState } from "react";
import type { TokenReport } from "../../../../src/contracts";
import { apiUrl, crossOriginApi, hbar, request } from "./api";
import { normalizeWalletTransaction, paymentSignature, testnetHbarQuote, testnetWalletAccount, verifyPreparedPayment } from "./wallet-payment";

const chain = "hedera:testnet";
const signingMethod = "hedera_signTransaction";
type Connection = { client: InstanceType<typeof SignClient>; topic: string; address: string; account: string };
type Config = { projectId: string; recipient: string };

export function WalletCheckout({ challenge, tokenId, config, onPaid, onBusy, onAttempt }: {
  challenge: PaymentRequired; tokenId: string; config: Config;
  onPaid: (report: TokenReport, transaction: string) => void;
  onBusy: (busy: boolean) => void;
  onAttempt: (transaction: string) => void;
}) {
  const [connection, setConnection] = useState<Connection>();
  const [pairing, setPairing] = useState<{ uri: string; image: string }>();
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const [submitted, setSubmitted] = useState<string>();
  const locked = useRef(false);
  const offer = testnetHbarQuote(challenge, config.recipient);

  async function connect() {
    if (locked.current) return;
    locked.current = true;
    setBusy(true);
    onBusy(true);
    setStatus("Waiting for your Hedera testnet wallet…");
    try {
      const [{ SignClient: Client }, { toDataURL }] = await Promise.all([
        import("@walletconnect/sign-client"), import("qrcode"),
      ]);
      const memory = new Map<string, unknown>();
      const client = await Client.init({
        projectId: config.projectId, relayUrl: "wss://relay.walletconnect.org", telemetryEnabled: false,
        metadata: { name: "Clade", description: "Hedera testnet token reports", url: window.location.origin, icons: [] },
        storage: {
          getKeys: async () => [...memory.keys()],
          getEntries: async <T,>() => [...memory] as [string, T][],
          getItem: async <T,>(key: string) => memory.get(key) as T | undefined,
          setItem: async (key, value) => { memory.set(key, value); },
          removeItem: async (key) => { memory.delete(key); },
        },
      });
      const { uri, approval } = await client.connect({
        requiredNamespaces: { hedera: { chains: [chain], methods: [signingMethod], events: [] } },
      });
      if (uri) setPairing({ uri, image: await toDataURL(uri, { width: 220, margin: 2 }) });
      const session = await approval();
      const namespace = session.namespaces[chain] ?? session.namespaces.hedera;
      const address = namespace?.accounts.find(testnetWalletAccount);
      const account = address && testnetWalletAccount(address);
      if (!namespace?.methods.includes(signingMethod) || !address || !account) {
        throw new Error("Connect a Hedera testnet account that supports transaction signing.");
      }
      client.on("session_delete", () => { setConnection(undefined); setStatus("Wallet disconnected."); });
      setConnection({ client, topic: session.topic, address, account });
      setStatus("Review the quote before signing.");
    } catch {
      setStatus("Could not connect. Open a Hedera testnet wallet and try again.");
    } finally {
      setPairing(undefined);
      locked.current = false;
      setBusy(false);
      onBusy(false);
    }
  }

  async function pay() {
    if (!connection || !offer || locked.current || submitted) return;
    locked.current = true;
    setBusy(true);
    onBusy(true);
    setStatus("Review the transfer in your wallet…");
    try {
      const prepared = await fetch(apiUrl("/api/wallet/prepare"), {
        method: "POST", headers: { "Content-Type": "application/json" }, signal: AbortSignal.timeout(10_000),
        body: JSON.stringify({ buyer: connection.account, tokenId, amount: offer.amount, recipient: offer.payTo, feePayer: offer.extra?.feePayer }),
      });
      const data = await prepared.json();
      if (!prepared.ok || typeof data.body !== "string") throw new Error(data.error ?? "Could not prepare the payment.");
      const expectedTransaction = await verifyPreparedPayment(data.body, connection.account, offer);
      const result = await connection.client.request<{ signatureMap: string }>({
        topic: connection.topic, chainId: chain,
        request: { method: signingMethod, params: { signerAccountId: connection.address, transactionBody: data.body } },
      });
      if (typeof result?.signatureMap !== "string") throw new Error("The wallet returned no payment signature.");
      const signature = await paymentSignature(challenge, offer, data.body, result.signatureMap);
      setStatus("Submitting the signed payment…");
      setSubmitted(expectedTransaction);
      onAttempt(expectedTransaction);
      const response = await fetch(apiUrl(`/a/quant/tokens/${encodeURIComponent(tokenId)}`), {
        headers: { Accept: "application/json", "Payment-Signature": signature },
        signal: AbortSignal.timeout(45_000),
      });
      const receipt = response.headers.get("payment-response");
      if (!response.ok || !receipt) throw new Error("The payment was not confirmed. Check the ledger before trying again.");
      const { decodePaymentResponseHeader } = await import("@x402/core/http");
      const payment = decodePaymentResponseHeader(receipt);
      if (!payment.success || payment.network !== chain || !payment.transaction) throw new Error("The facilitator returned no successful testnet receipt.");
      if (normalizeWalletTransaction(payment.transaction) !== expectedTransaction) {
        throw new Error("The payment response did not match the signed transfer. Check the settlements before trying again.");
      }
      const report: TokenReport = await response.json();
      if (report.tokenId !== tokenId) throw new Error("The payment settled but the returned report is for a different token.");
      onPaid(report, expectedTransaction);
    } catch (error) {
      setStatus(error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")
        ? "The request timed out. Check settlements before trying again."
        : error instanceof Error ? error.message : "The wallet did not complete payment.");
    } finally {
      locked.current = false;
      setBusy(false);
      onBusy(false);
    }
  }

  if (!offer) return <p role="status">This report has no supported Hedera testnet HBAR quote.</p>;
  return (
    <div className="wallet-checkout">
      <p><strong>{hbar(offer.amount)}</strong> to <strong>{offer.payTo}</strong> on Hedera testnet.</p>
      {connection && <p>Wallet {connection.account}</p>}
      {!connection ? <button type="button" disabled={busy} onClick={connect}>Connect wallet</button> :
        <button type="button" disabled={busy || Boolean(submitted)} onClick={pay}>Approve payment</button>}
      {pairing && (
        <div className="wallet-pairing">
          <img src={pairing.image} width="220" height="220" alt="WalletConnect pairing QR code" />
          <p>Scan with a Hedera testnet wallet, or <a href={pairing.uri}>open your wallet</a>.</p>
        </div>
      )}
      {status && <p role="status">{status}</p>}
      {submitted && <p><a href="#settlements">Track this transfer in settlements</a></p>}
    </div>
  );
}

export async function walletConfig() {
  if (crossOriginApi) return Promise.resolve(undefined);
  return request<Config>("/api/wallet").catch(() => undefined);
}
