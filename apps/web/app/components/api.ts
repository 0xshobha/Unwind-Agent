// Empty when the dashboard is served by the agents themselves (same origin).
// On a separately hosted dashboard, NEXT_PUBLIC_API_URL is the agents' public HTTPS origin.
const apiBase = (process.env.NEXT_PUBLIC_API_URL ?? "").replace(/\/+$/, "");

export function apiUrl(path: string) {
  return `${apiBase}${path}`;
}

// Wallet checkout relies on a same-origin receipt cookie, so it is only offered on the agents' origin.
export const crossOriginApi = apiBase !== "";

// A free ngrok tunnel answers browser requests with a warning page unless this header is present.
// It is harmless for any other host, and only sent when the API lives on a separate origin.
export const apiHeaders: Record<string, string> = crossOriginApi ? { "ngrok-skip-browser-warning": "1" } : {};

export async function request<T>(url: string): Promise<T> {
  const response = await fetch(apiUrl(url), { cache: "no-store", headers: apiHeaders, signal: AbortSignal.timeout(8000) });
  if (!response.ok) throw new Error(`Request failed (HTTP ${response.status})`);
  return response.json();
}

export function hbar(tinybar: string) {
  const value = BigInt(tinybar);
  const whole = value / 100_000_000n;
  const fraction = String(value % 100_000_000n).padStart(8, "0").replace(/0+$/, "");
  return `${whole}${fraction ? `.${fraction}` : ""} HBAR`;
}
