export async function request<T>(url: string): Promise<T> {
  const response = await fetch(url, { cache: "no-store", signal: AbortSignal.timeout(8000) });
  if (!response.ok) throw new Error(`Request failed (HTTP ${response.status})`);
  return response.json();
}

export function hbar(tinybar: string) {
  const value = BigInt(tinybar);
  const whole = value / 100_000_000n;
  const fraction = String(value % 100_000_000n).padStart(8, "0").replace(/0+$/, "");
  return `${whole}${fraction ? `.${fraction}` : ""} HBAR`;
}
