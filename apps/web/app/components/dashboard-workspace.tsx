"use client";

import { useState } from "react";
import { AgentBooks } from "./agent-books";
import { TokenReport } from "./token-report";

export function DashboardWorkspace() {
  const [transaction, setTransaction] = useState<string>();
  return (
    <>
      <AgentBooks transaction={transaction} />
      <TokenReport onPaymentAttempt={setTransaction} />
    </>
  );
}
