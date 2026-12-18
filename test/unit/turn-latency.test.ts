import assert from "node:assert/strict";
import { test } from "node:test";
import * as fs from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { TurnManifestStore } from "../../src/manifest.js";
import { TurnSignatures } from "../../src/turn-signature.js";
import { AssemblyDeadline } from "../../src/turn-deadline.js";

test("incremental signatures reuse stable prefixes and detect edits, rewinds and mutable blocks", () => {
  let work = 0;
  const cache = new TurnSignatures(JSON.stringify, text => { work++; return text; });
  const rows = Array.from({length: 1000}, (_, i) => ({
    id: String(i), role: "user", content: [{text: String(i)}],
  }));
  const first = cache.signature("session", rows);
  assert.equal(work, 1000);
  assert.equal(cache.signature("session", structuredClone(rows)), first);
  assert.equal(work, 1000);
  rows.push({role: "assistant", id: "a", content: [{text: "tail"}]});
  assert.equal(cache.signature("session", rows), first);
  rows.push({role: "user", id: "b", content: [{text: "continue"}]});
  const next = cache.signature("session", rows);
  assert.equal(work, 1002);
  assert.equal(next, cache.signature("cold", rows));
  rows[0]!.content[0]!.text = "edit";
  assert.notEqual(cache.signature("session", rows), next);
  rows[0]!.content[0]!.text = "0";
  rows.length = 1000;
  assert.equal(cache.signature("session", rows), first);
  rows[0]!.id = "different";
  assert.notEqual(cache.signature("session", rows), first);
  assert.equal(cache.signature("session", []), null);
});

test("optional reads share one deadline and retain completed output", async () => {
  const clock = new AssemblyDeadline(25);
  let canceled = false;
  try {
    const outputs = await Promise.all([
      clock.optional("fallback", async () => "ready"),
      clock.optional("fallback", signal => new Promise<string>(() => {
        signal.addEventListener("abort", () => { canceled = true; });
      })),
    ]);
    assert.deepEqual(outputs, ["ready", "fallback"]);
    assert.equal(canceled, true);
  } finally {
    clock.close();
  }
});

test("warm manifest appends skip chain replay and recover from a torn final batch", async t => {
  const root = await fs.mkdtemp(join(tmpdir(), "turn-latency-"));
  t.after(() => fs.rm(root, {recursive: true, force: true}));
  const store = new TurnManifestStore(root, "target");
  const check = t.mock.method(store, "verifyChain");
  const append = async (index: number) => {
    const base = await store.loadForTurn("session");
    const delta = store.appendACKedMessages({...base, turns: []},
      [{role:"user", content: String(index)}], index);
    await store.persistDelta(base, delta, () => true);
  };
  await append(0);
  const folder = join(root, "destinations", store.hashString("target"));
  const file = join(folder, store.hashString("session") + ".manifest.json");
  const checkpoint = await fs.readFile(file, "utf8");
  await append(1);
  assert.equal(await fs.readFile(file, "utf8"), checkpoint);
  assert.equal(check.mock.callCount(), 0);
  const journal = file + "." + JSON.parse(checkpoint).journal + ".jsonl";
  await fs.appendFile(journal, '{"turns":[');
  await append(2);
  assert.equal(check.mock.callCount(), 1);
  const reader = new TurnManifestStore(root);
  assert.equal(reader.load("session").turns.length, 3);
  const before = await store.loadForTurn("session");
  const delta = store.appendACKedMessages({...before, turns: []}, [{role:"user", content:"stop"}], 3);
  await assert.rejects(store.persistDelta(before, delta, () => false), /lifecycle/);
  for (let i = 3; i < 66; i++) await append(i);
  assert.notEqual(await fs.readFile(file, "utf8"), checkpoint);
  const restored = reader.load("session");
  assert.equal(restored.turns.length, 66);
  assert.ok(reader.verifyChain(restored));
  assert.equal((await new TurnManifestStore(root, "other").loadForTurn("session")).turns.length, 0);
  await fs.writeFile(file, checkpoint.replace(/"tailHash":"[^"]+"/, '"tailHash":"bad"'));
  await assert.rejects(store.loadForTurn("session"));
});
