import type { TokenReport } from "./contracts.ts";

const mirror = "https://testnet.mirrornode.hedera.com/api/v1";
const entityId = /^(0|[1-9]\d{0,18})\.(0|[1-9]\d{0,18})\.(0|[1-9]\d{0,18})$/;

const keyControls = {
  admin_key: "Update token settings or delete the token",
  pause_key: "Pause token activity",
  freeze_key: "Freeze individual accounts",
  kyc_key: "Grant or revoke account KYC",
  wipe_key: "Wipe tokens from individual accounts",
  supply_key: "Mint or burn token supply",
  fee_schedule_key: "Update the custom fee schedule",
} as const;

export function isEntityId(value: string): boolean {
  return entityId.test(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export class TokenReportError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export async function getTokenReport(tokenId: string, get = fetch): Promise<TokenReport> {
  if (!isEntityId(tokenId)) throw new TokenReportError(400, "Enter a Hedera token ID such as 0.0.1234");

  const source = `${mirror}/tokens/${tokenId}`;
  const fetchToken = (timeout: number) => get(source, { signal: AbortSignal.timeout(timeout) }).catch(() => undefined);
  let response = await fetchToken(3500);
  if (!response || response.status === 429 || response.status >= 500) {
    await response?.body?.cancel().catch(() => undefined);
    response = await fetchToken(5000);
  }
  if (response?.status === 404) throw new TokenReportError(404, "Token was not found on Hedera testnet");
  if (!response?.ok) throw new TokenReportError(502, "Hedera Mirror Node is unavailable");

  const token: unknown = await response.json().catch(() => null);
  if (
    !isRecord(token) || token.token_id !== tokenId ||
    typeof token.name !== "string" || typeof token.symbol !== "string" ||
    typeof token.type !== "string" || typeof token.deleted !== "boolean" ||
    typeof token.freeze_default !== "boolean" ||
    (token.pause_status !== "PAUSED" && token.pause_status !== "UNPAUSED" && token.pause_status !== "NOT_APPLICABLE") ||
    !Object.keys(keyControls).every((key) => token[key] === null || isRecord(token[key]))
  ) {
    throw new TokenReportError(502, "Hedera Mirror Node returned incomplete token metadata");
  }

  const controls = Object.entries(keyControls)
    .filter(([key]) => token[key] !== null)
    .map(([key, capability]) => ({ key, capability }));
  const restrictions = [];
  if (token.deleted) restrictions.push("Token is deleted");
  if (token.pause_status === "PAUSED") restrictions.push("Token is paused");
  if (token.freeze_default) restrictions.push("Newly associated accounts are frozen by default");

  return {
    tokenId,
    name: token.name,
    symbol: token.symbol,
    type: token.type,
    status: token.deleted ? "deleted" : token.pause_status === "PAUSED" ? "paused" : "active",
    restrictions,
    controls,
    source,
    observedAt: new Date().toISOString(),
  };
}
