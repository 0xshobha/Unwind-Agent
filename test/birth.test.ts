import assert from "node:assert/strict";
import { test } from "node:test";
import { Client, PrivateKey, TopicMessageSubmitTransaction, Transaction } from "@hiero-ledger/sdk";
import { birthFeeCap, checkBirthFunding, matchesChildAccount, readBirthEvidence, readBootstrapEvidence } from "../src/birth-policy.ts";
import type { EpochDecision } from "../src/contracts.ts";
import { openLedger } from "../src/ledger.ts";
import { additionalQuants } from "../src/fleet-config.ts";

const plan = {
  epoch: 100, label: "quant-c", parent: "0.0.71", wallet: "0x1234567890123456789012345678901234567890",
  seedTinybar: "400000000", priceTinybar: "4500000", transaction: "0.0.71-1796458561-908000387",
};
const account = "0.0.72";
const timestamp = "1796458572.065428595";
const total = BigInt(plan.seedTinybar) + birthFeeCap;
const epoch: EpochDecision = {
  epoch: plan.epoch,
  accounts: [{
    account: plan.parent, label: "quant-a", action: "keep", census: "active", reason: "Eligible", externalOrders: 4,
    nextPriceTinybar: "5000000", costTinybar: "10", revenueTinybar: String(total + 10n), balanceTinybar: String(total + 20n),
  }],
  childCandidate: { parent: plan.parent, seedTinybar: plan.seedTinybar, priceTinybar: plan.priceTinybar },
};

test("a birth requires verified earnings and enough balance to preserve runway after fees", () => {
  assert.equal(checkBirthFunding(epoch, total + 20n).parent, plan.parent);
  assert.throws(() => checkBirthFunding(epoch, total + 19n), /runway/);
  assert.throws(() => checkBirthFunding({
    ...epoch, accounts: [{ ...epoch.accounts[0]!, revenueTinybar: String(total + 9n) }],
  }, total + 100n), /earnings/);
  assert.throws(() => checkBirthFunding({ ...epoch, childCandidate: null }, total + 20n), /eligible/);
});

test("child creation evidence binds the parent transaction, child account and seed", () => {
  const tx = {
    transaction_id: plan.transaction, name: "CRYPTOCREATEACCOUNT", result: "SUCCESS", nonce: 0, scheduled: false,
    entity_id: account, consensus_timestamp: timestamp, charged_tx_fee: 123,
    transfers: [{ account, amount: 400_000_000, is_approval: false },
      { account: plan.parent, amount: -400_000_123, is_approval: false }],
  };
  assert.deepEqual(readBirthEvidence({ transactions: [tx] }, plan), { account, timestamp });
  assert.equal(readBirthEvidence({ transactions: [{ ...tx, result: "INSUFFICIENT_TX_FEE" }] }, plan), undefined);
  assert.equal(readBirthEvidence({ transactions: [tx] }, { ...plan, parent: "0.0.75" }), undefined);
  assert.equal(readBirthEvidence({ transactions: [tx] }, { ...plan, seedTinybar: "399999999" }), undefined);
  assert.equal(readBirthEvidence({ transactions: [{ ...tx, transfers: [tx.transfers[0]] }] }, plan), undefined);
  const fee = Number(birthFeeCap) + 1;
  const overCap = { ...tx, charged_tx_fee: fee,
    transfers: [tx.transfers[0], { ...tx.transfers[1], amount: -400_000_000 - fee }] };
  assert.equal(readBirthEvidence({ transactions: [overCap] }, plan), undefined);
  const child = { account, created_timestamp: timestamp, evm_address: plan.wallet };
  assert.equal(matchesChildAccount(child, account, timestamp, plan.wallet), true);
  assert.equal(matchesChildAccount({ ...child, created_timestamp: "1.000000000" }, account, timestamp, plan.wallet), false);
});

test("hosted enrollment assigns the recorded price and rejects invalid reuse of birth identifiers", () => {
  const ledger = openLedger(":memory:", new Set(), new Set());
  const child = { label: plan.label, account, privateKey: "fixture" };
  const parse = (entry: object) => additionalQuants(JSON.stringify([entry]), new Set(), ledger.hostedQuantBirthPrice);
  try {
    ledger.recordEpoch(epoch);
    assert.deepEqual(parse(child), [{ ...child, priceTinybar: "5000000" }]);
    ledger.prepareBirth(plan, Uint8Array.of(1));
    assert.throws(() => parse(child), /confirmed parent-funded birth/);
    ledger.confirmBirth(plan.epoch, plan.transaction, account, timestamp);
    assert.deepEqual(parse(child), [{ ...child, priceTinybar: plan.priceTinybar }]);
    assert.throws(() => parse({ ...child, priceTinybar: "5000000" }), /recorded birth/);
    assert.throws(() => parse({ ...child, account: "0.0.73" }), /confirmed parent-funded birth/);
    assert.throws(() => parse({ ...child, label: "quant-other" }), /confirmed parent-funded birth/);
    const bootstrap = { label: "quant-boot", account: "0.0.74", payer: plan.parent,
      transaction: "0.0.71-1796458562-908000387", seedTinybar: "100", feeTinybar: "12", consensusTimestamp: timestamp };
    ledger.recordBootstrap(bootstrap);
    assert.equal(parse({ ...child, label: bootstrap.label, account: bootstrap.account })[0]?.priceTinybar, "5000000");
    assert.throws(() => parse({ ...child, label: bootstrap.label, account: "0.0.75" }), /recorded team-funded addition/);
  } finally {
    ledger.close();
  }
});

