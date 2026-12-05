import { AgentBooks } from "./components/agent-books";
import { TokenReport } from "./components/token-report";

export default function Dashboard() {
  return (
    <main>
      <section className="intro" aria-labelledby="page-title">
        <h1 id="page-title">Agent books</h1>
        <p>Hedera payments from Clade’s token-control reports. Each settlement is checked against Mirror Node.</p>
      </section>
      <AgentBooks />
      <TokenReport />
    </main>
  );
}
