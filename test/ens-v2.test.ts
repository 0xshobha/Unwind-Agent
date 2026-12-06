import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeAbiParameters, getAddress, slice, toFunctionSelector } from "viem";
import {
  ethLabel, namespaceRootRoles, proxySalt, registryRole, resolverAdminRoles, resolverInit, resolverRole,
  subnameRoles, userRegistryInit,
} from "../src/ens-v2.ts";

const owner = getAddress("0x71aee14669eaf0a2f55b783eed64ad12b66177ee");

test("initializers match the source-verified ENSv2 UserRegistry and PermissionedResolver", () => {
  const registry = userRegistryInit(owner);
  assert.equal(slice(registry, 0, 4), toFunctionSelector("initialize((address,uint256)[])"));
  const [grants] = decodeAbiParameters([{ type: "tuple[]", components: [{ type: "address" }, { type: "uint256" }] }], slice(registry, 4));
  assert.deepEqual(grants, [[owner, namespaceRootRoles]]);

  const call = "0x12345678" as const;
  const resolver = resolverInit(owner, [call]);
  assert.equal(slice(resolver, 0, 4), toFunctionSelector("initialize((address,uint256)[],bytes[])"));
  const [resolverGrants, calls] = decodeAbiParameters(
    [{ type: "tuple[]", components: [{ type: "address" }, { type: "uint256" }] }, { type: "bytes[]" }], slice(resolver, 4),
  );
  assert.deepEqual(resolverGrants, [[owner, resolverAdminRoles]]);
  assert.deepEqual(calls, [call]);
});

test("role bitmaps grant exactly the intended ENSv2 roles and their admins", () => {
  const admin = (role: bigint) => role << 128n;
  assert.equal(namespaceRootRoles & registryRole.registrar, registryRole.registrar);
  assert.equal(namespaceRootRoles & admin(registryRole.registrar), admin(registryRole.registrar));
  assert.equal(namespaceRootRoles & registryRole.canTransfer, 0n);
  assert.equal(subnameRoles & registryRole.registrar, 0n);
  assert.equal(subnameRoles & registryRole.canTransfer, registryRole.canTransfer);
  for (const role of Object.values(resolverRole)) assert.equal(resolverAdminRoles & (role | admin(role)), role | admin(role));
  // Upgrade roles (1 << 124) are never granted.
  for (const bitmap of [namespaceRootRoles, subnameRoles, resolverAdminRoles]) assert.equal(bitmap & ((1n << 124n) | admin(1n << 124n)), 0n);
});

test("setup inputs are deterministic and only accept direct .eth names", () => {
  assert.equal(proxySalt("resolver:quant.clade.eth"), proxySalt("resolver:quant.clade.eth"));
  assert.notEqual(proxySalt("resolver:quant.clade.eth"), proxySalt("resolver:forge.clade.eth"));
  assert.equal(ethLabel("clade.eth"), "clade");
  for (const bad of ["clade", "a.clade.eth", "ab.eth", "Clade.eth"]) assert.throws(() => ethLabel(bad));
});
