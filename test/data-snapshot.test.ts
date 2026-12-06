import assert from "node:assert/strict";
import { appendFile, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { createDataSnapshot, restoreDataSnapshot, verifyDataSnapshot } from "../src/data-snapshot.ts";

test("a hosted snapshot includes committed SQLite WAL data and rejects altered backups", async () => {
  const source = await mkdtemp(join(tmpdir(), "clade-snapshot-"));
  const target = join(source, "snapshot");
  const names = ["quant.sqlite", "forge.sqlite", "selector.sqlite", "quant-test.sqlite", "treasury.sqlite"];
  const databases: DatabaseSync[] = [];
  try {
    for (const name of names) {
      const db = new DatabaseSync(join(source, name));
      databases.push(db);
      db.exec("PRAGMA journal_mode = WAL; CREATE TABLE test_value (value TEXT)");
      db.prepare("INSERT INTO test_value VALUES (?)").run(name);
    }
    await writeFile(join(source, "setup.key"), "test-fixture");
    assert.ok((await readdir(source)).includes("quant.sqlite-wal"));
    const manifest = await createDataSnapshot(source, target);
    assert.deepEqual(manifest.files.map(({ name }) => name), [...names].sort());
    assert.deepEqual(await verifyDataSnapshot(target), manifest);
    // Windows has no POSIX permission bits, so the private-mode checks only apply elsewhere.
    const posix = process.platform !== "win32";
    if (posix) assert.equal((await stat(target)).mode & 0o777, 0o700);
    for (const name of names) {
      if (posix) assert.equal((await stat(join(target, name))).mode & 0o777, 0o600);
      const restored = new DatabaseSync(join(target, name), { readOnly: true });
      try { assert.equal(restored.prepare("SELECT value FROM test_value").get()?.value, name); }
      finally { restored.close(); }
    }
    await assert.rejects(createDataSnapshot(source, target), /already exists/);
    const destination = join(source, "restore");
    assert.deepEqual(await restoreDataSnapshot(target, destination), manifest);
    assert.deepEqual((await readdir(destination)).sort(), [...names].sort());
    if (posix) assert.equal((await stat(destination)).mode & 0o777, 0o700);
    const restoredRuntime = new DatabaseSync(join(destination, "quant.sqlite"), { readOnly: true });
    try { assert.equal(restoredRuntime.prepare("SELECT value FROM test_value").get()?.value, "quant.sqlite"); }
    finally { restoredRuntime.close(); }
    await assert.rejects(restoreDataSnapshot(target, destination), /already exists/);
    await appendFile(join(target, "quant.sqlite"), "modified");
    await assert.rejects(verifyDataSnapshot(target), /checksum failed/);
    const refused = join(source, "refused");
    await assert.rejects(restoreDataSnapshot(target, refused), /checksum failed/);
    assert.ok(!(await readdir(source)).includes("refused"));
  } finally {
    for (const db of databases) db.close();
    await rm(source, { recursive: true, force: true });
  }
});
