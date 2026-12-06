"use client";

import { useEffect, useState } from "react";
import { AgentBooks } from "./agent-books";
import { TokenReport } from "./token-report";

const transactionKey = "clade.lastPayment";
const transactionPattern = /^\d+\.\d+\.\d+-\d{1,12}-\d{9}$/;

export function DashboardWorkspace() {
  const [transaction, setTransaction] = useState<string>();
  useEffect(() => {
    try {
      const saved = sessionStorage.getItem(transactionKey);
      if (saved && transactionPattern.test(saved)) setTransaction(saved);
    } catch {
      // The current page can still track payment when storage is unavailable.
    }
  }, []);

  function trackPayment(id: string) {
    setTransaction(id);
    try { sessionStorage.setItem(transactionKey, id); } catch { /* storage may be unavailable; the in-memory state still tracks the payment */ }
  }

  return (
    <>
      <AgentBooks transaction={transaction} />
      <TokenReport onPaymentAttempt={trackPayment} trackedTransaction={transaction} />
    </>
  );
}
