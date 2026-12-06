import { open, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";

export const envPath = fileURLToPath(new URL("../.env", import.meta.url));

// Names whose values must only ever be typed in by the operator, never written by a script.
const secretName = /KEY|PRIVATE|SECRET|PASSWORD|TOKEN|DELEGATES|ADDITIONAL_QUANTS|SEPOLIA_RPC|PROJECT_ID/;

export function isSecretName(name: string) {
  return secretName.test(name);
}

function line(name: string, value: string) {
  if (/[\r\n]/.test(value)) throw new Error(`${name} cannot contain a line break`);
  if (!/[\s#"'`]/.test(value)) return `${name}=${value}`;
  // Node's --env-file reader keeps single-quoted values literally but does not unescape \" inside double quotes,
  // so values such as JSON (which contain double quotes) are single-quoted.
  if (!value.includes("'")) return `${name}='${value}'`;
  return `${name}=${JSON.stringify(value)}`;
}

/** Updates public values in .env in place, keeping every other line, comment and order. */
export async function setEnvValues(values: Record<string, string>, path = envPath) {
  for (const name of Object.keys(values)) {
    if (isSecretName(name)) throw new Error(`${name} is a secret; the operator must set it by hand`);
  }
  await withEnvLock(path, async () => writeValues(values, path, await readEnv(path)));
}

/**
 * Stores a secret that a script generated itself (for example a new agent key) in an EMPTY .env line.
 * Never overwrites an existing value and never prints anything.
 */
export async function storeGeneratedSecrets(values: Record<string, string>, path = envPath) {
  await withEnvLock(path, async () => {
    const text = await readEnv(path);
    const pending: Record<string, string> = {};
    for (const [name, value] of Object.entries(values)) {
      const current = generatedSecret(text, name);
      if (current && current !== value) throw new Error(`${name} already holds a different value; refusing to overwrite it`);
      if (!current) pending[name] = value;
    }
    if (Object.keys(pending).length) await writeValues(pending, path, text);
  });
}

export async function updateGeneratedSecret(name: string, update: (current: string | undefined) => string, path = envPath) {
  return withEnvLock(path, async () => {
    const text = await readEnv(path);
    const current = generatedSecret(text, name);
    const value = update(current);
    if (value !== current) await writeValues({ [name]: value }, path, text);
    return value;
  });
}

function generatedSecret(text: string, name: string) {
  if (!/^[A-Z][A-Z0-9_]*$/.test(name) || !isSecretName(name)) throw new Error(`${name} is not a secret name`);
  return parseEnv(text)[name];
}

async function readEnv(path: string) {
  return readFile(path, "utf8").catch(() => { throw new Error("Create .env from .env.example first"); });
}

async function withEnvLock<T>(path: string, write: () => Promise<T>) {
  const lockPath = `${path}.lock`;
  const lock = await open(lockPath, "wx", 0o600).catch((cause: NodeJS.ErrnoException) => {
    if (cause.code !== "EEXIST") throw cause;
    throw new Error("Another setup command is writing .env. Retry after it finishes.", { cause });
  });
  try {
    return await write();
  } finally {
    await lock.close();
    await unlink(lockPath);
  }
}

async function writeValues(values: Record<string, string>, path: string, text: string) {
  const names = Object.keys(values);
  for (const name of names) {
    if (!/^[A-Z][A-Z0-9_]*$/.test(name)) throw new Error(`Invalid environment variable name: ${name}`);
  }
  const newline = text.includes("\r\n") ? "\r\n" : "\n";
  const pending = new Set(names);
  const lines = text.split(/\r?\n/).reverse().map((current) => {
    const name = /^\s*(?:export\s+)?([A-Z][A-Z0-9_]*)\s*=/.exec(current)?.[1];
    if (!name || !pending.has(name)) return current;
    pending.delete(name);
    return line(name, values[name] ?? "");
  }).reverse();
  if (pending.size) {
    while (lines.length && lines.at(-1) === "") lines.pop();
    lines.push("", "# Written by Clade scripts", ...[...pending].map((name) => line(name, values[name] ?? "")), "");
  }
  const temporary = `${path}.tmp`;
  await writeFile(temporary, lines.join(newline), { mode: 0o600 });
  await rename(temporary, path);
  for (const name of names) process.env[name] = values[name];
}
