"use client";

import { useEffect, useState } from "react";
import type { FleetSnapshot, LedgerSnapshot } from "../../../../src/contracts";
import { hbar, request } from "./api";

type Result = {
  ledger: LedgerSnapshot | null;
  fleet: FleetSnapshot | null;
};

export function AgentBooks() {
  const [result, setResult] = useState<Result | null>(null);
  const [generation, setGeneration] = useState(0);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    void Promise.allSettled([
      request<LedgerSnapshot>("/api/ledger"),
      request<FleetSnapshot>("/api/fleet"),
    ]).then(([ledger, fleet]) => {
      if (cancelled) return;
      setResult({
        ledger: ledger.status === "fulfilled" ? ledger.value : null,
        fleet: fleet.status === "fulfilled" ? fleet.value : null,
      });
      setLoading(false);
    });
    return () => { cancelled = true; };
  }, [generation]);

  const ledger = result?.ledger;
  const fleet = result?.fleet;
  const decision = fleet?.decision;
  const publication = fleet?.epochPublication;
  const entries = ledger?.entries ?? [];
  const births = fleet?.births ?? [];
  const retirements = fleet?.retirements ?? [];
  const totals = [
    ["External revenue", ledger?.externalRevenueTinybar],
    ["External input cost", ledger?.externalCostTinybar],
    ["Unclassified input cost", ledger?.unclassifiedCostTinybar],
  ] as const;

  return (
    <>
      <section className="totals" aria-label="Verified operating metrics">
        {totals.map(([label, value]) => (
          <article key={label}><h2>{label}</h2><strong>{value === undefined ? "—" : hbar(value)}</strong></article>
        ))}
      </section>
      <section className="panel" aria-labelledby="settlements-title" aria-busy={loading}>
        <div className="section-heading">
          <h2 id="settlements-title">Settlements</h2>
          <button type="button" disabled={loading} onClick={() => {
            setLoading(true);
            setGeneration((current) => current + 1);
          }}>Refresh</button>
        </div>
        <p role="status">
          {loading ? "Loading settlements…" : !ledger ? "Could not load the ledger. Refresh to retry." :
            entries.length ? "" : "There are no payment receipts yet."}
        </p>
        {entries.length > 0 && (
          <div className="scroll">
            <table>
              <thead><tr><th scope="col">Transaction</th><th scope="col">Type</th><th scope="col">Amount</th><th scope="col">Counterparty</th><th scope="col">Status</th></tr></thead>
              <tbody>{entries.map((entry) => (
                <tr key={entry.transaction}>
                  <td>{entry.consensusTimestamp ? (
                    <a href={`https://hashscan.io/testnet/transaction/${encodeURIComponent(entry.consensusTimestamp)}`} target="_blank" rel="noopener noreferrer">
                      {entry.transaction}
                    </a>
                  ) : entry.transaction}</td>
                  <td>{entry.kind === "cost" ? "Input cost" : "Revenue"}</td>
                  <td>{hbar(entry.amountTinybar)}</td>
                  <td>{entry.classification}</td>
                  <td>{entry.consensusTimestamp ? "Verified" : "Pending Mirror Node"}</td>
                </tr>
              ))}</tbody>
            </table>
          </div>
        )}
      </section>
      <section className="panel" aria-labelledby="fleet-title" aria-busy={loading}>
        <div className="section-heading">
          <h2 id="fleet-title">Fleet decisions</h2>
          {decision && <span className="network">Epoch {decision.epoch}</span>}
        </div>
        {decision ? (
          <>
            <ul className="evidence" aria-label="Epoch evidence">
              <li><a href={`/api/fleet/epochs/${decision.epoch}`} target="_blank" rel="noopener noreferrer">Decision JSON</a></li>
              <li>{publication ? (
                <a href={`https://testnet.mirrornode.hedera.com/api/v1/topics/${encodeURIComponent(publication.topic)}/messages/${encodeURIComponent(publication.sequence)}`}
                  target="_blank" rel="noopener noreferrer">HCS message #{publication.sequence}</a>
              ) : "No HCS message recorded"}</li>
            </ul>
            <div className="scroll">
              <table>
                <thead><tr><th scope="col">Agent</th><th scope="col">Decision</th><th scope="col">Next quote</th><th scope="col">External revenue</th><th scope="col">Input costs</th><th scope="col">Balance</th><th scope="col">Reason</th></tr></thead>
                <tbody>{decision.accounts.map((agent) => (
                  <tr key={agent.account}>
                    <td>{agent.label}</td>
                    <td>{agent.action === "pause" ? "Pause" : "Continue"}</td>
                    <td>{hbar(agent.nextPriceTinybar)}</td>
                    <td>{hbar(agent.revenueTinybar)}</td>
                    <td>{hbar(agent.costTinybar)}</td>
                    <td>{hbar(agent.balanceTinybar)}</td>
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
        {births.length > 0 && (
          <div className="scroll">
            <table>
              <caption>Parent-funded births</caption>
              <thead><tr><th scope="col">Child</th><th scope="col">Parent</th><th scope="col">Seed</th><th scope="col">Status</th></tr></thead>
              <tbody>{births.map((birth) => (
                <tr key={birth.epoch}>
                  <td>{birth.label}</td>
                  <td>{birth.parent}</td>
                  <td>{hbar(birth.seedTinybar)}</td>
                  <td>{birth.consensusTimestamp && birth.account ? (
                    <a href={`https://hashscan.io/testnet/transaction/${encodeURIComponent(birth.consensusTimestamp)}`}
                      target="_blank" rel="noopener noreferrer">{birth.account}</a>
                  ) : "Pending Mirror Node"}</td>
                </tr>
              ))}</tbody>
            </table>
          </div>
        )}
        {retirements.length > 0 && (
          <div className="scroll">
            <table>
              <caption>Verified retirements</caption>
              <thead><tr><th scope="col">Agent</th><th scope="col">Epoch</th><th scope="col">Treasury</th><th scope="col">Balance transferred</th><th scope="col">Transaction</th></tr></thead>
              <tbody>{retirements.map((retirement) => (
                <tr key={retirement.account}>
                  <td>{retirement.label}</td>
                  <td>{retirement.epoch}</td>
                  <td>{retirement.treasury}</td>
                  <td>{hbar(retirement.sweptTinybar)}</td>
                  <td><a href={`https://hashscan.io/testnet/transaction/${encodeURIComponent(retirement.consensusTimestamp)}`}
                    target="_blank" rel="noopener noreferrer">{retirement.transaction}</a></td>
                </tr>
              ))}</tbody>
            </table>
          </div>
        )}
      </section>
    </>
  );
}
