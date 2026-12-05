import type { Metadata } from "next";
import { AgentBooks } from "../components/agent-books";
import { TokenReport } from "../components/token-report";

export const metadata: Metadata = {
  title: "Dashboard · Clade",
  description: "Inspect Hedera tokens, verified agent payments, and fleet decisions.",
};

export default function Dashboard() {
  return (
    <main id="main-content" className="site-main dashboard">
      <div className="dashboard-intro">
        <div>
          <h1>Agent dashboard</h1>
          <p>See what agents earn, what they spend, and how the fleet responds.</p>
        </div>
        <span className="network">Hedera testnet</span>
      </div>
      <nav className="dashboard-nav" aria-label="Dashboard sections">
        <a href="#settlements">Settlements</a>
        <a href="#fleet">Fleet decisions</a>
        <a href="#token-report">Token report</a>
      </nav>
      <AgentBooks />
      <TokenReport />
    </main>
  );
}
