import { readFile, rename, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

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
  await writeValues(values, path);
}

/**
 * Stores a secret that a script generated itself (for example a new agent key) in an EMPTY .env line.
 * Never overwrites an existing value and never prints anything.
 */
export async function storeGeneratedSecrets(values: Record<string, string>, path = envPath) {
  const text = await readFile(path, "utf8").catch(() => { throw new Error("Create .env from .env.example first"); });
  const pending: Record<string, string> = {};
  for (const [name, value] of Object.entries(values)) {
    if (!isSecretName(name)) throw new Error(`${name} is not a secret name`);
    const current = new RegExp(`^${name}=(.*)$`, "m").exec(text)?.[1]?.trim().replace(/^(['"])(.*)\1$/, "$2");
    if (current && current !== value) throw new Error(`${name} already holds a different value; refusing to overwrite it`);
    if (!current) pending[name] = value;
  }
  if (Object.keys(pending).length) await writeValues(pending, path);
}

async function writeValues(values: Record<string, string>, path: string) {
  const names = Object.keys(values);
  for (const name of names) {
    if (!/^[A-Z][A-Z0-9_]*$/.test(name)) throw new Error(`Invalid environment variable name: ${name}`);
  }
  let text: string;
  try { text = await readFile(path, "utf8"); } catch {
    throw new Error("Create .env from .env.example first");
  }
  const newline = text.includes("\r\n") ? "\r\n" : "\n";
  const pending = new Set(names);
  const lines = text.split(/\r?\n/).map((current) => {
    const name = /^([A-Z][A-Z0-9_]*)=/.exec(current)?.[1];
    if (!name || !pending.has(name)) return current;
    pending.delete(name);
    return line(name, values[name] ?? "");
  });
  if (pending.size) {
    while (lines.length && lines.at(-1) === "") lines.pop();
    lines.push("", "# Written by Clade scripts", ...[...pending].map((name) => line(name, values[name] ?? "")), "");
  }
  const temporary = `${path}.tmp`;
  await writeFile(temporary, lines.join(newline), { mode: 0o600 });
  await rename(temporary, path);
  for (const name of names) process.env[name] = values[name];
}
