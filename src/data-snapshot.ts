import { createHash } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { chmod, copyFile, lstat, mkdir, readFile, readdir, realpath, rmdir, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isAdditionalQuantLabel } from "./fleet-config.ts";

const required = ["quant.sqlite", "forge.sqlite", "selector.sqlite"];
const manifestFile = "manifest.json";
type SavedFile = { name: string; sha256: string };
type Manifest = { version: 1; createdAt: string; files: SavedFile[] };

function isDataFile(name: string) {
  return required.includes(name) || name === "treasury.sqlite" ||
    (name.endsWith(".sqlite") && isAdditionalQuantLabel(name.slice(0, -7)));
}

function checkDatabase(path: string, portable = false) {
  const db = new DatabaseSync(path, { readOnly: !portable });
  try {
    if (portable && db.prepare("PRAGMA journal_mode = DELETE").get()?.journal_mode !== "delete") {
      throw new Error(`Could not make ${basename(path)} self-contained`);
    }
    const result = db.prepare("PRAGMA quick_check").all();
    if (result.length !== 1 || result[0]?.quick_check !== "ok" || db.prepare("PRAGMA foreign_key_check").get()) {
      throw new Error(`SQLite integrity check failed for ${basename(path)}`);
    }
  } finally { db.close(); }
}

async function checksum(path: string) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

export async function createDataSnapshot(source: string, destination: string): Promise<Manifest> {
  const entries = await readdir(source, { withFileTypes: true });
  const names = entries.filter((entry) => entry.isFile() && isDataFile(entry.name)).map((entry) => entry.name).sort();
  if (!required.every((name) => names.includes(name))) throw new Error("The source is missing one or more required hosted SQLite databases");
  await mkdir(destination, { mode: 0o700 });
  const files: SavedFile[] = [];
  for (const name of names) {
    const path = join(destination, name);
    const sourceDb = new DatabaseSync(join(source, name), { readOnly: true });
    try { await backup(sourceDb, path, { rate: 100 }); } finally { sourceDb.close(); }
    await chmod(path, 0o600);
    checkDatabase(path, true);
    files.push({ name, sha256: await checksum(path) });
  }
  const manifest: Manifest = { version: 1, createdAt: new Date().toISOString(), files };
  await writeFile(join(destination, manifestFile), JSON.stringify(manifest, null, 2) + "\n", { mode: 0o600, flag: "wx" });
  return manifest;
}

export async function verifyDataSnapshot(directory: string): Promise<Manifest> {
  const manifestPath = join(directory, manifestFile);
  if (!(await lstat(manifestPath)).isFile()) throw new Error("Invalid snapshot manifest");
  let manifest: Partial<Manifest>;
  try { manifest = JSON.parse(await readFile(manifestPath, "utf8")) as Partial<Manifest>; } catch {
    throw new Error("Invalid snapshot manifest");
  }
  if (manifest?.version !== 1 || typeof manifest.createdAt !== "string" || !Number.isFinite(Date.parse(manifest.createdAt)) ||
      !Array.isArray(manifest.files) || !manifest.files.every((entry) => typeof entry?.name === "string" && isDataFile(entry.name) &&
        typeof entry.sha256 === "string" && /^[a-f0-9]{64}$/.test(entry.sha256))) throw new Error("Invalid snapshot manifest");
  const files = new Set(manifest.files.map(({ name }) => name));
  if (files.size !== manifest.files.length || !required.every((name) => files.has(name))) throw new Error("Incomplete snapshot manifest");
  const expected = new Set([...files, manifestFile]);
  const actual = await readdir(directory);
  if (actual.length !== expected.size || actual.some((name) => !expected.has(name))) {
    throw new Error("Snapshot contains unexpected files or is incomplete");
  }
  for (const { name, sha256 } of manifest.files) {
    const path = join(directory, name);
    if (!(await lstat(path)).isFile() || await checksum(path) !== sha256) throw new Error(`Snapshot checksum failed for ${name}`);
    checkDatabase(path);
  }
  return manifest as Manifest;
}

export async function restoreDataSnapshot(source: string, destination: string): Promise<Manifest> {
  const manifest = await verifyDataSnapshot(source);
  await mkdir(destination, { mode: 0o700 });
  const copied: string[] = [];
  try {
    for (const { name, sha256 } of manifest.files) {
      const target = join(destination, name);
      await copyFile(join(source, name), target, constants.COPYFILE_EXCL);
      copied.push(target);
      await chmod(target, 0o600);
      if (await checksum(target) !== sha256) throw new Error(`Restored file failed checksum for ${name}`);
      checkDatabase(target);
    }
    return manifest;
  } catch (error) {
    await Promise.allSettled(copied.map((path) => unlink(path)));
    await rmdir(destination).catch(() => undefined);
    throw error;
  }
}

async function privateTarget(destination: string) {
  const repo = fileURLToPath(new URL("../", import.meta.url));
  const parent = await realpath(dirname(destination));
  const target = join(parent, basename(destination));
  const fromRepo = relative(repo, target);
  if (fromRepo !== ".." && !fromRepo.startsWith(`..${sep}`)) {
    throw new Error("Use a private data directory outside the repository");
  }
  return target;
}

async function run() {
  const [source, destination, restoreDestination, extra] = process.argv.slice(2);
  const restoring = source === "--restore";
  const verifying = source === "--verify";
  if (!source || !destination || extra || !isAbsolute(destination) ||
      (restoring ? !restoreDestination || !isAbsolute(restoreDestination) : restoreDestination !== undefined) ||
      (!restoring && !verifying && !isAbsolute(source))) {
    throw new Error("Usage: pnpm data:snapshot <data-dir> <new-snapshot-dir>, --verify <snapshot-dir>, or --restore <snapshot-dir> <new-data-dir>; use absolute paths");
  }
  if (verifying) {
    const manifest = await verifyDataSnapshot(destination);
    console.log(JSON.stringify({ verified: true, files: manifest.files.map(({ name }) => name) }));
    return;
  }
  if (restoring && restoreDestination) {
    const target = await privateTarget(restoreDestination);
    const manifest = await restoreDataSnapshot(await realpath(destination), target);
    console.log(JSON.stringify({ restored: target, files: manifest.files.map(({ name }) => name) }));
    return;
  }
  const target = await privateTarget(destination);
  const manifest = await createDataSnapshot(await realpath(source), target);
  console.log(JSON.stringify({ snapshot: target, files: manifest.files.map(({ name }) => name) }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { await run(); } catch (error) {
    console.error(error instanceof Error ? error.message : "Could not snapshot Clade data");
    process.exitCode = 1;
  }
}
