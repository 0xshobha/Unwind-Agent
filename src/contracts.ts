import type { GradedForecast } from "./forecast.ts";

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

export type WalletRelay = Settlement & { validStart: number; validThrough: number };

export type LedgerEntry = Settlement & {
  classification: "team" | "independent" | "unclassified";
  consensusTimestamp: string | null;
  hcsSequence?: string;
};

export type LedgerSnapshot = {
  externalPayerCount: number;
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
    role?: "quant" | "forge";
    action: "keep" | "pause";
    census: "active" | "paused";
    reason: string;
    nextPriceTinybar: string;
    revenueTinybar: string;
    costTinybar: string;
    balanceTinybar: string;
    balanceSnapshotTimestamp?: string;
    externalOrders: number;
    skill?: number | null;
    gradedForecasts?: number;
    forecastEvidence?: GradedForecast;
    fitnessTinybar?: string;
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

export type FleetBootstrap = {
  label: string;
  payer: string;
  account: string;
  transaction: string;
  consensusTimestamp: string;
  seedTinybar: string;
  feeTinybar: string;
};

export type FleetPublication = { topic: string; sequence: string };

export type FleetSnapshot = {
  decision: EpochDecision | null;
  epochs: { decision: EpochDecision; publication: FleetPublication | null }[];
  births: (FleetBirth & { publication: FleetPublication | null })[];
  retirements: (FleetRetirement & { publication: FleetPublication | null })[];
  bootstraps: (FleetBootstrap & { publication: FleetPublication | null })[];
  epochPublication: FleetPublication | null;
};

export type TreasurySettlement = {
  hash: string;
  transaction: string;
  consensusTimestamp: string;
  treasury: string;
  inputTinybar: string;
  receivedSauceAtomic: string;
  chargedFeeTinybar: string;
};


export type TreasurySwapFailure = {
  hash: string;
  owner: string;
  consensusTimestamp: string;
  result: string;
};

export type TreasuryAuditDecision = {
  epoch: number;
  guard: string;
  action: "swap" | "failed" | "abstained";
  swapHash: string | null;
  swap: TreasurySettlement | null;
  payments: { transaction: string; recipient: string; amountTinybar: string }[];
  publication: FleetPublication;
};
