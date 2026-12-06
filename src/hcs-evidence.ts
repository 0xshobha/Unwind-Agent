import { consensusTimestampPattern, mirrorIndexingGraceSeconds, testnetMirror } from "./hedera-mirror.ts";

async function read(path: string, get: typeof fetch) {
  return get(`${testnetMirror}/${path}`, { signal: AbortSignal.timeout(5000), redirect: "error" });
}

export async function observedMessageSequence(topic: string, transaction: string, payload: Uint8Array, get = fetch) {
  const response = await read(`transactions/${transaction}`, get);
  if (response.status === 404) return { state: "missing" } as const;
  if (!response.ok) throw new Error("Could not check the queued HCS transaction");
  const body = await response.json();
  const rows: unknown = body?.transactions;
  if (!Array.isArray(rows)) throw new Error("Invalid HCS transaction lookup");
  const matched = rows.filter((item) => item?.transaction_id === transaction && item.nonce === 0);
  const row = matched.find((item) => item.result === "SUCCESS");
  if (!row) return matched.length ? { state: "failed", result: matched[0].result } as const : { state: "missing" } as const;
  if (row.name !== "CONSENSUSSUBMITMESSAGE" || row.entity_id !== topic ||
      typeof row.consensus_timestamp !== "string" || !consensusTimestampPattern.test(row.consensus_timestamp)) {
    throw new Error("Queued transaction does not match the expected HCS topic");
  }

  const message = await read(`topics/messages/${row.consensus_timestamp}`, get);
  if (!message.ok) throw new Error("HCS transaction confirmed; message indexing is still pending");
  const item = await message.json();
  if (item.topic_id !== topic || !Number.isSafeInteger(item.sequence_number) || item.sequence_number < 1 ||
      typeof item.message !== "string" || item.message !== Buffer.from(payload).toString("base64")) {
    throw new Error("Mirror Node returned an invalid HCS message reference");
  }
  return { state: "published", sequence: String(item.sequence_number) } as const;
}

export function expiredPublicationWatermark(validStartSeconds: number, validDurationSeconds: number, now = Date.now()) {
  if (!Number.isSafeInteger(validStartSeconds) || validStartSeconds <= 0 ||
      !Number.isInteger(validDurationSeconds) || validDurationSeconds < 1 || validDurationSeconds > 180) {
    throw new Error("Invalid HCS transaction lifetime");
  }
  const watermark = validStartSeconds + validDurationSeconds + mirrorIndexingGraceSeconds + 1;
  return Math.floor(now / 1000) >= watermark ? watermark : undefined;
}
