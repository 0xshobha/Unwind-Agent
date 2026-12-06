"use client";

import { useEffect, useState } from "react";
import type { ControlStatus } from "../../../../src/control-topic";
import type { FleetPublication, FleetSnapshot, LedgerSnapshot, TreasuryAuditDecision } from "../../../../src/contracts";
import type { GradedForecast } from "../../../../src/forecast";
import { apiUrl, hbar, request } from "./api";

type ServiceHealth = { payments: "x402" | "disabled"; standby?: boolean };

type Result = {
  health: ServiceHealth | null;
  ledger: LedgerSnapshot | null;
  fleet: FleetSnapshot | null;
};
type TrackedReceipt = { transaction: string; consensusTimestamp: string | null };

function HcsMessage({ publication }: { publication: FleetPublication | null }) {
  if (!publication) return "Awaiting publication";
  const { topic, sequence } = publication;
  return <a href={`https://testnet.mirrornode.hedera.com/api/v1/topics/${encodeURIComponent(topic)}/messages/${encodeURIComponent(sequence)}`}
    target="_blank" rel="noopener noreferrer">Message #{sequence}</a>;
}

const forecastDollars = new Intl.NumberFormat("en-US", {
  style: "currency", currency: "USD", minimumFractionDigits: 4, maximumFractionDigits: 8,
});
const forecastTime = new Intl.DateTimeFormat("en-GB", {
  timeZone: "UTC", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});

function ForecastEvidence({ evidence }: { evidence: GradedForecast }) {
  return (
    <details className="forecast-evidence">
      <summary>Forecast evidence</summary>
      <p>Target close {forecastTime.format(evidence.targetAt * 1000)} UTC</p>
      <p>{(evidence.probabilityUp * 100).toFixed(2)}% chance of HBAR/USD rising</p>
      <p>Baseline {forecastDollars.format(evidence.baselineUsd)} · Close {forecastDollars.format(evidence.observedUsd)}</p>
      <p>Brier score {evidence.brier.toFixed(4)}</p>
      <a href={evidence.source} target="_blank" rel="noopener noreferrer">Kraken candles</a>
      {" · "}
      <a href={`https://testnet.mirrornode.hedera.com/api/v1/transactions/${encodeURIComponent(evidence.settlement)}`}
        target="_blank" rel="noopener noreferrer">Verified sale</a>
    </details>
  );
}

