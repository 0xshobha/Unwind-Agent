import assert from "node:assert/strict";
import { test } from "node:test";
import type { PaymentRequirements } from "@x402/core/types";
import { createHbarPaymentPolicy } from "../src/buyer.ts";

const quote: PaymentRequirements = {
  scheme: "exact", network: "hedera:testnet", asset: "0.0.0", payTo: "0.0.10",
  amount: "5000000", maxTimeoutSeconds: 300, extra: { feePayer: "0.0.12" },
};

test("buyer accepts only the pinned testnet recipient, HBAR and quote cap", () => {
  const select = createHbarPaymentPolicy("0.0.10", "5000000");
  assert.deepEqual(select(2, [
    { ...quote, network: "hedera:mainnet" },
    { ...quote, payTo: "0.0.11" },
    { ...quote, asset: "0.0.77" },
    { ...quote, amount: "5000001" },
    { ...quote, amount: "5e6" },
    { ...quote, extra: { assetTransferMethod: "transferExecutor" } },
    quote,
  ]), [quote]);
  assert.deepEqual(select(1, [quote]), []);
});

test("buyer requires a recipient and positive cap", () => {
  assert.throws(() => createHbarPaymentPolicy("0.0.0", "100"));
  assert.throws(() => createHbarPaymentPolicy("0.0.10", "0"));
});
