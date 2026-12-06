import { isEntityId } from "./token-report.ts";

export function hostedPublicOrigin(environment: NodeJS.ProcessEnv): string {
  const configured = environment.CLADE_PUBLIC_ORIGIN || environment.RENDER_EXTERNAL_URL;
  let url: URL;
  try {
    url = new URL(configured ?? "");
  } catch {
    throw new Error("Set CLADE_PUBLIC_ORIGIN or RENDER_EXTERNAL_URL to the public HTTPS origin");
  }
  if (url.protocol !== "https:" || url.href !== `${url.origin}/` ||
      url.hostname === "localhost" || url.hostname.endsWith(".localhost") ||
      url.hostname.startsWith("127.") || ["[::1]", "0.0.0.0"].includes(url.hostname)) {
    throw new Error("Hosted Clade requires a bare, non-loopback HTTPS origin");
  }
  return url.origin;
}

export type HostedQuant = { label: string; account: string; privateKey: string; priceTinybar: string };

export function isAdditionalQuantLabel(label: string) {
  return /^quant-[a-z0-9][a-z0-9-]{0,23}$/.test(label);
}

export function additionalQuants(
  raw: string | undefined, reservedAccounts: Set<string>, birthPrice?: (label: string, account: string) => string | undefined,
): HostedQuant[] {
  if (!raw) return [];
  let input: unknown;
  try { input = JSON.parse(raw); } catch { throw new Error("Invalid additional Quant JSON"); }
  if (!Array.isArray(input) || input.length > 6) throw new Error("Configure up to six additional Quants");
  const accounts = new Set(reservedAccounts);
  const labels = new Set<string>();
  return input.map((row: unknown) => {
    if (!row || typeof row !== "object") throw new Error("Invalid additional Quant");
    const { account, label, privateKey, priceTinybar: configuredPrice } = row as Record<string, unknown>;
    if (typeof account !== "string" || !isEntityId(account) || account === "0.0.0" || accounts.has(account) ||
        typeof label !== "string" || !isAdditionalQuantLabel(label) || labels.has(label) ||
        typeof privateKey !== "string" || !privateKey) {
      throw new Error("Invalid or duplicate Quant route, account, or signing key");
    }
    const recordedPrice = birthPrice?.(label, account);
    const priceTinybar = configuredPrice === undefined ? recordedPrice ?? "5000000" : configuredPrice;
    if (typeof priceTinybar !== "string" || !/^[1-9]\d{0,8}$/.test(priceTinybar) ||
        BigInt(priceTinybar) < 4_500_000n || BigInt(priceTinybar) > 20_000_000n ||
        (recordedPrice !== undefined && priceTinybar !== recordedPrice)) {
      throw new Error("Invalid initial Quant price or price differs from the recorded birth");
    }
    accounts.add(account);
    labels.add(label);
    return { label, account, privateKey, priceTinybar };
  });
}
