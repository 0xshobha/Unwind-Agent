export type ControlCommand = { action: "PAUSE" | "RESUME"; sequence: number };
export type ControlStatus = { paused: boolean; ready: boolean; sequence: number | null };
const mirror = "https://testnet.mirrornode.hedera.com";
const timestampPattern = /^\d{1,12}\.\d{9}$/;

export function parseControlMessage(value: unknown, topic: string, operator: string): ControlCommand | undefined {
  if (!value || typeof value !== "object") return;
  const row = value as Record<string, unknown>;
  if (row.topic_id !== topic || row.payer_account_id !== operator || typeof row.message !== "string" ||
      row.message.length > 8 || typeof row.sequence_number !== "number" ||
      !Number.isSafeInteger(row.sequence_number) || row.sequence_number < 1) return;
  const action = Buffer.from(row.message, "base64").toString("utf8");
  if ((action === "PAUSE" || action === "RESUME") &&
      Buffer.from(action).toString("base64") === row.message) return { action, sequence: row.sequence_number };
}

export function createControlTopic(topic: string, operator: string, get = fetch) {
  const path = `/api/v1/topics/${topic}/messages`;
  let latest: ControlCommand | undefined;
  let lastTimestamp: string | undefined;
  let lastPoll = -Infinity;

  return {
    status(now = Date.now()): ControlStatus {
      const ready = now - lastPoll < 15_000;
      return { ready, paused: !ready || latest?.action === "PAUSE", sequence: latest?.sequence ?? null };
    },
    async poll() {
      let url = new URL(path, mirror);
      url.searchParams.set("limit", "100");
      url.searchParams.set("order", "desc");
      if (lastTimestamp) url.searchParams.set("timestamp", `gt:${lastTimestamp}`);
      let newest: string | undefined;
      for (let page = 0; page < 10; page++) {
        const response = await get(url, { redirect: "error", signal: AbortSignal.timeout(4000) });
        if (!response.ok) throw new Error("Control topic is unavailable");
        const { messages, links } = await response.json();
        if (!Array.isArray(messages)) throw new Error("Invalid control topic response");
        for (const row of messages) {
          const timestamp = row?.consensus_timestamp;
          if (typeof timestamp !== "string" || !timestampPattern.test(timestamp)) throw new Error("Invalid control topic timestamp");
          newest ??= timestamp;
          const command = parseControlMessage(row, topic, operator);
          if (command && (!latest || command.sequence > latest.sequence)) {
            latest = command;
            lastTimestamp = newest;
            lastPoll = Date.now();
            return;
          }
        }
        if (!links?.next) {
          lastTimestamp = newest ?? lastTimestamp;
          lastPoll = Date.now();
          return;
        }
        url = new URL(links.next, mirror);
        if (url.origin !== mirror || url.pathname !== path) throw new Error("Invalid control topic page");
      }
      throw new Error("Control topic scan exceeded its page limit");
    },
  };
}
