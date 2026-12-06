"use client";

import { useEffect, useState, type FormEvent } from "react";
import type { PaymentRequired } from "@x402/core/types";
import { apiHeaders, apiUrl, crossOriginApi } from "./api";
import { WalletCheckout, walletConfig } from "./wallet-checkout";
import type { TokenReport as Report } from "../../../../src/contracts";

type ReportState =
  | { status: "idle" | "pending" }
  | { status: "notice"; message: string; checkoutUrl?: string }
  | { status: "quote"; challenge: PaymentRequired; tokenId: string; config: NonNullable<Awaited<ReturnType<typeof walletConfig>>> }
  | { status: "success"; report: Report; transaction?: string; verified?: boolean };

export function TokenReport({ onPaymentAttempt, trackedTransaction }: {
  onPaymentAttempt: (transaction: string) => void;
  trackedTransaction?: string;
}) {
  const [state, setState] = useState<ReportState>({ status: "idle" });
  const [walletBusy, setWalletBusy] = useState(false);
  const [tokenId, setTokenId] = useState("");

  useEffect(() => {
    const token = new URLSearchParams(window.location.search).get("token");
    if (token && /^\d+\.\d+\.\d+$/.test(token)) setTokenId(token);
  }, []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (walletBusy) return;
    const id = String(new FormData(event.currentTarget).get("token") ?? "").trim();
    setState({ status: "pending" });
    try {
      const response = await fetch(apiUrl(`/a/quant/tokens/${encodeURIComponent(id)}`), {
        headers: { Accept: "application/json", ...apiHeaders },
        signal: AbortSignal.timeout(8000),
      });
      if (response.status === 402) {
        const config = await walletConfig();
        const quote = response.headers.get("payment-required");
        if (config && quote) {
          const { decodePaymentRequiredHeader } = await import("@x402/core/http");
          setState({ status: "quote", challenge: decodePaymentRequiredHeader(quote), tokenId: id, config });
          return;
        }
        setState({
          status: "notice",
          message: "This report requires x402 payment. You can use pnpm buy with a Hedera testnet account.",
          ...(crossOriginApi ? { checkoutUrl: apiUrl(`/dashboard/?token=${encodeURIComponent(id)}#token-report`) } : {}),
        });
        return;
      }
      const data = await response.json();
      if (!response.ok) {
        setState({ status: "notice", message: data.error || "Could not load the report." });
        return;
      }
      setState({ status: "success", report: data });
    } catch {
      setState({ status: "notice", message: "Could not load the report. Try again." });
    }
  }

  async function recover(transaction: string) {
    setState({ status: "pending" });
    try {
      const response = await fetch(apiUrl(`/api/wallet/report/${encodeURIComponent(transaction)}`), {
        cache: "no-store", signal: AbortSignal.timeout(8000),
      });
      if (response.status === 200) {
        setState({ status: "success", report: await response.json(), transaction, verified: true });
        return;
      }
      const message = response.status === 202 ? "The report will be available after Mirror Node verifies the payment." :
        response.status === 404 ? "No recoverable report for this payment in this browser." : "Could not recover the report. Try again.";
      setState({ status: "notice", message });
    } catch {
      setState({ status: "notice", message: "Could not recover the report. Try again." });
    }
  }

  const report = state.status === "success" ? state.report : null;
  const findings = report ? [...report.restrictions, ...report.controls.map(({ capability }) => capability)] : [];
  const pending = state.status === "pending";
  return (
    <section id="token-report" className="panel report-panel" aria-labelledby="report-title" aria-busy={pending}>
      <h2 id="report-title">Token-control report</h2>
      <form onSubmit={submit}>
        <label htmlFor="token">Hedera testnet token ID</label>
        <div className="field">
          <input id="token" name="token" required inputMode="decimal" placeholder="0.0.1183558"
            value={tokenId} onChange={(event) => setTokenId(event.target.value)}
            pattern={"[0-9]+\\.[0-9]+\\.[0-9]+"} />
          <button disabled={pending || walletBusy}>Get report</button>
        </div>
      </form>
      {trackedTransaction && !(state.status === "success" && state.transaction === trackedTransaction) && (
        <button type="button" disabled={pending || walletBusy} onClick={() => void recover(trackedTransaction)}>Recover paid report</button>
      )}
      <p role="status" className="report-status">
        {pending ? "Requesting the report…" : state.status === "notice" ? state.message : ""}
      </p>
      {state.status === "notice" && state.checkoutUrl && (
        <p><a href={state.checkoutUrl}>Open checkout on the paid service</a></p>
      )}
      {state.status === "quote" && <WalletCheckout key={state.tokenId} challenge={state.challenge} tokenId={state.tokenId}
        config={state.config} onBusy={setWalletBusy} onAttempt={onPaymentAttempt} onPaid={(report, transaction) => {
          setState({ status: "success", report, transaction });
        }} />}
      {report && (
        <div aria-live="polite">
          <h3>{report.symbol} · {report.status}</h3>
          {state.status === "success" && state.transaction && (
            <p>{state.verified ? "Payment verified on Mirror Node." : "Payment settled. Matching the transfer on Mirror Node may take a moment."} <a href="#settlements">View settlements</a></p>
          )}
          {findings.length > 0 ? <ul>{findings.map((item) => <li key={item}>{item}</li>)}</ul> :
            <p>Mirror Node reports no controls or active restrictions covered by this report.</p>}
          <a href={`https://testnet.mirrornode.hedera.com/api/v1/tokens/${encodeURIComponent(report.tokenId)}`} target="_blank" rel="noopener noreferrer">
            View on Hedera Mirror Node
          </a>
        </div>
      )}
    </section>
  );
}
