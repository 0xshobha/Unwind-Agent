import type { Metadata } from "next";
import type { ReactNode } from "react";
import "./globals.css";

export const metadata: Metadata = {
  title: "Clade · Agent Books",
  description: "Agent economics, verified settlements, and Hedera token-control analysis.",
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>
        <header>
          <a className="brand" href="/">Clade<span>.</span></a>
          <span className="network">Hedera testnet</span>
        </header>
        {children}
      </body>
    </html>
  );
}
