import { consensusTimestampPattern, testnetMirror } from "./hedera-mirror.ts";
import { isEntityId } from "./token-report.ts";

const pageLimit = 25;

function nanos(timestamp: string) {
  return BigInt(timestamp.replace(".", ""));
}

async function mirrorJson(url: URL, get: typeof fetch) {
  const response = await get(url, { signal: AbortSignal.timeout(5000), redirect: "error" });
  if (!response.ok) throw new Error(`Mirror Node returned HTTP ${response.status} while verifying the epoch balance`);
  return response.json();
}

export async function closedEpochBalance(account: string, close: number, get = fetch) {
  if (!isEntityId(account) || !Number.isSafeInteger(close) || close < 1) throw new Error("Invalid epoch balance request");
  const url = new URL(`${testnetMirror}/accounts/${account}`);
  const boundary = `${close}.000000000`;
  const current = await mirrorJson(url, get);
  if (current.account !== account || current.deleted !== false || typeof current.created_timestamp !== "string" ||
      !consensusTimestampPattern.test(current.created_timestamp)) {
    throw new Error(`Mirror Node could not verify the active epoch account ${account}`);
  }
  if (nanos(current.created_timestamp) >= nanos(boundary)) return;

  const history = new URL(url);
  history.searchParams.set("timestamp", `lt:${boundary}`);
  const snapshot = await mirrorJson(history, get);
  const snapshotTimestamp = snapshot.balance?.timestamp;
  const value = snapshot.balance?.balance;
  if (snapshot.account !== account || snapshot.created_timestamp !== current.created_timestamp ||
      typeof snapshotTimestamp !== "string" || !consensusTimestampPattern.test(snapshotTimestamp) ||
      nanos(snapshotTimestamp) >= nanos(boundary) || nanos(snapshotTimestamp) < nanos(current.created_timestamp) ||
      !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Invalid historical Mirror Node balance for ${account}`);
  }

  const transactions = new URL(`${testnetMirror}/transactions`);
  transactions.searchParams.set("account.id", account);
  transactions.searchParams.append("timestamp", `gt:${snapshotTimestamp}`);
  transactions.searchParams.append("timestamp", `lt:${boundary}`);
  transactions.searchParams.set("order", "asc");
  transactions.searchParams.set("limit", "100");
  let page = transactions;
  let last = nanos(snapshotTimestamp);
  let balance = BigInt(value);
  for (let i = 0; i < pageLimit; i++) {
    const body = await mirrorJson(page, get);
    if (!Array.isArray(body.transactions) || !body.links || !(body.links.next === null || typeof body.links.next === "string")) {
      throw new Error("Mirror Node returned an incomplete epoch transfer page");
    }
    for (const row of body.transactions) {
      const stamp = row?.consensus_timestamp;
      if (typeof stamp !== "string" || !consensusTimestampPattern.test(stamp) ||
          nanos(stamp) <= last || nanos(stamp) >= nanos(boundary) || !Array.isArray(row.transfers)) {
        throw new Error("Mirror Node returned an unordered or invalid epoch transfer record");
      }
      last = nanos(stamp);
      for (const transfer of row.transfers) {
        if (transfer?.account !== account) continue;
        if (!Number.isSafeInteger(transfer.amount)) throw new Error("Invalid native HBAR balance adjustment");
        balance += BigInt(transfer.amount);
      }
    }
    if (body.links.next === null) {
      if (balance < 0n) throw new Error("Epoch balance adjustments produced a negative account balance");
      return { balance, balanceSnapshotTimestamp: snapshotTimestamp };
    }
    page = new URL(body.links.next, transactions.origin);
    if (page.origin !== transactions.origin || page.pathname !== transactions.pathname ||
        page.searchParams.get("account.id") !== account || page.searchParams.get("order") !== "asc" ||
        !page.searchParams.getAll("timestamp").includes(`lt:${boundary}`)) {
      throw new Error("Mirror Node returned an invalid epoch transfer cursor");
    }
  }
  throw new Error("The epoch transfer scan exceeded its page limit");
}