export function AgentBooks({ transaction }: { transaction?: string }) {
  const [result, setResult] = useState<Result | null>(null);
  const [generation, setGeneration] = useState(0);
  const [loading, setLoading] = useState(true);
  const [control, setControl] = useState<ControlStatus | null>(null);
  const [trackedReceipt, setTrackedReceipt] = useState<TrackedReceipt | null>(null);
  const [treasury, setTreasury] = useState<TreasuryAuditDecision[] | null>();
  const [treasuryLoading, setTreasuryLoading] = useState(true);
  const [treasuryGeneration, setTreasuryGeneration] = useState(0);
  const tracked = trackedReceipt?.transaction === transaction ? trackedReceipt :
    result?.ledger?.entries.find((entry) => entry.transaction === transaction);

  useEffect(() => {
    let cancelled = false;
    void Promise.allSettled([
      request<LedgerSnapshot>("/api/ledger"),
      request<FleetSnapshot>("/api/fleet"),
      request<ServiceHealth>("/health"),
    ]).then(([ledger, fleet, health]) => {
      if (cancelled) return;
      setResult({
        health: health.status === "fulfilled" ? health.value : null,
        ledger: ledger.status === "fulfilled" ? ledger.value : null,
        fleet: fleet.status === "fulfilled" ? fleet.value : null,
      });
      setLoading(false);
    });
    return () => { cancelled = true; };
  }, [generation]);

  useEffect(() => {
    let cancelled = false;
    void request<TreasuryAuditDecision[] | null>("/api/treasury/audit").catch(() => undefined).then((data) => {
      if (cancelled) return;
      setTreasury(data);
      setTreasuryLoading(false);
    });
    return () => { cancelled = true; };
  }, [treasuryGeneration]);

  useEffect(() => {
    if (!transaction) return;
    const id = transaction;
    let cancelled = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const stopAt = Date.now() + 45_000;
    async function refreshReceipt() {
      const receipt = await request<TrackedReceipt | null>(`/api/ledger/settlements/${encodeURIComponent(id)}`)
        .catch(() => undefined);
      if (cancelled) return;
      if (receipt?.transaction === id) setTrackedReceipt(receipt);
      if (receipt?.consensusTimestamp) {
        const ledger = await request<LedgerSnapshot>("/api/ledger").catch(() => undefined);
        if (!cancelled && ledger) setResult((current) => ({ ledger, fleet: current?.fleet ?? null, health: current?.health ?? null }));
      } else if (Date.now() < stopAt) retry = setTimeout(refreshReceipt, 2500);
    }
    void refreshReceipt();
    return () => {
      cancelled = true;
      clearTimeout(retry);
    };
  }, [transaction, generation]);

  useEffect(() => {
    let cancelled = false;
    let retry: ReturnType<typeof setTimeout>;
    async function refreshControl() {
      const status = await request<ControlStatus | null>("/api/control").catch(() => undefined);
      if (cancelled) return;
      if (status !== undefined) setControl(status);
      retry = setTimeout(refreshControl, 5000);
    }
    void refreshControl();
    return () => { cancelled = true; clearTimeout(retry); };
  }, []);

  const ledger = result?.ledger;
  const fleet = result?.fleet;
  const decision = fleet?.decision;
  const publication = fleet?.epochPublication;
  const entries = ledger?.entries ?? [];
  const births = fleet?.births ?? [];
  const bootstraps = fleet?.bootstraps ?? [];
  const retirements = fleet?.retirements ?? [];
  const epochs = fleet?.epochs ?? [];
  const totals = [
    ["External revenue", ledger?.externalRevenueTinybar],
    ["External input cost", ledger?.externalCostTinybar],
    ["Unclassified input cost", ledger?.unclassifiedCostTinybar],
  ] as const;

  return (
    <>
      {!loading && result?.health?.payments === "disabled" && (
        <p className="panel" role="status">Preview mode. Token reports are free and paid checkout is disabled on this host.</p>
      )}
      {!loading && result?.health?.standby && (
        <p className="panel" role="status">Standby host. Fleet epochs and treasury automation run on the primary service.</p>
      )}
      {!loading && !result?.health && (
        <p className="panel" role="status">Could not check payment service status. Refresh to retry.</p>
      )}
      {control?.paused && (
        <p className="panel" role="status">{control.ready ? `Paused by control topic #${control.sequence}` : "Waiting for the control topic"}</p>
      )}
      <section className="totals" aria-label="Verified operating metrics">
        <article><h2>External buyers</h2><strong>{ledger?.externalPayerCount ?? "—"}</strong></article>
        {totals.map(([label, value]) => (
          <article key={label}><h2>{label}</h2><strong>{value === undefined ? "—" : hbar(value)}</strong></article>
        ))}
      </section>
      <section id="settlements" className="panel" aria-labelledby="settlements-title" aria-busy={loading}>
        <div className="section-heading">
          <h2 id="settlements-title">Settlements</h2>
          <div className="field">
            {ledger && <a href={apiUrl("/api/ledger.csv")} download>Download CSV</a>}
            <button type="button" disabled={loading} onClick={() => {
              setLoading(true);
              setGeneration((current) => current + 1);
            }}>Refresh</button>
          </div>
        </div>
        <p role="status">
          {transaction ? tracked?.consensusTimestamp ? "Your payment is verified on Mirror Node." :
            tracked ? "Your receipt is awaiting Mirror Node verification." : "No settlement receipt found yet. Check this transaction before retrying." :
            loading ? "Loading settlements…" : !ledger ? "Could not load the ledger. Refresh to retry." :
            entries.length ? "" : "There are no payment receipts yet."}
        </p>
        {transaction && (
          <p>
            <a href={`https://testnet.mirrornode.hedera.com/api/v1/transactions/${encodeURIComponent(transaction)}`}
              target="_blank" rel="noopener noreferrer">Track {transaction} on Mirror Node</a>
            {tracked?.consensusTimestamp && (
              <> · <a href={`https://hashscan.io/testnet/transaction/${encodeURIComponent(tracked.consensusTimestamp)}`}
                target="_blank" rel="noopener noreferrer">View on HashScan</a></>
            )}
          </p>
        )}
        {entries.length > 0 && (
          <div className="scroll">
            <table>
              <thead><tr><th scope="col">Transaction</th><th scope="col">Type</th><th scope="col">Amount</th><th scope="col">Parties</th><th scope="col">Status</th></tr></thead>
              <tbody>{entries.map((entry) => (
                <tr key={entry.transaction}>
                  <td>{entry.consensusTimestamp ? (
                    <a href={`https://hashscan.io/testnet/transaction/${encodeURIComponent(entry.consensusTimestamp)}`} target="_blank" rel="noopener noreferrer">
                      {entry.transaction}
                    </a>
                  ) : entry.transaction}</td>
                  <td>{entry.kind === "cost" ? "Input cost" : "Revenue"}</td>
                  <td>{hbar(entry.amountTinybar)}</td>
                  <td><div>{entry.from} → {entry.to}</div><small>{entry.classification}</small></td>
                  <td>{entry.consensusTimestamp ? (
                    <a href={`https://testnet.mirrornode.hedera.com/api/v1/transactions/${encodeURIComponent(entry.transaction)}`}
                      target="_blank" rel="noopener noreferrer" aria-label={`Verified · Mirror Node for ${entry.transaction}`}>Verified</a>
                  ) : "Pending Mirror Node"}</td>
                </tr>
              ))}</tbody>
            </table>
          </div>
        )}
      </section>
      <section id="fleet" className="panel" aria-labelledby="fleet-title" aria-busy={loading}>
        <div className="section-heading">
          <h2 id="fleet-title">Fleet decisions</h2>
          {decision && <span className="network">Epoch {decision.epoch}</span>}
        </div>
        {decision ? (
          <>
            <ul className="evidence" aria-label="Epoch evidence">
              <li><a href={apiUrl(`/api/fleet/epochs/${decision.epoch}`)} target="_blank" rel="noopener noreferrer">Decision JSON</a></li>
              <li>{publication ? (
                <a href={`https://testnet.mirrornode.hedera.com/api/v1/topics/${encodeURIComponent(publication.topic)}/messages/${encodeURIComponent(publication.sequence)}`}
                  target="_blank" rel="noopener noreferrer">HCS message #{publication.sequence}</a>
              ) : "No HCS message recorded"}</li>
            </ul>
            <div className="scroll">
              <table>
                <thead><tr><th scope="col">Agent</th><th scope="col">Decision</th><th scope="col">Next quote</th><th scope="col">External revenue</th><th scope="col">Input costs</th><th scope="col">Balance</th><th scope="col">Forecast skill</th><th scope="col">Reason</th></tr></thead>
                <tbody>{decision.accounts.map((agent) => (
                  <tr key={agent.account}>
                    <td>{agent.label}</td>
                    <td>{agent.action === "pause" ? "Pause" : "Continue"}</td>
                    <td>{hbar(agent.nextPriceTinybar)}</td>
                    <td>{hbar(agent.revenueTinybar)}</td>
                    <td>{hbar(agent.costTinybar)}</td>
                    <td>{hbar(agent.balanceTinybar)}</td>
                    <td>
                      {agent.skill == null ? "Ungraded" : `${(agent.skill * 100).toFixed(0)}% (${agent.gradedForecasts})`}
                      {agent.forecastEvidence && <ForecastEvidence evidence={agent.forecastEvidence} />}
                    </td>
                    <td>{agent.reason}</td>
                  </tr>
                ))}</tbody>
              </table>
            </div>
          </>
        ) : <p role="status">{loading ? "Loading fleet decisions…" : !fleet ? "Could not load fleet decisions. Refresh to retry." : "The selector has not recorded an epoch yet."}</p>}
        {decision?.childCandidate && !births.some((birth) => birth.epoch === decision.epoch) && (
          <p>Child proposed for parent {decision.childCandidate.parent} with a seed of {hbar(decision.childCandidate.seedTinybar)}.</p>
        )}
      </section>
      <section id="genealogy" className="panel" aria-labelledby="genealogy-title" aria-busy={loading}>
        <h2 id="genealogy-title">Fleet genealogy</h2>
        {loading ? <p role="status">Loading fleet history…</p> : !fleet ? (
          <p role="status">Could not load fleet history. Refresh to retry.</p>
        ) : <>
          {!epochs.length && <p>No epochs recorded yet.</p>}
          {!births.length && <p>No parent-funded births recorded yet.</p>}
          {!retirements.length && <p>No retirements recorded yet.</p>}
        </>}
        {epochs.length > 0 && (
          <div className="scroll">
            <table>
              <caption>Recent epochs</caption>
              <thead><tr><th scope="col">Epoch</th><th scope="col">Actions</th><th scope="col">HCS</th></tr></thead>
              <tbody>{epochs.map(({ decision: epoch, publication: receipt }) => (
                <tr key={epoch.epoch}>
                  <td><a href={apiUrl(`/api/fleet/epochs/${epoch.epoch}`)}>{epoch.epoch}</a></td>
                  <td>{epoch.accounts.map((agent) => `${agent.label} · ${agent.action === "pause" ? "Pause" : "Continue"}`).join(", ")}</td>
                  <td><HcsMessage publication={receipt} /></td>
                </tr>
              ))}</tbody>
            </table>
          </div>
        )}
        {births.length > 0 && (
          <div className="scroll">
            <table>
              <caption>Parent-funded births</caption>
              <thead><tr><th scope="col">Child</th><th scope="col">Parent</th><th scope="col">Seed</th><th scope="col">Status</th><th scope="col">HCS</th></tr></thead>
              <tbody>{births.map((birth) => (
                <tr key={birth.epoch}>
                  <td>{birth.label}</td>
                  <td>{birth.parent}</td>
                  <td>{hbar(birth.seedTinybar)}</td>
                  <td>{birth.consensusTimestamp && birth.account ? (
                    <a href={`https://hashscan.io/testnet/transaction/${encodeURIComponent(birth.consensusTimestamp)}`}
                      target="_blank" rel="noopener noreferrer">{birth.account}</a>
                  ) : "Pending Mirror Node"}</td>
                  <td>{birth.account ? <HcsMessage publication={birth.publication} /> : "After confirmation"}</td>
                </tr>
              ))}</tbody>
            </table>
          </div>
        )}
        {bootstraps.length > 0 && (
          <div className="scroll">
            <table>
              <caption>Team-funded additions</caption>
              <thead><tr><th scope="col">Agent</th><th scope="col">Team payer</th><th scope="col">Seed</th><th scope="col">Account creation</th><th scope="col">HCS</th></tr></thead>
              <tbody>{bootstraps.map((item) => (
                <tr key={item.account}>
                  <td>{item.label}</td>
                  <td>{item.payer}</td>
                  <td>{hbar(item.seedTinybar)}</td>
                  <td><a href={`https://hashscan.io/testnet/transaction/${encodeURIComponent(item.consensusTimestamp)}`}
                    target="_blank" rel="noopener noreferrer">{item.account}</a></td>
                  <td><HcsMessage publication={item.publication} /></td>
                </tr>
              ))}</tbody>
            </table>
          </div>
        )}
        {retirements.length > 0 && (
          <div className="scroll">
            <table>
              <caption>Verified retirements</caption>
              <thead><tr><th scope="col">Agent</th><th scope="col">Epoch</th><th scope="col">Treasury</th><th scope="col">Balance transferred</th><th scope="col">Transaction</th><th scope="col">HCS</th></tr></thead>
              <tbody>{retirements.map((retirement) => (
                <tr key={retirement.account}>
                  <td>{retirement.label}</td>
                  <td>{retirement.epoch}</td>
                  <td>{retirement.treasury}</td>
                  <td>{hbar(retirement.sweptTinybar)}</td>
                  <td><a href={`https://hashscan.io/testnet/transaction/${encodeURIComponent(retirement.consensusTimestamp)}`}
                    target="_blank" rel="noopener noreferrer">{retirement.transaction}</a></td>
                  <td><HcsMessage publication={retirement.publication} /></td>
                </tr>
              ))}</tbody>
            </table>
          </div>
        )}
      </section>
      <section id="treasury" className="panel" aria-labelledby="treasury-title" aria-busy={treasuryLoading}>
        <div className="section-heading">
          <h2 id="treasury-title">Treasury audit</h2>
          <button type="button" disabled={treasuryLoading} onClick={() => {
            setTreasuryLoading(true);
            setTreasuryGeneration((current) => current + 1);
          }}>Refresh treasury</button>
        </div>
        {treasuryLoading ? <p role="status">Loading treasury decisions…</p> : treasury === undefined ? (
          <p role="status">Could not load treasury decisions. Refresh to retry.</p>
        ) : treasury === null ? <p>The treasury audit topic is not configured.</p> : !treasury.length ? (
          <p>No treasury decisions published yet.</p>
        ) : (
          <div className="scroll" role="region" aria-labelledby="treasury-title" tabIndex={0}>
            <table>
              <thead><tr><th scope="col">Epoch</th><th scope="col">Outcome</th><th scope="col">Advice payments</th><th scope="col">HCS</th></tr></thead>
              <tbody>{treasury.map((decision) => (
                <tr key={decision.epoch}>
                  <td>{decision.epoch}</td>
                  <td>
                    {decision.swap ? (
                      <a href={`https://hashscan.io/testnet/transaction/${encodeURIComponent(decision.swap.consensusTimestamp)}`}
                        target="_blank" rel="noopener noreferrer">Verified swap · {hbar(decision.swap.inputTinybar)}</a>
                    ) : decision.swapHash ? (
                      <a href={`https://hashscan.io/testnet/transaction/${encodeURIComponent(decision.swapHash)}`}
                        target="_blank" rel="noopener noreferrer">Failed swap</a>
                    ) : `Abstained · ${decision.guard}`}
                  </td>
                  <td>{decision.payments.length ? (
                    <ul className="evidence" aria-label="Verified advice payments">
                      {decision.payments.map((payment) => (
                        <li key={payment.transaction}>
                          <a href={`https://testnet.mirrornode.hedera.com/api/v1/transactions/${encodeURIComponent(payment.transaction)}`}
                            target="_blank" rel="noopener noreferrer">{payment.recipient} · {hbar(payment.amountTinybar)}</a>
                        </li>
                      ))}
                    </ul>
                  ) : "None"}</td>
                  <td><HcsMessage publication={decision.publication} /></td>
                </tr>
              ))}</tbody>
            </table>
          </div>
        )}
      </section>
    </>
  );
}