test("a prepared epoch birth persists one signed transaction and only exposes public status", () => {
  const ledger = openLedger(":memory:", new Set(), new Set());
  try {
    assert.equal(ledger.prepareBirth(plan, Uint8Array.of(1)), false);
    ledger.recordEpoch(epoch);
    assert.equal(ledger.prepareBirth(plan, Uint8Array.of(1)), true);
    assert.equal(ledger.prepareBirth({ ...plan, label: "quant-d" }, Uint8Array.of(2)), false);
    assert.deepEqual(ledger.birth(epoch.epoch)?.signed, Uint8Array.of(1));
    assert.deepEqual(ledger.pendingBirths(), [{ ...plan, account: null, consensusTimestamp: null }]);
    assert.equal(ledger.confirmBirth(epoch.epoch, "0.0.71-1796458562-908000387", account, timestamp), false);
    assert.equal(ledger.confirmBirth(epoch.epoch, plan.transaction, account, timestamp), true);
    assert.deepEqual(ledger.births(), [{ ...plan, account, consensusTimestamp: timestamp, publication: null }]);
    assert.deepEqual(ledger.pendingBirths(), []);
    assert.equal(ledger.confirmBirth(epoch.epoch, plan.transaction, "0.0.75", timestamp), false);
  } finally {
    ledger.close();
  }
});

test("HCS genealogy only publishes mirrored births and retries with the same signed bytes", () => {
  const ledger = openLedger(":memory:", new Set(), new Set());
  const topic = "0.0.90";
  const hcsTx = "0.0.11@1796458581.908000387";
  try {
    ledger.recordEpoch(epoch);
    ledger.prepareBirth(plan, Uint8Array.of(1));
    const genealogy = ledger.birthPublications;
    assert.equal(genealogy.next(topic), undefined);
    assert.equal(genealogy.prepare(topic, plan.transaction, hcsTx, Uint8Array.of(2)), false);

    ledger.confirmBirth(epoch.epoch, plan.transaction, account, timestamp);
    assert.equal(genealogy.next(topic)?.entry.account, account);
    assert.equal(genealogy.prepare(topic, plan.transaction, hcsTx, Uint8Array.of(2)), true);
    assert.equal(genealogy.prepare(topic, plan.transaction, "0.0.11@1796458582.908000387", Uint8Array.of(3)), false);
    assert.deepEqual(genealogy.next(topic)?.signed, Uint8Array.of(2));
    assert.equal(genealogy.complete(topic, plan.transaction, hcsTx, "5"), true);
    assert.deepEqual(ledger.births(topic)[0]?.publication, { topic, sequence: "5" });
    assert.equal(ledger.births("0.0.91")[0]?.publication, null);
    assert.equal(genealogy.next(topic), undefined);
    assert.equal(ledger.settlementPublications.next(topic), undefined);
  } finally {
    ledger.close();
  }
});


test("signed HCS genealogy preserves the exact topic and public message across restart", async () => {
  const key = PrivateKey.generateECDSA();
  const client = Client.forTestnet().setOperator("0.0.11", key);
  const message = JSON.stringify({ v: 1, event: "BIRTH", ...plan, account, consensusTimestamp: timestamp });
  try {
    const signed = await new TopicMessageSubmitTransaction()
      .setTopicId("0.0.90").setMessage(message).setMaxChunks(1).freezeWith(client).sign(key);
    const recovered = Transaction.fromBytes(signed.toBytes());
    assert.ok(recovered instanceof TopicMessageSubmitTransaction);
    assert.equal(recovered.topicId?.toString(), "0.0.90");
    assert.equal(Buffer.from(recovered.message!).toString("utf8"), message);
    assert.ok(key.publicKey.verifyTransaction(recovered));
  } finally {
    client.close();
  }
});

test("a team-funded bootstrap requires the exact seed and fee debit and queues its own receipt", () => {
  const input = { label: plan.label, account, payer: plan.parent, transaction: plan.transaction, seedTinybar: plan.seedTinybar };
  const accountRecord = { account, deleted: false, created_timestamp: timestamp };
  const tx = { transaction_id: plan.transaction, name: "CRYPTOCREATEACCOUNT", result: "SUCCESS", nonce: 0,
    scheduled: false, entity_id: account, consensus_timestamp: timestamp, charged_tx_fee: 123,
    transfers: [{ account, amount: 400_000_000, is_approval: false },
      { account: plan.parent, amount: -400_000_123, is_approval: false }] };
  const getProof = () => readBootstrapEvidence({ transactions: [tx] }, accountRecord, input);
  const proof = getProof();
  assert.deepEqual(proof, { ...input, feeTinybar: "123", consensusTimestamp: timestamp });
  assert.equal(readBootstrapEvidence({ transactions: [tx] }, { ...accountRecord, created_timestamp: "1.000000000" }, input), undefined);
  tx.transfers[1]!.amount++;
  assert.equal(getProof(), undefined);
  assert.ok(proof);
  const ledger = openLedger(":memory:", new Set(), new Set());
  const topic = "0.0.90";
  const publication = "0.0.11-1796458581-908000387";
  try {
    assert.equal(ledger.recordBootstrap(proof), true);
    assert.equal(ledger.recordBootstrap(proof), false);
    assert.throws(() => ledger.recordBootstrap({ ...proof, label: "quant-other" }), /conflicts/);
    assert.equal(ledger.birthPublications.next(topic), undefined);
    assert.deepEqual(ledger.bootstrapPublications.next(topic)?.entry, proof);
    assert.equal(ledger.bootstrapPublications.prepare(topic, proof.transaction, publication, Uint8Array.of(1)), true);
    assert.equal(ledger.bootstrapPublications.complete(topic, proof.transaction, publication, "9"), true);
    assert.deepEqual(ledger.bootstraps(topic), [{ ...proof, publication: { topic, sequence: "9" } }]);
  } finally { ledger.close(); }
});
