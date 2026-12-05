const byId = (id) => document.getElementById(id);

function hbar(tinybar) {
  const value = BigInt(tinybar);
  const whole = value / 100_000_000n;
  const fraction = String(value % 100_000_000n).padStart(8, "0").replace(/0+$/, "");
  return `${whole}${fraction ? `.${fraction}` : ""} HBAR`;
}

async function loadLedger() {
  const status = byId("status");
  const refresh = byId("refresh");
  const settlements = byId("settlements");
  refresh.disabled = true;
  try {
    const response = await fetch("/api/ledger", { cache: "no-store", signal: AbortSignal.timeout(8000) });
    if (!response.ok) throw new Error("Ledger unavailable");
    const ledger = await response.json();
    byId("revenue").textContent = hbar(ledger.externalRevenueTinybar);
    byId("cost").textContent = hbar(ledger.externalCostTinybar);
    byId("unclassified").textContent = hbar(ledger.unclassifiedCostTinybar);
    const rows = ledger.entries.map((entry) => {
      const row = document.createElement("tr");
      const reference = row.insertCell();
      if (entry.consensusTimestamp) {
        const link = document.createElement("a");
        link.href = `https://hashscan.io/testnet/transaction/${encodeURIComponent(entry.consensusTimestamp)}`;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        link.textContent = entry.transaction;
        reference.append(link);
      } else {
        reference.textContent = entry.transaction;
      }
      row.insertCell().textContent = entry.kind === "cost" ? "Input cost" : "Revenue";
      row.insertCell().textContent = hbar(entry.amountTinybar);
      row.insertCell().textContent = entry.classification;
      row.insertCell().textContent = entry.consensusTimestamp ? "Verified" : "Pending Mirror Node";
      return row;
    });
    settlements.querySelector("tbody").replaceChildren(...rows);
    settlements.hidden = rows.length === 0;
    status.textContent = rows.length ? "" : "There are no payment receipts yet.";
  } catch {
    settlements.hidden = true;
    for (const id of ["revenue", "cost", "unclassified"]) byId(id).textContent = "—";
    status.textContent = "Could not load the ledger. Refresh to retry.";
  } finally {
    refresh.disabled = false;
  }
}

byId("refresh").addEventListener("click", loadLedger);
void loadLedger();

byId("report").addEventListener("submit", async (event) => {
  event.preventDefault();
  const status = byId("report-status");
  const result = byId("report-result");
  const submit = event.currentTarget.querySelector("button");
  const id = byId("token").value.trim();
  result.hidden = true;
  status.textContent = "Requesting the report…";
  submit.disabled = true;
  try {
    const response = await fetch(`/a/quant/tokens/${encodeURIComponent(id)}`, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(8000),
    });
    if (response.status === 402) {
      status.textContent = "This report requires an x402 payment. Use the project’s 'pnpm buy' command with a Hedera testnet account.";
      return;
    }
    const report = await response.json();
    if (!response.ok) {
      status.textContent = report.error || "Could not load the report.";
      return;
    }
    byId("report-token").textContent = `${report.symbol} · ${report.status}`;
    const findings = [...report.restrictions, ...report.controls.map((control) => control.capability)];
    const items = findings.map((finding) => {
      const item = document.createElement("li");
      item.textContent = finding;
      return item;
    });
    byId("report-controls").replaceChildren(...items);
    byId("report-source").href = `https://testnet.mirrornode.hedera.com/api/v1/tokens/${encodeURIComponent(report.tokenId)}`;
    result.hidden = false;
    status.textContent = findings.length ? "" : "Mirror Node reports no controls or active restrictions covered by this report.";
  } catch {
    status.textContent = "Could not load the report. Try again.";
  } finally {
    submit.disabled = false;
  }
});
