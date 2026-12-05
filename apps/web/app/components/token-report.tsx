"use client";

import { useState, type FormEvent } from "react";
import type { TokenReport as Report } from "../../../../src/contracts";

type ReportState =
  | { status: "idle" | "pending" }
  | { status: "notice"; message: string }
  | { status: "success"; report: Report };

export function TokenReport() {
  const [state, setState] = useState<ReportState>({ status: "idle" });

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const id = String(new FormData(event.currentTarget).get("token") ?? "").trim();
    setState({ status: "pending" });
    try {
      const response = await fetch(`/a/quant/tokens/${encodeURIComponent(id)}`, {
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(8000),
      });
      if (response.status === 402) {
        setState({ status: "notice", message: "This report requires x402 payment. Use pnpm buy with a Hedera testnet account." });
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

  const report = state.status === "success" ? state.report : null;
  const findings = report ? [...report.restrictions, ...report.controls.map(({ capability }) => capability)] : [];
  const pending = state.status === "pending";
  return (
    <section className="panel" aria-labelledby="report-title" aria-busy={pending}>
      <h2 id="report-title">Token-control report</h2>
      <form onSubmit={submit}>
        <label htmlFor="token">Hedera testnet token ID</label>
        <div className="field">
          <input id="token" name="token" required inputMode="decimal" placeholder="0.0.1183558"
            pattern={"[0-9]+\\.[0-9]+\\.[0-9]+"} />
          <button disabled={pending}>Get report</button>
        </div>
      </form>
      <p role="status" className="report-status">
        {pending ? "Requesting the report…" : state.status === "notice" ? state.message : ""}
      </p>
      {report && (
        <div aria-live="polite">
          <h3>{report.symbol} · {report.status}</h3>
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
