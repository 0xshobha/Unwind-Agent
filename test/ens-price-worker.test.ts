import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parseEnv } from "node:util";
import { TransactionNotFoundError, TransactionReceiptNotFoundError, keccak256, parseTransaction, type Hex } from "viem";
import { generatePrivateKey } from "viem/accounts";
import { ensPriceDelegates, ensureEnsPriceDelegate, runEnsPriceCycle } from "../src/ens-price.ts";
import { openLedger } from "../src/ledger.ts";
import { epochSeconds, selectEpoch } from "../src/selector.ts";

test("ENS delegate setup can add Forge without replacing Quant and reuses its saved key on retry", async () => {
  const temp = await mkdtemp(join(tmpdir(), "clade-delegates-"));
  const path = join(temp, ".env");
  const key = "CLADE_ENS_PRICE_DELEGATES";
  const prior = process.env[key];
  const quantResolver = "0x1111111111111111111111111111111111111111";
  const forgeResolver = "0x2222222222222222222222222222222222222222";
  try {
    await writeFile(path, `# setup\n${key}=\n`, { mode: 0o600 });
    const quant = await ensureEnsPriceDelegate("quant", quantResolver, path);
    const forge = await ensureEnsPriceDelegate("forge", forgeResolver, path);
    assert.notEqual(quant.address, forge.address);
    assert.equal((await ensureEnsPriceDelegate("forge", forgeResolver, path)).address, forge.address);
    await assert.rejects(ensureEnsPriceDelegate("forge", quantResolver, path), /different resolver/);
    const envText = await readFile(path, "utf8");
    assert.ok(envText.startsWith("# setup\n"));
    const roster = ensPriceDelegates(parseEnv(envText)[key]!);
    assert.deepEqual(roster.map(({ label, delegate }) => [label, delegate]), [["quant", quant.address], ["forge", forge.address]]);
  } finally {
    if (prior === undefined) delete process.env[key];
    else process.env[key] = prior;
    await rm(temp, { recursive: true, force: true });
  }
});

test("ENS automation persists signed bytes before relay and recovers one finalized PRICE publication", async () => {
  const state = openLedger(":memory:", new Set(), new Set());
  const audit = openLedger(":memory:", new Set(), new Set());
  const epoch = 166340;
  const timestamp = BigInt((epoch + 1) * epochSeconds + 120);
  const resolver = "0x1111111111111111111111111111111111111111";
  const roster = ensPriceDelegates(JSON.stringify([{ label: "quant", resolver, privateKey: generatePrivateKey() }]));
  const delegate = roster[0]!.delegate;
  const blockHash = `0x${"22".repeat(32)}` as const;
  let blockNumber: bigint | undefined;
  let finalized = false;
  let mined = false;
  let current = "5000000";
  let gasPrice = 100n;
  const relays: Hex[] = [];
  const client = {
    async getEnsResolver() { return resolver; },
    async getEnsText({ key, blockNumber: atBlock }: { key: string; blockNumber?: bigint }) {
      blockNumber = atBlock;
      return key === "eth.clade.hedera-account" ? "0.0.12" : current;
    },
    async readContract({ functionName, args }: { functionName: string; args?: [bigint] }) {
      return functionName === "ROOT_RESOURCE" || args?.[0] === 0n ? 0n : 16n;
    },
    async prepareTransactionRequest(call: object) {
      return { ...call, chainId: 11155111, gas: 25_000n, maxFeePerGas: gasPrice, maxPriorityFeePerGas: 1n, nonce: 3 };
    },
    async sendRawTransaction({ serializedTransaction }: { serializedTransaction: Hex }) {
      const hash = keccak256(serializedTransaction);
      assert.equal(audit.pendingEnsPrices()[0]?.hash, hash);
      relays.push(serializedTransaction);
      if (relays.length === 1) throw new Error("Response lost");
      return hash;
    },
    async getTransactionReceipt({ hash }: { hash: Hex }) {
      if (!mined) throw new TransactionReceiptNotFoundError({ hash });
      return { transactionHash: hash, blockNumber: 100n, blockHash, status: "success" };
    },
    async getBlock({ blockTag }: { blockTag?: string }) {
      return { number: blockTag === "finalized" && !finalized ? 99n : 100n, hash: blockHash, timestamp };
    },
    async getTransaction({ hash }: { hash: Hex }) {
      if (!mined) throw new TransactionNotFoundError({ hash });
      const signed = parseTransaction(relays[0]!);
      return { blockNumber: 100n, blockHash, to: signed.to, from: delegate, input: signed.data, value: signed.value ?? 0n };
    },
    async getTransactionCount() { return 3; },
  } as unknown as Parameters<typeof runEnsPriceCycle>[0];
  const run = (spending = true, at = timestamp, cap = 3_000_000n) =>
    runEnsPriceCycle(client, state, audit, "clade.eth", roster, cap, spending, () => at);
  try {
    const decision = selectEpoch(epoch, [{
      label: "quant", account: "0.0.12", price: 5_000_000n, minimumPrice: 4_500_000n, maximumPrice: 20_000_000n,
      balance: 100_000_000n, revenue: 0n, costs: 0n, externalOrders: 0, status: "active",
    }]);
    state.recordEpoch(decision);
    gasPrice = 150n;
    await assert.rejects(run(), /need reconciliation/);
    assert.equal(audit.pendingEnsPrices().length, 0);
    gasPrice = 100n;
    await assert.rejects(run(), /need reconciliation/);
    assert.equal(relays.length, 1);
    assert.equal(audit.pendingEnsPrices().length, 1);
    assert.equal(audit.prepareEnsPrice({ ...audit.pendingEnsPrices()[0]!, epoch: epoch + 1 }), false);
    await run(false);
    await run(true, timestamp, 1n);
    await run(true, timestamp + BigInt(epochSeconds));
    assert.equal(relays.length, 1);
    await run();
    assert.deepEqual(relays, [relays[0], relays[0]]);
    mined = true;
    current = "4500000";
    await run(false);
    assert.equal(audit.marketPublications.next("0.0.20"), undefined);
    assert.equal(audit.pendingEnsPrices().length, 1);
    finalized = true;
    state.recordEpoch({ ...decision, epoch: epoch + 1 });
    await run(false, timestamp + BigInt(epochSeconds));
    assert.equal(blockNumber, 100n);
    assert.equal(audit.pendingEnsPrices().length, 0);
    const publication = audit.marketPublications.next("0.0.20");
    assert.equal(publication?.source, keccak256(relays[0]!));
    assert.equal(publication?.entry.event, "PRICE");
    assert.equal(publication?.entry.epoch, epoch);
    await run(false);
    assert.deepEqual(audit.marketPublications.next("0.0.20"), publication);
  } finally {
    state.close();
    audit.close();
  }
});
