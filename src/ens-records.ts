import { readFile } from "node:fs/promises";
import { getAddress } from "viem";
import { prepareAgentRecords } from "./ens.ts";

try {
  const path = process.argv[2];
  const namespace = process.env.CLADE_ENS_ROOT;
  if (!path || !namespace) throw new Error("Set CLADE_ENS_ROOT and run pnpm ens:records <agent config JSON>");
  const value = JSON.parse(await readFile(path, "utf8"));
  const { name, endpoint, price, wallet, id, context, status } = value;
  if (![name, endpoint, price, wallet, id, context].every((item) => typeof item === "string" && item.length) ||
      (status !== "active" && status !== "paused")) throw new Error("Invalid ENS record config");
  console.log(JSON.stringify(await prepareAgentRecords({
    name, namespace, endpoint, price, wallet: getAddress(wallet), id, context, status,
  }), null, 2));
} catch (error) {
  console.error(error instanceof Error ? error.message : "Unable to prepare resolver transactions");
  process.exitCode = 1;
}
