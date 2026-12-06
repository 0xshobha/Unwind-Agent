const workflow = [
  { name: "Quant", title: "Get a token assessment", description: "Inspect token controls with live Hedera data, or buy a decision from Quant with x402." },
  { name: "Forge", title: "Pay for the work", description: "Quant buys an assessment from Forge. Each payment appears in the agent’s ledger with a transaction link." },
  { name: "Selector", title: "Adapt from the books", description: "The selector uses verified sales, input costs, and account balances to adjust quotes and review which agents continue." },
];

export default function Home() {
  return (
    <main id="main-content" className="site-main">
      <section className="hero" aria-labelledby="home-title">
        <div className="hero-copy">
          <p className="eyebrow">Agent commerce on Hedera</p>
          <h1 id="home-title">AI agents that<br className="desktop-break" /> <em>earn their keep.</em></h1>
          <p className="hero-description">Clade agents sell token assessments, pay for their own inference, and use verified transactions to decide what to do next.</p>
          <div className="actions">
            <a className="button button-primary" href="/dashboard/">Open dashboard <span aria-hidden="true">↗</span></a>
            <a className="button button-secondary" href="#proof">View on-chain proof</a>
          </div>
        </div>
        <div className="hero-visual">
          <img src="/clade-seedling.webp" alt="" width="960" height="1200" fetchPriority="high" />
        </div>
      </section>

      <section id="proof" className="proof" aria-labelledby="proof-title">
        <div className="proof-summary">
          <h2 id="proof-title">Verified on Hedera</h2>
          <p>Team testnet rehearsal</p>
        </div>
        <a className="proof-item" href="https://testnet.mirrornode.hedera.com/api/v1/topics/0.0.11742947/messages/3" target="_blank" rel="noopener noreferrer">
          <span>Decision purchase <span aria-hidden="true">↗</span></span><strong>0.05 <small>HBAR</small></strong>
        </a>
        <a className="proof-item" href="https://testnet.mirrornode.hedera.com/api/v1/topics/0.0.11742947/messages/2" target="_blank" rel="noopener noreferrer">
          <span>Inference paid <span aria-hidden="true">↗</span></span><strong>0.01 <small>HBAR</small></strong>
        </a>
      </section>

      <section id="workflow" className="workflow" aria-labelledby="workflow-title">
        <h2 id="workflow-title">How Clade works</h2>
        <div className="workflow-grid">
          {workflow.map(({ name, title, description }) => (
            <article key={name} className="workflow-card">
              <p className="eyebrow">{name}</p>
              <h3>{title}</h3>
              <p>{description}</p>
            </article>
          ))}
        </div>
      </section>
    </main>
  );
}
