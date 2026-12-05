import assert from "node:assert/strict";
import { test } from "node:test";
import { getAgentName, validPrice } from "../src/ens.ts";
import { agentId, hederaRegistryReference, paymentEndpoint, verificationKey } from "../src/identity.ts";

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
