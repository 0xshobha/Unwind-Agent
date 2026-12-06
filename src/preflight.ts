// pnpm preflight: read-only readiness check. Never prints secret values.
import { ensV2 } from "./ens-v2.ts";
import official from "@bloxchain/contracts/official-deployed-addresses.json" with { type: "json" };
import { getOfficialBasicMint, resolveOfficialNetwork } from "@bloxchain/sdk";
import { PrivateKey } from "@hiero-ledger/sdk";
import { createPublicClient, formatEther, getAddress, http, isAddress, parseEther, type Address } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { hederaTestnet, sepolia } from "viem/chains";
import { isSecretName } from "./env-file.ts";
import { identityRegistry } from "./identity.ts";
import { probeInferenceModel } from "./inference.ts";
import { universalResolver } from "./ens.ts";
import { saucerswapFactory, saucerswapPath, saucerswapPool, saucerswapRouter } from "./saucerswap.ts";

const mirror = "https://testnet.mirrornode.hedera.com/api/v1";
const facilitator = "https://api.testnet.blocky402.com";
const minimumOperatorTinybar = 20n * 100_000_000n;
const minimumSepoliaWei = parseEther("0.05");

type Status = "PASS" | "FAIL" | "SKIP";
const rows: { area: string; check: string; status: Status; detail: string }[] = [];
function record(area: string, check: string, status: Status, detail = "") {
  rows.push({ area, check, status, detail });
}

// Every variable, grouped by the feature that needs it.
const features: [string, string[]][] = [
  ["agents", ["CLADE_DATA_DIR", "HOST", "PORT", "CLADE_PUBLIC_ORIGIN", "CLADE_WEB_ORIGIN", "CLADE_HEDERA_RPC",
    "CLADE_HCS_OPERATOR", "CLADE_HCS_OPERATOR_KEY", "CLADE_QUANT_ACCOUNT", "CLADE_QUANT_PRIVATE_KEY",
    "CLADE_FORGE_ACCOUNT", "CLADE_FORGE_PRIVATE_KEY", "CLADE_ADDITIONAL_QUANTS", "CLADE_TEAM_ACCOUNTS", "CLADE_INDEPENDENT_ACCOUNTS"]],
  ["hcs", ["CLADE_HCS_TOPIC", "CLADE_GENEALOGY_TOPIC", "CLADE_HCS_MAX_FEE_TINYBAR"]],
  ["#11 control", ["CLADE_CONTROL_TOPIC", "CLADE_CONTROL_OPERATOR"]],
  ["#18 forge", ["CLADE_LLM_ENDPOINT", "CLADE_LLM_MODEL", "CLADE_LLM_DAILY_CALL_LIMIT", "CLADE_HBAR_FORECAST"]],
  ["#6 identity", ["CLADE_QUANT_AGENT_ID", "CLADE_FORGE_AGENT_ID"]],
  ["#7 ens", ["CLADE_SEPOLIA_RPC", "CLADE_SEPOLIA_PRIVATE_KEY", "CLADE_ENS_ROOT", "CLADE_ENS_USER_REGISTRY"]],
  ["#8 bloxchain", ["CLADE_BLOX_ACCOUNT", "CLADE_BLOX_REQUESTER", "CLADE_BLOX_APPROVER", "CLADE_BLOX_OPERATION_TYPE", "CLADE_BLOX_REQUESTER_KEY"]],
  ["#9 treasury", ["CLADE_TREASURY_ADDRESS", "CLADE_TREASURY_HEDERA_ACCOUNT", "CLADE_TREASURY_PRIVATE_KEY",
    "CLADE_TREASURY_RESERVE_TINYBAR", "CLADE_TREASURY_MAX_FEE_TINYBAR", "CLADE_TREASURY_MIN_SAUCE_ATOMIC",
    "CLADE_TREASURY_MAX_NOTIONAL_TINYBAR", "CLADE_TREASURY_DRY_RUN"]],
  ["#17 advice", ["CLADE_TREASURY_AUTO_AMOUNT_TINYBAR", "CLADE_TREASURY_ADVISERS", "CLADE_TREASURY_ADVICE_MAX_TINYBAR", "CLADE_TREASURY_AUDIT_TOPIC"]],
  ["#12 pricing", ["CLADE_ENS_PRICE_DELEGATES", "CLADE_ENS_PRICE_MAX_FEE_WEI"]],
  ["#10 evolution", ["CLADE_TREASURY_ACCOUNT", "CLADE_RETIRE_MAX_FEE_TINYBAR", "CLADE_PARENT_PRIVATE_KEY"]],
  ["#4 wallet", ["CLADE_WALLETCONNECT_PROJECT_ID"]],
  ["web", ["NEXT_PUBLIC_API_URL"]],
];

