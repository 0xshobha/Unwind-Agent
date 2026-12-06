import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeFunctionData, parseAbi } from "viem";
import { nextEnsRetirementCall } from "../src/ens-retire.ts";

const abi = parseAbi([
  "function multicall(bytes[] calls) returns (bytes[])",
  "function setText(bytes name, string key, string value)",
  "function revokeRoles(uint256 resource, uint256 roleBitmap, address account) returns (bool)",
  "function revokeRootRoles(uint256 roleBitmap, address account) returns (bool)",
  "function unregister(uint256 anyId)",
]);

const input = {
  name: "quant-d.clade.eth",
  registry: "0x1111111111111111111111111111111111111111",
  resolver: "0x2222222222222222222222222222222222222222",
  agent: "0x3333333333333333333333333333333333333333",
  token: 113n,
  retirement: {
    epoch: 1, label: "quant-d", account: "0.0.14", treasury: "0.0.15",
    transaction: "0.0.14-1796461996-320372104", consensusTimestamp: "1796461997.320372104",
    sweptTinybar: "1000000",
  },
  status: "paused", tombstone: null,
  registryRoles: 16n, registryRootRoles: 0n, resolverRootRoles: 32n,
  scopedRoles: [{ resource: 42n, roles: 1n }, { resource: 44n, roles: 0n }],
} as const;

test("ENS retirement first binds the tombstone to the verified Hedera transaction", () => {
  const call = nextEnsRetirementCall({ ...input, scopedRoles: [...input.scopedRoles] });
  assert.equal(call.step, "tombstone");
  assert.equal(call.to, input.resolver);
  const batch = decodeFunctionData({ abi, data: call.data });
  assert.equal(batch.functionName, "multicall");
  const records = batch.args[0].map((data) => decodeFunctionData({ abi, data }));
  assert.deepEqual(records.map(({ args }) => args.slice(1)), [
    ["eth.clade.status", "retired"],
    ["eth.clade.retirement", input.retirement.transaction],
  ]);
  assert.throws(() => nextEnsRetirementCall({ ...input, scopedRoles: [], tombstone: "other-tx" }), /different retirement/);
});

test("ENS retirement clears agent roles before unregistering the exact registry token", () => {
  const ready = { ...input, status: "retired", tombstone: input.retirement.transaction };
  const resolver = nextEnsRetirementCall({ ...ready, scopedRoles: [...ready.scopedRoles] });
  assert.equal(resolver.step, "revoke-resolver-roles");
  const batch = decodeFunctionData({ abi, data: resolver.data });
  assert.equal(batch.functionName, "multicall");
  assert.deepEqual(batch.args[0].map((data) => decodeFunctionData({ abi, data })), [
    { functionName: "revokeRoles", args: [42n, 1n, input.agent] },
    { functionName: "revokeRootRoles", args: [32n, input.agent] },
  ]);
  const cleared = { ...ready, resolverRootRoles: 0n, scopedRoles: [] };
  const registry = nextEnsRetirementCall(cleared);
  assert.equal(registry.to, input.registry);
  assert.deepEqual(decodeFunctionData({ abi, data: registry.data }), {
    functionName: "revokeRoles", args: [input.token, input.registryRoles, input.agent],
  });
  assert.throws(() => nextEnsRetirementCall({ ...cleared, registryRootRoles: 1n }), /shared registry root roles/);
  const removal = nextEnsRetirementCall({ ...cleared, registryRoles: 0n });
  assert.deepEqual(decodeFunctionData({ abi, data: removal.data }), { functionName: "unregister", args: [input.token] });
});
