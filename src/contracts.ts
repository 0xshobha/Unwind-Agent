export type TokenReport = {
  tokenId: string;
  name: string;
  symbol: string;
  type: string;
  status: "active" | "deleted" | "paused";
  restrictions: string[];
  controls: { key: string; capability: string }[];
  source: string;
  observedAt: string;
};

export type Settlement = {
  transaction: string;
  from: string;
  to: string;
  amountTinybar: string;
  kind: "revenue" | "cost";
};

export type LedgerEntry = Settlement & {
  classification: "team" | "independent" | "unclassified";
  consensusTimestamp: string | null;
};

export type LedgerSnapshot = {
  externalRevenueTinybar: string;
  externalCostTinybar: string;
  unclassifiedCostTinybar: string;
  entries: LedgerEntry[];
};

export type EpochDecision = {
  epoch: number;
  accounts: {
    account: string;
    label: string;
    action: "keep" | "pause";
    census: "active" | "paused";
    reason: string;
    nextPriceTinybar: string;
    revenueTinybar: string;
    costTinybar: string;
    balanceTinybar: string;
    externalOrders: number;
  }[];
  childCandidate: { parent: string; priceTinybar: string; seedTinybar: string } | null;
};

export type FleetBirth = {
  epoch: number;
  label: string;
  parent: string;
  wallet: string;
  seedTinybar: string;
  priceTinybar: string;
  transaction: string;
  account: string | null;
  consensusTimestamp: string | null;
};

export type FleetRetirement = {
  epoch: number;
  label: string;
  account: string;
  treasury: string;
  transaction: string;
  consensusTimestamp: string;
  sweptTinybar: string;
};

export type FleetSnapshot = {
  decision: EpochDecision | null;
  births: FleetBirth[];
  retirements: FleetRetirement[];
  epochPublication: { topic: string; sequence: string } | null;
};
