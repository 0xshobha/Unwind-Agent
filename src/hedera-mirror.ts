export const testnetMirror = "https://testnet.mirrornode.hedera.com/api/v1";
export const consensusTimestampPattern = /^\d{1,12}\.\d{9}$/;
export const mirrorIndexingGraceSeconds = 120;

export async function mirrorReachedWatermark(seconds: number, get = fetch) {
  const response = await get(`${testnetMirror}/transactions?limit=1&order=desc`, { signal: AbortSignal.timeout(5000), redirect: "error" });
  if (!response.ok) throw new Error("Could not verify the Mirror Node indexing watermark");
  const body = await response.json();
  const timestamp = body?.transactions?.[0]?.consensus_timestamp;
  if (typeof timestamp !== "string" || !consensusTimestampPattern.test(timestamp)) return false;
  return Number(timestamp.split(".")[0]) >= seconds;
}