const env = (name: string) => process.env[name]?.trim() || undefined;
// Empty is a valid state for these: no extra quants yet, no confirmed outside buyers yet.
const optional = new Set(["CLADE_ADDITIONAL_QUANTS", "CLADE_INDEPENDENT_ACCOUNTS"]);

function hederaKey(raw: string) {
  try { return PrivateKey.fromStringECDSA(raw); } catch { return PrivateKey.fromStringDer(raw); }
}

async function json(url: string, init?: RequestInit) {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(8000) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

async function account(id: string) {
  return json(`${mirror}/accounts/${id}?transactions=false`) as Promise<{
    account: string; deleted: boolean; key?: { _type: string; key: string }; balance: { balance: number };
  }>;
}

const hbar = (tinybar: bigint | number) => `${(Number(tinybar) / 1e8).toFixed(2)} HBAR`;

// Checks that a configured key really controls the Hedera account, without printing it.
async function keyMatches(area: string, accountName: string, id: string | undefined, keyName: string, raw: string | undefined) {
  const check = `${keyName} controls ${accountName}`;
  if (!id || !raw) return record(area, check, "SKIP", "account or key not set");
  try {
    const [info, key] = await Promise.all([account(id), Promise.resolve(hederaKey(raw))]);
    const matches = info.key?.key?.toLowerCase() === key.publicKey.toStringRaw().toLowerCase();
    record(area, check, matches ? "PASS" : "FAIL", matches ? id : `key does not match ${id}`);
  } catch (error) {
    record(area, check, "FAIL", error instanceof Error && error.message.startsWith("HTTP") ? `Mirror Node ${error.message}` : "key is not a valid ECDSA key");
  }
}

async function code(client: ReturnType<typeof createPublicClient>, area: string, name: string, address: Address) {
  try {
    const bytecode = await client.getCode({ address });
    record(area, `contract ${name}`, bytecode && bytecode !== "0x" ? "PASS" : "FAIL", `${address}${bytecode && bytecode !== "0x" ? "" : " has no code"}`);
  } catch {
    record(area, `contract ${name}`, "FAIL", "RPC call failed");
  }
}

async function run() {
  // 1. Every variable is present. Secrets are only checked for presence.
  for (const [area, names] of features) {
    for (const name of names) {
      const value = env(name);
      if (!value && optional.has(name)) { record(area, name, "SKIP", "optional, empty"); continue; }
      const protectedValue = isSecretName(name) || name === "CLADE_LLM_ENDPOINT";
      record(area, name, value ? "PASS" : "FAIL", value ? (protectedValue ? "set" : value.length > 60 ? `${value.slice(0, 57)}...` : value) : "missing");
    }
  }

  // 2. Endpoints are reachable.
  const hedera = createPublicClient({ chain: hederaTestnet, transport: http(env("CLADE_HEDERA_RPC"), { timeout: 8000 }) });
  try {
    const chain = await hedera.getChainId();
    record("rpc", "Hedera JSON-RPC", chain === 296 ? "PASS" : "FAIL", `chain ${chain}`);
  } catch { record("rpc", "Hedera JSON-RPC", "FAIL", "unreachable"); }
  try {
    await json(`${mirror}/network/nodes?limit=1`);
    record("rpc", "Hedera Mirror Node", "PASS", mirror);
  } catch (error) { record("rpc", "Hedera Mirror Node", "FAIL", error instanceof Error ? error.message : "unreachable"); }
  try {
    const supported = await json(`${facilitator}/supported`) as { kinds?: { network?: string; scheme?: string }[] };
    const hederaKind = supported.kinds?.some((kind) => kind.network === "hedera:testnet" && kind.scheme === "exact");
    record("rpc", "x402 facilitator (Blocky402)", hederaKind ? "PASS" : "FAIL", hederaKind ? "supports hedera:testnet exact" : "no hedera:testnet exact kind");
  } catch (error) { record("rpc", "x402 facilitator (Blocky402)", "FAIL", error instanceof Error ? error.message : "unreachable"); }

  const sepoliaRpc = env("CLADE_SEPOLIA_RPC");
  const sepoliaClient = sepoliaRpc ? createPublicClient({ chain: sepolia, transport: http(sepoliaRpc, { timeout: 8000 }) }) : undefined;
  if (sepoliaClient) {
    try {
      const chain = await sepoliaClient.getChainId();
      record("rpc", "Sepolia RPC", chain === sepolia.id ? "PASS" : "FAIL", `chain ${chain}`);
    } catch { record("rpc", "Sepolia RPC", "FAIL", "unreachable"); }
  } else record("rpc", "Sepolia RPC", "SKIP", "CLADE_SEPOLIA_RPC not set");

  async function checkModel(label: string, endpoint: string | undefined, model: string | undefined,
    key: string | undefined, optional = false,
  ) {
    if (optional && !endpoint && !model && !key) return record("rpc", label, "SKIP", "not configured");
    if (!endpoint || !model) return record("rpc", label, "FAIL", "endpoint and model are required");
    try {
      const host = await probeInferenceModel(new URL(endpoint), key, model);
      record("rpc", label, "PASS", `${host} lists the configured model`);
    } catch {
      record("rpc", label, "FAIL", "provider configuration or model catalog check failed");
    }
  }

  await Promise.all([
    checkModel("Forge primary model", env("CLADE_LLM_ENDPOINT"), env("CLADE_LLM_MODEL"), env("CLADE_LLM_API_KEY")),
    checkModel("Forge fallback model", env("CLADE_LLM_FALLBACK_ENDPOINT"), env("CLADE_LLM_FALLBACK_MODEL"),
      env("CLADE_LLM_FALLBACK_API_KEY"), true),
  ]);

  // 3. Balances, and keys that really control their accounts.
  const operator = env("CLADE_HCS_OPERATOR");
  if (operator) {
    try {
      const info = await account(operator);
      const balance = BigInt(info.balance.balance);
      record("funds", "operator > 20 HBAR", balance > minimumOperatorTinybar && !info.deleted ? "PASS" : "FAIL", `${operator}: ${hbar(balance)}`);
    } catch (error) { record("funds", "operator > 20 HBAR", "FAIL", error instanceof Error ? error.message : "lookup failed"); }
  }
  for (const name of ["CLADE_QUANT_ACCOUNT", "CLADE_FORGE_ACCOUNT", "CLADE_TREASURY_HEDERA_ACCOUNT"]) {
    const id = env(name);
    if (!id) continue;
    try {
      const info = await account(id);
      record("funds", `${name} exists`, info.deleted ? "FAIL" : "PASS", `${id}: ${info.deleted ? "deleted" : hbar(info.balance.balance)}`);
    } catch (error) { record("funds", `${name} exists`, "FAIL", error instanceof Error ? error.message : "lookup failed"); }
  }
  await keyMatches("keys", "operator", operator, "CLADE_HCS_OPERATOR_KEY", env("CLADE_HCS_OPERATOR_KEY"));
  await keyMatches("keys", "Quant", env("CLADE_QUANT_ACCOUNT"), "CLADE_QUANT_PRIVATE_KEY", env("CLADE_QUANT_PRIVATE_KEY"));
  await keyMatches("keys", "Forge", env("CLADE_FORGE_ACCOUNT"), "CLADE_FORGE_PRIVATE_KEY", env("CLADE_FORGE_PRIVATE_KEY"));
  await keyMatches("keys", "treasury", env("CLADE_TREASURY_HEDERA_ACCOUNT"), "CLADE_TREASURY_PRIVATE_KEY", env("CLADE_TREASURY_PRIVATE_KEY"));
  const extra = env("CLADE_ADDITIONAL_QUANTS");
  if (extra) {
    let quants: { label?: string; account?: string; privateKey?: string }[] = [];
    try { quants = JSON.parse(extra); } catch { record("keys", "CLADE_ADDITIONAL_QUANTS", "FAIL", "not valid JSON (wrap it in single quotes)"); }
    for (const quant of Array.isArray(quants) ? quants : []) {
      await keyMatches("keys", quant.label ?? "additional quant", quant.account, "CLADE_ADDITIONAL_QUANTS key", quant.privateKey);
    }
  }
  const identityKey = env("CLADE_IDENTITY_PRIVATE_KEY");
  if (identityKey) {
    try {
      const wallet = privateKeyToAccount(identityKey.startsWith("0x") ? identityKey as `0x${string}` : `0x${identityKey}`).address;
      const info = await account(wallet);
      record("keys", "identity wallet has a Hedera account", info.deleted ? "FAIL" : "PASS", `${info.account} (${wallet}): ${hbar(info.balance.balance)}`);
    } catch { record("keys", "identity wallet has a Hedera account", "FAIL", "invalid key or no Hedera account for its EVM address"); }
  }
  const sepoliaKey = env("CLADE_SEPOLIA_PRIVATE_KEY");
  if (sepoliaKey && sepoliaClient) {
    try {
      const wallet = privateKeyToAccount(sepoliaKey.startsWith("0x") ? sepoliaKey as `0x${string}` : `0x${sepoliaKey}`).address;
      const balance = await sepoliaClient.getBalance({ address: wallet });
      record("funds", "Sepolia wallet > 0.05 ETH", balance > minimumSepoliaWei ? "PASS" : "FAIL", `${wallet}: ${formatEther(balance)} ETH`);
    } catch { record("funds", "Sepolia wallet > 0.05 ETH", "FAIL", "invalid key or RPC failure"); }
  } else record("funds", "Sepolia wallet > 0.05 ETH", "SKIP", "Sepolia RPC or key not set");

  // 4. Contracts exist at the pinned and configured addresses.
  await code(hedera, "contracts", "ERC-8004 Identity Registry (296)", identityRegistry);
  await code(hedera, "contracts", "SaucerSwap V1 router", saucerswapRouter);
  await code(hedera, "contracts", "SaucerSwap V1 factory", saucerswapFactory);
  await code(hedera, "contracts", "SaucerSwap HBAR/SAUCE pool", saucerswapPool);
  await code(hedera, "contracts", "WHBAR", saucerswapPath[0]);
  await code(hedera, "contracts", "SAUCE token", saucerswapPath[1]);
  const treasuryAddress = env("CLADE_TREASURY_ADDRESS");
  if (treasuryAddress && !isAddress(treasuryAddress)) record("contracts", "CLADE_TREASURY_ADDRESS", "FAIL", "not an EVM address");
  if (sepoliaClient) {
    await code(sepoliaClient, "contracts", "ENS Universal Resolver (Sepolia)", universalResolver);
    for (const [name, address] of Object.entries(ensV2)) await code(sepoliaClient, "contracts", `ENSv2 ${name}`, address);
    try {
      const network = resolveOfficialNetwork(official as Parameters<typeof resolveOfficialNetwork>[0], sepolia.id);
      await code(sepoliaClient, "contracts", "Bloxchain BasicFactory (official)", getAddress(getOfficialBasicMint(network).factory));
    } catch { record("contracts", "Bloxchain BasicFactory (official)", "FAIL", "not in the official address catalog"); }
    for (const name of ["CLADE_ENS_USER_REGISTRY", "CLADE_ENS_QUANT_RESOLVER", "CLADE_ENS_FORGE_RESOLVER", "CLADE_BLOX_ACCOUNT"]) {
      const value = env(name);
      if (!value) record("contracts", name, "SKIP", "not set");
      else if (!isAddress(value)) record("contracts", name, "FAIL", "not an EVM address");
      else await code(sepoliaClient, "contracts", name, getAddress(value));
    }
  } else record("contracts", "Sepolia contracts", "SKIP", "CLADE_SEPOLIA_RPC not set");

  // Print the table.
  const width = (pick: (row: typeof rows[number]) => string) => Math.max(...rows.map((row) => pick(row).length));
  const areaWidth = width((row) => row.area);
  const checkWidth = width((row) => row.check);
  for (const row of rows) {
    console.log(`${row.status.padEnd(4)}  ${row.area.padEnd(areaWidth)}  ${row.check.padEnd(checkWidth)}  ${row.detail}`);
  }
  const failed = rows.filter((row) => row.status === "FAIL").length;
  const passed = rows.filter((row) => row.status === "PASS").length;
  console.log(`\n${passed} passed, ${failed} failed, ${rows.length - passed - failed} skipped`);
  if (failed) process.exitCode = 1;
}

await run();
