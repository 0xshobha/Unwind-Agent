import assert from "node:assert/strict";
import { test } from "node:test";
import { encodeAbiParameters, encodeEventTopics, encodeFunctionData } from "viem";
import { encodePaymentRequiredHeader } from "@x402/core/http";
import { getAgentName, hasHbarPreference, validPrice } from "../src/ens.ts";
import { agentId, cladeIdentity, hederaRegistryReference, identityAbi, identityRegistry, paymentEndpoint, registeredEndpoint, registrationFromReceipt, verificationKey, verifyIdentityQuote } from "../src/identity.ts";

test("ENS discovery pins the root and exact HTTPS service origin", () => {
  assert.equal(getAgentName("QUANT.clade.eth", "clade.eth"), "quant.clade.eth");
  assert.throws(() => getAgentName("quant.elsewhere.eth", "clade.eth"));
  assert.throws(() => getAgentName("extra.quant.clade.eth", "clade.eth"));
  assert.throws(() => paymentEndpoint("https://clade.example@other.example", "https://clade.example"));
  assert.throws(() => paymentEndpoint("http://clade.example", "https://clade.example"));
  assert.equal(paymentEndpoint("https://clade.example/a/quant/decide", "https://clade.example").pathname, "/a/quant/decide");
});

test("ENS identity verification and price fields use canonical chain and account formats", () => {
  assert.equal(hederaRegistryReference, "0x00010000020128148004a818bfb912233c491871b3d84c89a494bd9e");
  assert.equal(verificationKey(agentId("42")), `agent-registration[${hederaRegistryReference}][42]`);
  assert.throws(() => agentId("1][2"));
  assert.throws(() => validPrice("1e9"));
  assert.equal(validPrice("5000000"), "5000000");
});

test("Clade registrations distinguish users' paid services and bind the exact ENS endpoint", () => {
  const quant = new URL("https://clade.example/a/quant-alder/decide");
  const forge = new URL("https://clade.example/a/forge/assess");
  const a = cladeIdentity(quant);
  const b = cladeIdentity(forge, "forge.clade.eth");
  assert.equal(a.registration.name, "Clade Quant Alder");
  assert.equal(b.registration.name, "Clade Forge");
  assert.equal(registeredEndpoint(b.uri, forge, "forge.clade.eth").href, forge.href);
  assert.throws(() => registeredEndpoint(b.uri, forge, "quant.clade.eth"), /does not claim/);
  assert.throws(() => registeredEndpoint(b.uri, quant), /differs/);
  assert.throws(() => cladeIdentity(new URL("https://clade.example/a/forge/assess?agent=quant")), /endpoint/);
});

test("an ERC-8004 send requires a live-style x402 testnet quote payable to the identity wallet", async () => {
  const account = "0.0.4321";
  const owner = "0x1111111111111111111111111111111111111111";
  const endpoint = new URL("https://clade.example/a/forge/assess");
  let target = account;
  let resource = endpoint.href;
  const prepare = async (url: RequestInfo | URL, options?: RequestInit) => {
    assert.equal(options?.redirect, "error");
    if (String(url) === endpoint.href) {
      assert.equal(options?.method, "POST");
      const facts = JSON.parse(options?.body as string);
      assert.equal(facts.status, "active");
      assert.deepEqual(facts.controls, ["Wipe tokens from individual accounts"]);
      const quote = encodePaymentRequiredHeader({ x402Version: 2, resource: { url: resource }, accepts: [{
        scheme: "exact", network: "hedera:testnet", asset: "0.0.0", amount: "900000",
        payTo: target, maxTimeoutSeconds: 120, extra: { feePayer: "0.0.3" },
      }] });
      return new Response(null, { status: 402, headers: { "Payment-Required": quote } });
    }
    if (String(url) === "https://testnet.mirrornode.hedera.com/api/v1/tokens/0.0.1183558") {
      return Response.json({
        token_id: "0.0.1183558", name: "Fixture", symbol: "FIX", type: "FUNGIBLE_COMMON",
        deleted: false, freeze_default: false, pause_status: "NOT_APPLICABLE",
        admin_key: null, pause_key: null, freeze_key: null, kyc_key: null, wipe_key: { key: "fixture" },
        supply_key: null, fee_schedule_key: null,
      });
    }
    assert.equal(String(url), `https://testnet.mirrornode.hedera.com/api/v1/accounts/${owner}`);
    return Response.json({ account, evm_address: owner, deleted: false });
  };
  assert.equal(await verifyIdentityQuote(endpoint, owner, prepare), account);
  target = "0.0.9999";
  await assert.rejects(verifyIdentityQuote(endpoint, owner, prepare), /exact resource and expected Hedera HBAR recipient/);
  target = account;
  resource = "https://elsewhere.example/a/forge/assess";
  await assert.rejects(verifyIdentityQuote(endpoint, owner, prepare), /exact resource/);
});


test("ERC-8004 receipt verification binds the exact owner, registry and metadata", () => {
  const owner = "0x1111111111111111111111111111111111111111";
  const { uri } = cladeIdentity(new URL("https://clade.example/a/quant/decide"));
  const transaction = { from: owner, to: identityRegistry,
    input: encodeFunctionData({ abi: identityAbi, functionName: "register", args: [uri] }),
  } as const;
  const log = { address: identityRegistry, data: encodeAbiParameters([{ type: "string" }], [uri]),
    topics: encodeEventTopics({ abi: identityAbi, eventName: "Registered", args: { agentId: 41n, owner } }),
  };
  const receipt = { status: "success" as const, logs: [log as Parameters<typeof registrationFromReceipt>[0]["logs"][number]] };
  assert.deepEqual(registrationFromReceipt(receipt, transaction), { owner, id: 41n, uri });
  assert.throws(() => registrationFromReceipt(receipt, { ...transaction, to: owner }), /registry/);
  assert.throws(() => registrationFromReceipt(receipt, { ...transaction, from: "0x2222222222222222222222222222222222222222" }), /owner/);
});

test("ENS payment preferences recognize HBAR within a complete multichain record", () => {
  const ethereum = "00010000010100";
  const hbar = "0001000002012800";
  assert.equal(hasHbarPreference(`0x${hbar}`), true);
  assert.equal(hasHbarPreference(`0x${ethereum}${hbar}${ethereum}`), true);
  assert.equal(hasHbarPreference(`0x${hbar}00010000010114`), false);
  assert.equal(hasHbarPreference(`0x${hbar}000100000000`), false);
  assert.equal(hasHbarPreference(`0x${ethereum}`), false);
});
