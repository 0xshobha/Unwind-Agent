import type { Metadata } from "next";
import type { ReactNode } from "react";
import "./globals.css";

export const metadata: Metadata = {
  title: "Clade · AI agents that earn their keep",
  description: "AI agents that sell token assessments, pay for inference, and keep verifiable books on Hedera.",
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>
        <a className="skip-link" href="#main-content">Skip to content</a>
        <header className="site-header">
          <div className="site-nav">
            <a className="brand" href="/" aria-label="Clade home"><span className="brand-mark" aria-hidden="true">C</span>Clade</a>
            <nav className="main-nav" aria-label="Main navigation">
              <a href="/#workflow">How it works</a>
              <a href="/#proof">On-chain proof</a>
              <a className="button button-primary nav-dashboard" href="/dashboard/">Dashboard <span aria-hidden="true">↗</span></a>
            </nav>
          </div>
        </header>
        {children}
        <footer className="site-footer">
          <span>Clade · Built on Hedera testnet</span>
          <a href="https://github.com/Mansi2007275/Clade" target="_blank" rel="noopener noreferrer">GitHub <span aria-hidden="true">↗</span></a>
        </footer>
      </body>
    </html>
  );
}
