import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeAbiParameters, parseAbiParameters, toFunctionSelector, zeroAddress } from "viem";
import { assertRegistryWhitelist, registrationCall } from "../src/governance.ts";

const owner = "0x1111111111111111111111111111111111111111";
const resolver = "0x2222222222222222222222222222222222222222";

test("governance creates a bounded direct subname registration", () => {
  const call = registrationCall("quant-1", owner, resolver, 1000n);
  assert.equal(call.selector, toFunctionSelector("register(string,address,address,address,uint256,uint64)"));
  assert.deepEqual(decodeAbiParameters(
    parseAbiParameters("string, address, address, address, uint256, uint64"), call.parameters,
  ), ["quant-1", owner, zeroAddress, resolver, 0n, 2_593_000n]);
  assert.throws(() => registrationCall("clade.eth", owner, resolver, 1000n));
});

test("governance requires the one configured namespace target", () => {
  assert.doesNotThrow(() => assertRegistryWhitelist([resolver], resolver));
  assert.throws(() => assertRegistryWhitelist([owner], resolver));
  assert.throws(() => assertRegistryWhitelist([resolver, owner], resolver));
});
