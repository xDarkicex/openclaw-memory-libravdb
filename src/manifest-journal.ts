import { promises as io, readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import type { TurnManifest } from "./manifest.js";

type Checkpoint = TurnManifest & { journal?: string };
type Delta = Pick<TurnManifest, "turns" | "version" | "tailHash" | "recoveryPending">;
type State = {
  manifest: TurnManifest;
  journal: string;
  stamp: string;
  checkpointSize: number;
};

// One owner per destination/session under the engine's existing ingestion queue.
const cache = new Map<string, State>();
// Keep the generation of an in-flight append even if other sessions evict it.
const generations = new WeakMap<TurnManifest, State>();
const maxEntries = 100_000;
let cachedEntries = 0;

function forget(path: string) {
  const prev = cache.get(path);
  if (prev) cachedEntries -= prev.manifest.turns.length;
  cache.delete(path);
}

function remember(path: string, state: State) {
  forget(path);
  generations.set(state.manifest, state);
  const size = state.manifest.turns.length;
  if (size > maxEntries) return;
  while (cache.size >= 128 || cachedEntries + size > maxEntries) {
    forget(cache.keys().next().value!);
  }
  cache.set(path, state);
  cachedEntries += size;
}

function journalName(path: string, data: Checkpoint): string {
  if (!data.journal) return "";
  if (!/^[0-9a-f-]{36}$/.test(data.journal)) throw new Error("Invalid journal identifier");
  return path + "." + data.journal + ".jsonl";
}

function applyDelta(base: TurnManifest, delta: Delta) {
  if (delta.version !== base.version + 1) throw new Error("Manifest version gap");
  for (const turn of delta.turns) base.turns.push(turn);
  base.version = delta.version;
  base.tailHash = delta.tailHash;
  if (delta.recoveryPending) base.recoveryPending = true;
  else delete base.recoveryPending;
}

// Only newline-terminated batches are committed. Ignore a torn final append
// during replay and truncate that suffix before allowing another write.
function replay(base: Checkpoint, journal: string) {
  delete base.journal;
  const complete = journal.slice(0, journal.lastIndexOf("\n") + 1);
  for (const line of complete.split("\n")) {
    if (line) applyDelta(base, JSON.parse(line) as Delta);
  }
  return Buffer.byteLength(complete);
}

export function readCheckpointSync(path: string, raw: string): TurnManifest {
  const base = JSON.parse(raw) as Checkpoint;
  const journal = journalName(path, base);
  if (journal) replay(base, readFileSync(journal, "utf8"));
  return base;
}

async function stamp(path: string, journal: string) {
  const files = journal ? [path, journal] : [path];
  const stats = await Promise.all(files.map(file => io.stat(file, {bigint: true})));
  return stats.map(s => [s.ino, s.size, s.mtimeNs, s.ctimeNs].join(":")).join("/");
}

async function readState(path: string, validate: (m: TurnManifest) => boolean) {
  const base = JSON.parse(await io.readFile(path, "utf8")) as Checkpoint;
  const checkpointSize = base.turns.length;
  const journal = journalName(path, base);
  const text = journal ? await io.readFile(journal, "utf8") : "";
  const bytes = replay(base, text);
  if (!validate(base)) throw new Error("Invalid manifest identity or chain");
  if (bytes < Buffer.byteLength(text)) await io.truncate(journal, bytes);
  return {manifest: base, journal, checkpointSize, stamp: await stamp(path, journal)};
}

export async function loadActive(path: string, validate: (m: TurnManifest) => boolean) {
  const old = cache.get(path);
  forget(path);
  if (old && old.stamp === await stamp(path, old.journal)) {
    remember(path, old);
    return old.manifest;
  }
  const state = await readState(path, validate);
  remember(path, state);
  return state.manifest;
}

// The checkpoint selects a unique log generation. A crash before rename leaves
// the previous generation readable, and a crash afterwards cannot replay it twice.
export async function checkpoint(path: string, manifest: TurnManifest, current: () => boolean) {
  const old = cache.get(path);
  const base = {...manifest, journal: randomUUID()};
  const journal = journalName(path, base);
  const temp = journal + ".tmp";
  await io.mkdir(dirname(path), {recursive: true});
  await io.writeFile(journal, "", {flag: "wx", mode: 0o600});
  try {
    await io.writeFile(temp, JSON.stringify(base), {flag: "wx", mode: 0o600});
    if (!current()) throw new Error("session lifecycle changed");
    await io.rename(temp, path);
  } catch (err) {
    await Promise.allSettled([io.unlink(temp), io.unlink(journal)]);
    throw err;
  }
  forget(path);
  if (old?.journal) await io.unlink(old.journal).catch(() => {});
  remember(path, {manifest, journal, stamp: await stamp(path, journal), checkpointSize: manifest.turns.length});
}

export async function appendDelta(path: string, base: TurnManifest, delta: Delta, current: () => boolean) {
  const state = generations.get(base);
  if (state && state.stamp !== await stamp(path, state.journal)) {
    forget(path);
    throw new Error("Manifest changed during ingestion");
  }
  // Double the checkpoint size so the total number of rewritten entries is linear.
  if (!state?.journal ||
      base.turns.length + delta.turns.length >= Math.max(64, 2 * state.checkpointSize)) {
    const next = {...base, turns: base.turns.slice()};
    applyDelta(next, delta);
    return checkpoint(path, next, current);
  }
  if (!current()) throw new Error("session lifecycle changed");
  forget(path);
  await writeBatch(state.journal, delta, current);
  applyDelta(base, delta);
  state.stamp = await stamp(path, state.journal);
  remember(path, state);
}

async function writeBatch(journal: string, delta: Delta, current: () => boolean) {
  const log = await io.open(journal, "r+");
  try {
    const {size} = await log.stat();
    if (!current()) throw new Error("session lifecycle changed");
    const bytes = Buffer.from(JSON.stringify(delta) + "\n");
    const result = await log.write(bytes, 0, bytes.length, size);
    if (result.bytesWritten !== bytes.length) throw new Error("Incomplete manifest append");
  } finally {
    await log.close();
  }
}
