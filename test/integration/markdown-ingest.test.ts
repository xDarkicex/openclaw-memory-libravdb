import test from "node:test";
import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import { setImmediate as yieldImmediate } from "node:timers/promises";
import os from "node:os";
import path from "node:path";
import { IngestMode } from "@xdarkicex/libravdb-contracts";

import { createMarkdownIngestionHandle, type FsDirentLike } from "../../src/markdown-ingest.js";
import { hashBytes } from "../../src/markdown-hash.js";

class FakeRpcClient {
  calls: Array<{ method: string; params: unknown }> = [];
  documents = new Map<string, { text: string; tokenizerId: string; coreDoc: boolean; sourceMeta: Record<string, unknown> }>();
  feedbackSupplier?: (sourceDoc: string, callIndex: number) => Record<string, unknown> | undefined;

  private ingestCallCount = 0;

  async ingestMarkdownDocument(params: {
    sourceDoc: string;
    text: string;
    tokenizerId: string;
    coreDoc: boolean;
    sourceMeta: Record<string, unknown>;
    mode?: number;
  }): Promise<{ ok: boolean; feedback?: Record<string, unknown> }> {
    this.calls.push({ method: "ingest_markdown_document", params });
    const { sourceDoc, text, tokenizerId, coreDoc, sourceMeta } = params;
    this.documents.set(sourceDoc, { text, tokenizerId, coreDoc, sourceMeta });
    const callIdx = this.ingestCallCount++;
    const feedback = this.feedbackSupplier?.(sourceDoc, callIdx);
    return feedback ? { ok: true, feedback } : { ok: true };
  }

  async deleteAuthoredDocument(params: { sourceDoc: string }): Promise<{ ok: boolean }> {
    this.calls.push({ method: "delete_authored_document", params });
    this.documents.delete(params.sourceDoc);
    return { ok: true };
  }
}

class FakeFsApi {
  // in-memory filesystem: absolute path → file entry
  protected files = new Map<string, { content: Buffer; mtimeMs: number; ctimeMs: number }>();
  // directory set — tracked so readdir works without scanning files map
  protected dirs = new Set<string>();

  callbacks = new Map<string, Array<(event: string, filename: string | Buffer | null) => void>>();

  // ── seed helpers (called by tests instead of real fsp) ──────────────

  async mkdir(dir: string, _opts?: { recursive?: boolean }): Promise<void> {
    // register this dir and all ancestors
    let current = path.resolve(dir);
    while (true) {
      this.dirs.add(current);
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }

  async writeFile(filePath: string, content: string | Buffer, mtimeMs?: number): Promise<void> {
    const abs = path.resolve(filePath);
    await this.mkdir(path.dirname(abs));
    const buf = Buffer.isBuffer(content) ? content : Buffer.from(content);
    const now = Date.now();
    this.files.set(abs, {
      content: buf,
      mtimeMs: mtimeMs ?? now,
      ctimeMs: now,
    });
  }

  async utimes(filePath: string, _atime: number, mtimeMs: number): Promise<void> {
    const abs = path.resolve(filePath);
    const entry = this.files.get(abs);
    if (entry) {
      entry.mtimeMs = mtimeMs * 1000; // utimes receives seconds
    }
  }

  async rm(filePath: string): Promise<void> {
    this.files.delete(path.resolve(filePath));
  }

  /** Removes a directory and everything under it, so readdir on it throws ENOENT. */
  async rmdir(dir: string): Promise<void> {
    const abs = path.resolve(dir);
    this.dirs.delete(abs);
    for (const d of [...this.dirs]) {
      if (d.startsWith(abs + path.sep)) this.dirs.delete(d);
    }
    for (const filePath of [...this.files.keys()]) {
      if (filePath.startsWith(abs + path.sep)) this.files.delete(filePath);
    }
  }

  // ── FsApi interface ──────────────────────────────────────────────────

  async readdir(dir: string): Promise<FsDirentLike[]> {
    const abs = path.resolve(dir);
    if (!this.dirs.has(abs)) {
      throw Object.assign(new Error(`ENOENT: no such file or directory, scandir '${dir}'`), { code: "ENOENT" });
    }
    const results: FsDirentLike[] = [];
    const prefix = abs.endsWith(path.sep) ? abs : abs + path.sep;

    for (const filePath of this.files.keys()) {
      if (!filePath.startsWith(prefix)) continue;
      const rest = filePath.slice(prefix.length);
      if (!rest.includes(path.sep)) {
        results.push({
          name: rest,
          isDirectory: () => false,
          isFile: () => true,
        });
      }
    }

    for (const d of this.dirs) {
      if (!d.startsWith(prefix)) continue;
      const rest = d.slice(prefix.length);
      if (rest && !rest.includes(path.sep)) {
        results.push({
          name: rest,
          isDirectory: () => true,
          isFile: () => false,
        });
      }
    }

    return results;
  }

  async stat(filePath: string): Promise<{ size: number; mtimeMs: number; ctimeMs: number }> {
    const entry = this.files.get(path.resolve(filePath));
    if (!entry) throw Object.assign(new Error(`ENOENT: ${filePath}`), { code: "ENOENT" });
    return { size: entry.content.byteLength, mtimeMs: entry.mtimeMs, ctimeMs: entry.ctimeMs };
  }

  async readFile(filePath: string): Promise<Buffer> {
    const entry = this.files.get(path.resolve(filePath));
    if (!entry) throw Object.assign(new Error(`ENOENT: ${filePath}`), { code: "ENOENT" });
    return entry.content;
  }

  async openReadStream(filePath: string): Promise<{ read(buf: Buffer): Promise<{ bytesRead: number }>; close(): Promise<void> }> {
    const entry = this.files.get(path.resolve(filePath));
    if (!entry) throw Object.assign(new Error(`ENOENT: ${filePath}`), { code: "ENOENT" });
    let offset = 0;
    const content = entry.content;
    return {
      async read(buf: Buffer): Promise<{ bytesRead: number }> {
        const remaining = content.byteLength - offset;
        if (remaining <= 0) return { bytesRead: 0 };
        const bytesRead = Math.min(buf.byteLength, remaining);
        content.copy(buf, 0, offset, offset + bytesRead);
        offset += bytesRead;
        return { bytesRead };
      },
      async close(): Promise<void> {},
    };
  }

  watch(dir: string, onChange: (event: string, filename: string | Buffer | null) => void) {
    const callbacks = this.callbacks.get(dir) ?? [];
    callbacks.push(onChange);
    this.callbacks.set(dir, callbacks);
    return {
      close: () => {
        const next = (this.callbacks.get(dir) ?? []).filter((cb) => cb !== onChange);
        if (next.length > 0) {
          this.callbacks.set(dir, next);
        } else {
          this.callbacks.delete(dir);
        }
      },
      on: () => {},
    };
  }

  triggerAll(event = "change"): void {
    for (const [dir, callbacks] of this.callbacks.entries()) {
      for (const callback of callbacks) {
        callback(event, path.basename(dir));
      }
    }
  }
}

test("a cached file accepted by a nested root survives its former root's exclusion", async t => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "libravdb-root-ownership-"));
  const parent = path.join(tempRoot, "docs");
  const child = path.join(parent, "nested");
  const file = path.join(child, "note.md");
  const fsApi = new FakeFsApi();
  const rpc = new FakeRpcClient();
  await fsApi.writeFile(file, "A note retained through the nested root", 1000);
  const makeHandle = (roots: string[], exclude?: string[]) => createMarkdownIngestionHandle({
    markdownIngestionEnabled: true,
    markdownIngestionRoots: roots,
    markdownIngestionExclude: exclude,
    markdownIngestionSnapshotPath: snapshotPath(tempRoot),
  }, async () => rpc as never, { info() {}, warn() {}, error() {} }, fsApi);
  let handle = makeHandle([parent]);
  t.after(async () => { await handle.stop(); await fsp.rm(tempRoot, { recursive: true, force: true }); });
  await handle.start();
  await handle.stop();
  rpc.calls.length = 0;
  handle = makeHandle([child, parent], ["nested/**"]);
  await handle.start();
  assert.equal(rpc.documents.get(file)?.text, "A note retained through the nested root");
  assert.equal(rpc.calls.length, 0, "a cached file still selected by another root needs neither delete nor reingest");
  await handle.stop();
  handle = makeHandle([child, parent], ["nested/**"]);
  await handle.start();
  assert.equal(rpc.calls.length, 0, "the selected root must also survive snapshot reload");
  await fsApi.rm(file);
  await handle.refresh();
  assert.equal(rpc.documents.has(file), false, "actual deletion must still retire the document");
});

test("a stale parent scan does not prune a replacement already ingested by its nested root", { timeout: 5000 }, async t => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "libravdb-root-prune-race-"));
  const parent = path.join(tempRoot, "docs");
  const child = path.join(parent, "nested");
  const file = path.join(child, "note.md");
  const sibling = path.join(parent, "sibling.md");
  const fsApi = new FakeFsApi();
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  let started!: () => void;
  const siblingStarted = new Promise<void>(resolve => { started = resolve; });
  let blockSibling = false;
  class BlockedSiblingClient extends FakeRpcClient {
    override async ingestMarkdownDocument(params: Parameters<FakeRpcClient["ingestMarkdownDocument"]>[0]) {
      const result = await super.ingestMarkdownDocument(params);
      if (blockSibling && params.sourceDoc === sibling) {
        started();
        await blocked;
      }
      return result;
    }
  }
  const rpc = new BlockedSiblingClient();
  await fsApi.writeFile(file, "Original note", 1000);
  await fsApi.writeFile(sibling, "Original sibling", 1000);
  const handle = createMarkdownIngestionHandle({
    markdownIngestionEnabled: true,
    markdownIngestionRoots: [parent, child],
    markdownIngestionDebounceMs: 60_000,
    markdownIngestionSnapshotPath: snapshotPath(tempRoot),
  }, async () => rpc as never, { info() {}, warn() {}, error() {} }, fsApi);
  let parentRefresh: Promise<void> | undefined;
  t.after(async () => {
    release();
    await parentRefresh;
    await handle.stop();
    await fsp.rm(tempRoot, { recursive: true, force: true });
  });
  await handle.start();
  // The parent observes the note absent, then waits on an unrelated write.
  await fsApi.rm(file);
  await fsApi.writeFile(sibling, "Changed sibling", 2000);
  blockSibling = true;
  parentRefresh = handle.refresh();
  await siblingStarted;
  // A concurrent refresh reaches the child while the parent is still busy.
  await fsApi.writeFile(file, "Replacement note", 3000);
  await handle.refresh();
  assert.equal(rpc.documents.get(file)?.text, "Replacement note");
  release();
  await parentRefresh;
  assert.equal(rpc.calls.filter(call => call.method === "delete_authored_document"
    && (call.params as { sourceDoc: string }).sourceDoc === file).length, 0,
  "the parent's stale absence must not delete the child's replacement");
  assert.equal(rpc.documents.get(file)?.text, "Replacement note");
  await fsApi.rm(file);
  await handle.refresh();
  assert.equal(rpc.documents.has(file), false);
});

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function snapshotPath(tempRoot: string, kind: "generic" | "obsidian" = "generic"): string {
  return path.join(tempRoot, `${kind}-snapshot.json`);
}

test("markdown ingestion detects equal-size rewrites with preserved mtime, including legacy snapshots", async () => {
  class VersionedFsApi extends FakeFsApi {
    private revision = 0;

    override async writeFile(filePath: string, content: string | Buffer, mtimeMs?: number): Promise<void> {
      await super.writeFile(filePath, content, mtimeMs);
      this.files.get(path.resolve(filePath))!.ctimeMs = ++this.revision;
    }
  }

  for (const restartWithLegacySnapshot of [false, true]) {
    const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "libravdb-markdown-ctime-"));
    const filePath = path.join(tempRoot, "notes.md");
    const rpc = new FakeRpcClient();
    const fsApi = new VersionedFsApi();
    await fsApi.writeFile(filePath, "Original fact", 42);
    const createHandle = () => createMarkdownIngestionHandle(
      {
        markdownIngestionEnabled: true,
        markdownIngestionRoots: [tempRoot],
        markdownIngestionSnapshotPath: snapshotPath(tempRoot),
      },
      async () => rpc as never,
      { error() {}, warn() {}, info() {} },
      fsApi as never,
    );
    let handle = createHandle();

    try {
      await handle.start();
      if (restartWithLegacySnapshot) {
        await handle.stop();
        const legacySnapshot = JSON.parse(await fsp.readFile(snapshotPath(tempRoot), "utf8"));
        delete legacySnapshot.files[filePath].ctimeMs;
        await fsp.writeFile(snapshotPath(tempRoot), JSON.stringify(legacySnapshot));
        handle = createHandle();
      }
      await fsApi.writeFile(filePath, "Replaced fact", 42);
      if (restartWithLegacySnapshot) {
        await handle.start();
      } else {
        await handle.refresh();
      }

      assert.equal(rpc.documents.get(filePath)?.text, "Replaced fact");
      const snapshot = JSON.parse(await fsp.readFile(snapshotPath(tempRoot), "utf8"));
      assert.equal(snapshot.files[filePath].ctimeMs, 2);
    } finally {
      await handle.stop();
      await fsp.rm(tempRoot, { recursive: true, force: true });
    }
  }
});

for (const currentState of ["missing", "oversized"] as const) {
  test(`version-3 snapshot migration retains retirement tracking for ${currentState} files`, async () => {
    const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "libravdb-markdown-migration-retire-"));
    const filePath = path.join(tempRoot, "notes.md");
    const previousText = "Previously ingested content";
    const rpc = new FakeRpcClient();
    const fsApi = new FakeFsApi();
    await fsApi.mkdir(tempRoot);
    if (currentState === "oversized") {
      await fsApi.writeFile(filePath, "x".repeat(404), 43);
    }
    rpc.documents.set(filePath, { text: previousText, tokenizerId: "markdown-ingest:v1", coreDoc: true, sourceMeta: {} });
    await fsp.writeFile(snapshotPath(tempRoot), JSON.stringify({
      version: 1,
      ingestVersion: 3,
      hashBackend: "wasm-fnv1a64",
      files: {
        [filePath]: { root: tempRoot, sourceDoc: filePath, relativePath: "notes.md", fileHash: hashBytes(Buffer.from(previousText)), size: Buffer.byteLength(previousText), mtimeMs: 42 },
      },
    }));
    const handle = createMarkdownIngestionHandle(
      { markdownIngestionEnabled: true, markdownIngestionRoots: [tempRoot], markdownIngestionSnapshotPath: snapshotPath(tempRoot), markdownIngestionMaxTokensPerFile: 100 },
      async () => rpc as never,
      { error() {}, warn() {}, info() {} },
      fsApi as never,
    );

    try {
      await handle.start();
      assert.equal(rpc.documents.has(filePath), false, `${currentState} source must retire its version-3 document`);
      assert.equal(rpc.calls.filter((call) => call.method === "delete_authored_document").length, 1);
      const snapshot = JSON.parse(await fsp.readFile(snapshotPath(tempRoot), "utf8"));
      assert.equal(snapshot.ingestVersion, 4);
      assert.equal(snapshot.files[filePath], undefined);

      await handle.refresh();
      assert.equal(rpc.calls.filter((call) => call.method === "delete_authored_document").length, 1);
    } finally {
      await handle.stop();
      await fsp.rm(tempRoot, { recursive: true, force: true });
    }
  });
}

test("version-3 snapshot revalidation remains pending across a failed read and restart", async () => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "libravdb-markdown-migration-retry-"));
  const filePath = path.join(tempRoot, "notes.md");
  const rpc = new FakeRpcClient();
  const fsApi = new FakeFsApi();
  await fsApi.writeFile(filePath, "", 42);
  rpc.documents.set(filePath, { text: "Previously ingested content", tokenizerId: "markdown-ingest:v1", coreDoc: true, sourceMeta: {} });
  await fsp.writeFile(snapshotPath(tempRoot), JSON.stringify({
    version: 1,
    ingestVersion: 3,
    hashBackend: "wasm-fnv1a64",
    files: {
      [filePath]: { root: tempRoot, sourceDoc: filePath, relativePath: "notes.md", fileHash: hashBytes(new Uint8Array()), size: 0, mtimeMs: 42 },
    },
  }));
  const originalOpenReadStream = fsApi.openReadStream.bind(fsApi);
  let failRead = true;
  fsApi.openReadStream = async (file) => {
    if (failRead) throw Object.assign(new Error("temporarily unreadable"), { code: "EIO" });
    return originalOpenReadStream(file);
  };
  const createHandle = () => createMarkdownIngestionHandle(
    { markdownIngestionEnabled: true, markdownIngestionRoots: [tempRoot], markdownIngestionSnapshotPath: snapshotPath(tempRoot) },
    async () => rpc as never,
    { error() {}, warn() {}, info() {} },
    fsApi as never,
  );
  let handle = createHandle();

  try {
    await handle.start();
    assert.equal(rpc.documents.has(filePath), true, "a transient read failure must not retire the document");
    const pendingSnapshot = JSON.parse(await fsp.readFile(snapshotPath(tempRoot), "utf8"));
    assert.equal(pendingSnapshot.ingestVersion, 4);
    assert.equal(pendingSnapshot.files[filePath].needsRevalidation, true);
    await handle.stop();

    failRead = false;
    handle = createHandle();
    await handle.start();
    assert.equal(rpc.documents.has(filePath), false, "unchanged poisoned metadata must not bypass pending revalidation");
    const completedSnapshot = JSON.parse(await fsp.readFile(snapshotPath(tempRoot), "utf8"));
    assert.equal(completedSnapshot.files[filePath].needsRevalidation, undefined);
    await handle.refresh();
    assert.equal(rpc.calls.filter((call) => call.method === "delete_authored_document").length, 1);
  } finally {
    await handle.stop();
    await fsp.rm(tempRoot, { recursive: true, force: true });
  }
});

test("version-3 poisoned empty-file snapshots are revalidated and retire stale authored content", async () => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "libravdb-markdown-poisoned-empty-"));
  const filePath = path.join(tempRoot, "notes.md");
  const rpc = new FakeRpcClient();
  const fsApi = new FakeFsApi();
  await fsApi.writeFile(filePath, "", 42);
  rpc.documents.set(filePath, { text: "Previously ingested content", tokenizerId: "markdown-ingest:v1", coreDoc: true, sourceMeta: {} });
  await fsp.writeFile(snapshotPath(tempRoot), JSON.stringify({
    version: 1,
    ingestVersion: 3,
    hashBackend: "wasm-fnv1a64",
    files: {
      [filePath]: { root: tempRoot, sourceDoc: filePath, relativePath: "notes.md", fileHash: hashBytes(new Uint8Array()), size: 0, mtimeMs: 42 },
    },
  }));
  const handle = createMarkdownIngestionHandle(
    { markdownIngestionEnabled: true, markdownIngestionRoots: [tempRoot], markdownIngestionSnapshotPath: snapshotPath(tempRoot) },
    async () => rpc as never,
    { error() {}, warn() {}, info() {} },
    fsApi as never,
  );

  try {
    await handle.start();
    assert.equal(rpc.documents.has(filePath), false);
    assert.equal(rpc.calls.filter((call) => call.method === "delete_authored_document").length, 1);
    const snapshot = JSON.parse(await fsp.readFile(snapshotPath(tempRoot), "utf8"));
    assert.equal(snapshot.ingestVersion, 4);

    await handle.refresh();
    assert.equal(rpc.calls.filter((call) => call.method === "delete_authored_document").length, 1);
  } finally {
    await handle.stop();
    await fsp.rm(tempRoot, { recursive: true, force: true });
  }
});

test("version-3 Obsidian snapshots are revalidated when their only tag is inside a code fence", async () => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "libravdb-obsidian-legacy-fence-"));
  const filePath = path.join(tempRoot, "example.md");
  const text = ["````markdown", "```", "#project", "````"].join("\n");
  const rpc = new FakeRpcClient();
  const fsApi = new FakeFsApi();
  await fsApi.writeFile(filePath, text, 42);
  rpc.documents.set(filePath, { text, tokenizerId: "markdown-ingest:v1", coreDoc: true, sourceMeta: {} });
  await fsp.writeFile(snapshotPath(tempRoot, "obsidian"), JSON.stringify({
    version: 1,
    ingestVersion: 3,
    hashBackend: "wasm-fnv1a64",
    files: {
      [filePath]: { root: tempRoot, sourceDoc: filePath, relativePath: "example.md", fileHash: hashBytes(Buffer.from(text)), size: Buffer.byteLength(text), mtimeMs: 42 },
    },
  }));
  const handle = createMarkdownIngestionHandle(
    {
      markdownIngestionObsidianEnabled: true,
      markdownIngestionObsidianRoots: [tempRoot],
      markdownIngestionObsidianSnapshotPath: snapshotPath(tempRoot, "obsidian"),
    },
    async () => rpc as never,
    { error() {}, warn() {}, info() {} },
    fsApi as never,
  );

  try {
    await handle.start();
    assert.equal(rpc.documents.has(filePath), false);
    assert.equal(rpc.calls.filter((call) => call.method === "ingest_markdown_document").length, 0);
    assert.equal(rpc.calls.filter((call) => call.method === "delete_authored_document").length, 1);
    const snapshot = JSON.parse(await fsp.readFile(snapshotPath(tempRoot, "obsidian"), "utf8"));
    assert.equal(snapshot.ingestVersion, 4);
    assert.equal(snapshot.files[filePath], undefined);
  } finally {
    await handle.stop();
    await fsp.rm(tempRoot, { recursive: true, force: true });
  }
});

test("truncating a markdown file clears its authored content before persisting the empty snapshot", async () => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "libravdb-markdown-empty-"));
  const filePath = path.join(tempRoot, "notes.md");
  const rpc = new FakeRpcClient();
  const fsApi = new FakeFsApi();
  await fsApi.writeFile(filePath, "A fact that will be removed", 1);
  const handle = createMarkdownIngestionHandle(
    {
      markdownIngestionEnabled: true,
      markdownIngestionRoots: [tempRoot],
      markdownIngestionSnapshotPath: snapshotPath(tempRoot),
    },
    async () => rpc as never,
    { error() {}, warn() {}, info() {} },
    fsApi as never,
  );

  try {
    await handle.start();
    assert.equal(rpc.documents.has(filePath), true);
    await fsApi.writeFile(filePath, "", 2);
    await handle.refresh();

    assert.equal(rpc.documents.has(filePath), false);
    assert.equal(rpc.calls.filter((call) => call.method === "delete_authored_document").length, 1);
    const snapshot = JSON.parse(await fsp.readFile(snapshotPath(tempRoot), "utf8"));
    assert.equal(snapshot.files[filePath].size, 0);

    await handle.refresh();
    assert.equal(rpc.calls.filter((call) => call.method === "delete_authored_document").length, 1);
  } finally {
    await handle.stop();
    await fsp.rm(tempRoot, { recursive: true, force: true });
  }
});

test("obsidian ingestion ignores tags inside fences with embedded shorter or mismatched markers", async () => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "libravdb-obsidian-fences-"));
  const filePath = path.join(tempRoot, "example.md");
  const rpc = new FakeRpcClient();
  const fsApi = new FakeFsApi();
  await fsApi.writeFile(filePath, ["````markdown", "```", "#project", "~~~", "````"].join("\n"));
  const handle = createMarkdownIngestionHandle(
    {
      markdownIngestionObsidianEnabled: true,
      markdownIngestionObsidianRoots: [tempRoot],
      markdownIngestionObsidianSnapshotPath: snapshotPath(tempRoot, "obsidian"),
    },
    async () => rpc as never,
    { error() {}, warn() {}, info() {} },
    fsApi as never,
  );

  try {
    await handle.start();
    assert.equal(rpc.documents.has(filePath), false);
    assert.equal(rpc.calls.filter((call) => call.method === "ingest_markdown_document").length, 0);
  } finally {
    await handle.stop();
    await fsp.rm(tempRoot, { recursive: true, force: true });
  }
});

test("a rejected Markdown chunk is retried after restart without editing the file", async () => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "libravdb-rejected-chunk-"));
  const filePath = path.join(tempRoot, "memory.md");
  const text = "x".repeat(40000);
  await fsp.writeFile(filePath, text);
  let rejectFirst = true;
  let storedText = "";
  const rpc = {
    async ingestMarkdownDocument(params: { text: string; mode?: IngestMode }) {
      if (rejectFirst) {
        rejectFirst = false;
        return { ok: true, feedback: { acceptMore: true, nodesAccepted: 0, nodesRejected: 1, tokenBurstLimit: 0 } };
      }
      storedText = params.mode === IngestMode.APPEND ? storedText + params.text : params.text;
      return { ok: true };
    },
    async deleteAuthoredDocument() { return { ok: true }; },
  };
  const cfg = {
    markdownIngestionEnabled: true,
    markdownIngestionRoots: [tempRoot],
    markdownIngestionSnapshotPath: snapshotPath(tempRoot),
  };
  const logger = { error() {}, warn() {}, info() {} };
  let handle = createMarkdownIngestionHandle(cfg, async () => rpc as never, logger);
  try {
    await handle.start();
    await handle.stop();
    // Keep file content, timestamps, and the persisted scan snapshot unchanged.
    handle = createMarkdownIngestionHandle(cfg, async () => rpc as never, logger);
    await handle.start();
    assert.equal(storedText, text, "failed indexing must not poison the unchanged-file snapshot");
  } finally {
    await handle.stop();
    await fsp.rm(tempRoot, { recursive: true, force: true });
  }
});

for (const initiallyTagged of [false, true]) {
  test(`overlapping adapters retain generic Markdown when Obsidian ${initiallyTagged ? "stops accepting" : "does not accept"} it`, async t => {
    const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "libravdb-overlapping-adapters-"));
    const root = path.join(tempRoot, "vault");
    const file = path.join(root, "note.md");
    const fsApi = new FakeFsApi();
    const rpc = new FakeRpcClient();
    await fsApi.writeFile(file, initiallyTagged ? "#project tagged note" : "plain generic note", 1000);
    const handle = createMarkdownIngestionHandle({
      markdownIngestionEnabled: true, markdownIngestionRoots: [root],
      markdownIngestionObsidianEnabled: true, markdownIngestionObsidianRoots: [root],
      markdownIngestionSnapshotPath: snapshotPath(tempRoot),
      markdownIngestionObsidianSnapshotPath: snapshotPath(tempRoot, "obsidian"),
    }, async () => rpc as never, { info() {}, warn() {}, error() {} }, fsApi as never);
    t.after(async () => { await handle.stop(); await fsp.rm(tempRoot, { recursive: true, force: true }); });
    await handle.start();
    if (initiallyTagged) {
      assert.ok(rpc.documents.has(file));
      await fsApi.writeFile(file, "plain generic note after removing tag", 2000);
      await handle.refresh();
    }
    assert.match(rpc.documents.get(file)?.text ?? "", /plain generic note/);
    await handle.refresh();
    assert.ok(rpc.documents.has(file), "unchanged snapshots must not strand a deleted shared document");
    await fsApi.rm(file);
    await handle.refresh();
    assert.equal(rpc.documents.has(file), false, "actual file deletion still retires the shared document");
  });
}

test("overlapping adapters load all persisted owners before pruning on restart", async t => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "libravdb-overlapping-restart-"));
  const root = path.join(tempRoot, "vault");
  const file = path.join(root, "note.md");
  const fsApi = new FakeFsApi();
  const rpc = new FakeRpcClient();
  await fsApi.writeFile(file, "#project keep this Obsidian note", 1000);
  const cfg = {
    markdownIngestionEnabled: true, markdownIngestionRoots: [root],
    markdownIngestionObsidianEnabled: true, markdownIngestionObsidianRoots: [root],
    markdownIngestionSnapshotPath: snapshotPath(tempRoot),
    markdownIngestionObsidianSnapshotPath: snapshotPath(tempRoot, "obsidian"),
  };
  const logger = { info() {}, warn() {}, error() {} };
  const first = createMarkdownIngestionHandle(cfg, async () => rpc as never, logger, fsApi as never);
  await first.start();
  await first.stop();
  assert.ok(rpc.documents.has(file));
  const next = createMarkdownIngestionHandle({ ...cfg, markdownIngestionInclude: ["keep.md"] }, async () => rpc as never, logger, fsApi as never);
  t.after(async () => { await next.stop(); await fsp.rm(tempRoot, { recursive: true, force: true }); });
  await next.start();
  assert.ok(rpc.documents.has(file), "generic pruning must retain a document still managed by Obsidian");
  await fsApi.rm(file);
  await next.refresh();
  assert.equal(rpc.documents.has(file), false);
});

test("overlapping watcher scans do not retire a replacement before its ownership is committed", async t => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "libravdb-overlapping-watchers-"));
  const root = path.join(tempRoot, "vault");
  const file = path.join(root, "note.md");
  let firstStat = true;
  let replacing = false;
  let replacementStats = 0;
  let scannedBoth!: () => void;
  const bothScanned = new Promise<void>(resolve => { scannedBoth = resolve; });
  class RacingFs extends FakeFsApi {
    override async stat(filePath: string) {
      if (filePath === file && firstStat) {
        firstStat = false;
        throw Object.assign(new Error("temporarily unreadable to generic scan"), { code: "EACCES" });
      }
      if (filePath === file && replacing && ++replacementStats === 2) scannedBoth();
      return super.stat(filePath);
    }
  }
  let published!: () => void;
  const writePublished = new Promise<void>(resolve => { published = resolve; });
  let acknowledge!: () => void;
  const acknowledgement = new Promise<void>(resolve => { acknowledge = resolve; });
  class RacingRpc extends FakeRpcClient {
    override async ingestMarkdownDocument(params: Parameters<FakeRpcClient["ingestMarkdownDocument"]>[0]) {
      const result = await super.ingestMarkdownDocument(params);
      if (replacing && params.sourceMeta.sourceKind === "generic") {
        published();
        await acknowledgement;
      }
      return result;
    }
  }
  const fsApi = new RacingFs();
  const rpc = new RacingRpc();
  await fsApi.writeFile(file, "#project original Obsidian note", 1000);
  const handle = createMarkdownIngestionHandle({
    markdownIngestionEnabled: true, markdownIngestionRoots: [root],
    markdownIngestionObsidianEnabled: true, markdownIngestionObsidianRoots: [root],
    markdownIngestionDebounceMs: 0,
    markdownIngestionSnapshotPath: snapshotPath(tempRoot),
    markdownIngestionObsidianSnapshotPath: snapshotPath(tempRoot, "obsidian"),
  }, async () => rpc as never, { info() {}, warn() {}, error() {} }, fsApi as never);
  t.after(async () => { acknowledge(); await handle.stop(); await fsp.rm(tempRoot, { recursive: true, force: true }); });
  await handle.start();
  assert.ok(rpc.documents.has(file), "Obsidian seeded the document after generic's transient stat failure");
  await fsApi.writeFile(file, "plain generic replacement", 2000);
  replacing = true;
  fsApi.triggerAll();
  await Promise.all([writePublished, bothScanned]);
  // Allow all immediately runnable watcher continuations to finish before the
  // generic write's ACK; its daemon content is already visible at this point.
  await new Promise<void>(resolve => setImmediate(resolve));
  acknowledge();
  await handle.stop();
  assert.match(rpc.documents.get(file)?.text ?? "", /plain generic replacement/);
});

test("markdown ingestion retries daemon delete refusals before retiring snapshot state", async () => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "libravdb-markdown-delete-retry-"));
  const filePath = path.join(tempRoot, "notes.md");
  const rpc = new FakeRpcClient();
  let deleteAttempts = 0;
  const deleteAuthoredDocument = rpc.deleteAuthoredDocument.bind(rpc);
  rpc.deleteAuthoredDocument = async (params) => {
    deleteAttempts++;
    if (deleteAttempts === 1) {
      return { ok: false };
    }
    return deleteAuthoredDocument(params);
  };
  const fsApi = new FakeFsApi();
  await fsApi.writeFile(filePath, "A fact that will be removed");
  const handle = createMarkdownIngestionHandle(
    {
      markdownIngestionEnabled: true,
      markdownIngestionRoots: [tempRoot],
      markdownIngestionSnapshotPath: snapshotPath(tempRoot),
    },
    async () => rpc as never,
    { error() {}, warn() {}, info() {} },
    fsApi as never,
  );

  try {
    await handle.start();
    await fsApi.rm(filePath);
    await handle.refresh();

    assert.equal(deleteAttempts, 2, "ok=false must retry instead of clearing local tracking");
    assert.equal(rpc.documents.has(filePath), false);
    const snapshot = JSON.parse(await fsp.readFile(snapshotPath(tempRoot), "utf8"));
    assert.equal(snapshot.files[filePath], undefined);
  } finally {
    await handle.stop();
    await fsp.rm(tempRoot, { recursive: true, force: true });
  }
});

test("markdown ingestion roots stay inert unless explicitly enabled", async () => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "libravdb-markdown-disabled-"));
  const filePath = path.join(tempRoot, "MEMORY.md");
  await fsp.writeFile(filePath, "# Memory\n\nThis root is configured but not enabled.");

  const rpc = new FakeRpcClient();
  const fsApi = new FakeFsApi();
  const handle = createMarkdownIngestionHandle(
    {
      markdownIngestionRoots: [tempRoot],
      markdownIngestionDebounceMs: 0,
    },
    async () => rpc as never,
    console,
    fsApi as never,
  );

  await handle.start();
  fsApi.triggerAll("change");
  await delay(25);

  assert.equal(rpc.calls.length, 0);
  assert.equal(fsApi.callbacks.size, 0);

  await handle.stop();
});

test("obsidian roots stay inert unless explicitly enabled", async () => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "libravdb-obsidian-disabled-"));
  const filePath = path.join(tempRoot, "tagged.md");
  await fsp.writeFile(filePath, "# Project #openclaw\n\nThis vault root is configured but not enabled.");

  const rpc = new FakeRpcClient();
  const fsApi = new FakeFsApi();
  const handle = createMarkdownIngestionHandle(
    {
      markdownIngestionEnabled: false,
      markdownIngestionObsidianRoots: [tempRoot],
      markdownIngestionObsidianDebounceMs: 0,
    },
    async () => rpc as never,
    console,
    fsApi as never,
  );

  await handle.start();
  fsApi.triggerAll("change");
  await delay(25);

  assert.equal(rpc.calls.length, 0);
  assert.equal(fsApi.callbacks.size, 0);

  await handle.stop();
});

test("markdown ingestion forwards raw markdown to the go sidecar and stays hash-stable", async () => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "libravdb-markdown-"));
  const nestedDir = path.join(tempRoot, "skills", "alpha");
  const filePath = path.join(nestedDir, "guide.md");

  const rpc = new FakeRpcClient();
  const fsApi = new FakeFsApi();
  await fsApi.mkdir(nestedDir, { recursive: true });

  await fsApi.writeFile(
    filePath,
    [
      "# Policy",
      "You must keep the prompt lean.",
      "",
      "## Notes",
      "You should avoid raw blob imports.",
    ].join("\n"),
  );

  const handle = createMarkdownIngestionHandle(
    {
      markdownIngestionEnabled: true,
      markdownIngestionRoots: [tempRoot],
      markdownIngestionDebounceMs: 0,
      markdownIngestionSnapshotPath: snapshotPath(tempRoot),
    },
    async () => rpc as never,
    console,
    fsApi as never,
  );

  await handle.start();

  assert.equal(rpc.calls.filter((call) => call.method === "ingest_markdown_document").length, 1);
  assert.equal(rpc.documents.get(filePath)?.text.includes("keep the prompt lean"), true);
  assert.equal(rpc.documents.get(filePath)?.sourceMeta.sourceKind, "generic");

  await fsApi.writeFile(
    filePath,
    [
      "# Policy",
      "You must keep the prompt lean.",
      "",
      "## Notes",
      "You should avoid raw blob imports.",
    ].join("\n"),
  );

  await handle.refresh();

  assert.equal(rpc.calls.filter((call) => call.method === "ingest_markdown_document").length, 1, "unchanged content should not reingest");

  await fsApi.writeFile(
    filePath,
    [
      "# Policy",
      "You must keep the prompt lean.",
      "",
      "## Notes",
      "You should avoid duplicate inserts on change.",
    ].join("\n"),
  );

  fsApi.triggerAll("change");
  for (let i = 0; i < 100 && !rpc.documents.get(filePath)?.text.includes("duplicate inserts on change"); i++) await delay(10);

  assert.equal(rpc.calls.filter((call) => call.method === "ingest_markdown_document").length, 2, "changed content should reingest once");
  assert.equal(rpc.documents.get(filePath)?.text.includes("duplicate inserts on change"), true);

  await fsApi.rm(filePath);
  fsApi.triggerAll("change");
  for (let i = 0; i < 100 && rpc.documents.has(filePath); i++) await delay(10);

  assert.equal(rpc.calls.filter((call) => call.method === "delete_authored_document").length, 1, "file deletion should prune authored docs");
  assert.equal(rpc.documents.has(filePath), false);

  await handle.stop();
});

test("obsidian markdown ingestion flips source kind while reusing the same rpc path", async () => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "libravdb-obsidian-"));
  const filePath = path.join(tempRoot, "memory.md");

  const rpc = new FakeRpcClient();
  const fsApi = new FakeFsApi();
  await fsApi.writeFile(
    filePath,
    [
      "---",
      "tags: [openclaw]",
      "---",
      "",
      "# Vault",
      "You must keep the vault synced.",
    ].join("\n"),
  );

  const handle = createMarkdownIngestionHandle(
    {
      markdownIngestionEnabled: false,
      markdownIngestionObsidianEnabled: true,
      markdownIngestionObsidianRoots: [tempRoot],
      markdownIngestionObsidianDebounceMs: 0,
      markdownIngestionObsidianSnapshotPath: snapshotPath(tempRoot, "obsidian"),
    },
    async () => rpc as never,
    console,
    fsApi as never,
  );

  await handle.start();

  assert.equal(rpc.calls.filter((call) => call.method === "ingest_markdown_document").length, 1);
  assert.equal(rpc.documents.get(filePath)?.sourceMeta.sourceKind, "obsidian");

  await handle.stop();
});

test("obsidian markdown ingestion skips untaged notes by default", async () => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "libravdb-obsidian-skip-"));
  const filePath = path.join(tempRoot, "scratch.md");

  const rpc = new FakeRpcClient();
  const fsApi = new FakeFsApi();
  await fsApi.writeFile(
    filePath,
    [
      "# Scratch",
      "This note has no frontmatter tags.",
    ].join("\n"),
  );

  const handle = createMarkdownIngestionHandle(
    {
      markdownIngestionEnabled: false,
      markdownIngestionObsidianEnabled: true,
      markdownIngestionObsidianRoots: [tempRoot],
      markdownIngestionObsidianDebounceMs: 0,
      markdownIngestionObsidianSnapshotPath: snapshotPath(tempRoot, "obsidian"),
    },
    async () => rpc as never,
    console,
    fsApi as never,
  );

  await handle.start();

  assert.equal(rpc.calls.filter((call) => call.method === "ingest_markdown_document").length, 0);
  assert.equal(rpc.documents.has(filePath), false);

  await handle.stop();
});

test("overlapping Markdown roots cannot interleave replacement chunks for one document", { timeout: 5000 }, async t => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "libravdb-overlapping-roots-"));
  const child = path.join(tempRoot, "notes");
  const file = path.join(child, "shared.md");
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  let firstWrite!: () => void;
  const writeReady = new Promise<void>(resolve => { firstWrite = resolve; });
  let bothScanned!: () => void;
  const scanReady = new Promise<void>(resolve => { bothScanned = resolve; });
  let scans = 0;
  class ObservedFs extends FakeFsApi {
    override async stat(filePath: string) {
      const result = await super.stat(filePath);
      if (++scans === 2) bothScanned();
      return result;
    }
  }
  const fsApi = new ObservedFs();
  await fsApi.mkdir(child);
  let stored = "";
  let writes = 0;
  const rpc = {
    async ingestMarkdownDocument(params: { text: string; mode: IngestMode }) {
      stored = params.mode === IngestMode.APPEND ? stored + params.text : params.text;
      if (++writes === 1) { firstWrite(); await blocked; }
      return { ok: true };
    },
    async deleteAuthoredDocument() { stored = ""; return { ok: true }; },
  };
  const handle = createMarkdownIngestionHandle({
    markdownIngestionEnabled: true,
    markdownIngestionRoots: [tempRoot, child],
    markdownIngestionSnapshotPath: snapshotPath(tempRoot),
    markdownIngestionDebounceMs: 0,
  }, async () => rpc as never, { warn() {}, error() {} }, fsApi as never);
  t.after(async () => {
    release();
    await handle.stop();
    await fsp.rm(tempRoot, { recursive: true, force: true });
  });
  await handle.start();
  await fsApi.writeFile(file, "prefix" + "x".repeat(6000) + "suffix", 1000);
  const callbacks = fsApi.callbacks.get(child)!;
  assert.equal(callbacks.length, 2, "both configured roots watch the shared directory");
  callbacks[0]!("change", "shared.md");
  await writeReady;
  const content = "prefix" + "y".repeat(6000) + "suffix";
  await fsApi.writeFile(file, content, 2000);
  callbacks[1]!("change", "shared.md");
  await scanReady;
  await yieldImmediate();
  release();
  await handle.stop();
  assert.ok(writes > 2, "the document requires multiple RPC chunks");
  assert.equal(stored.length, content.length, "old APPEND chunks must not corrupt the newer replacement");
  assert.equal(stored, content);
});

test("markdown ingestion always includes MEMORY.md by filename even under narrow include globs", async () => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "libravdb-memory-file-"));
  const filePath = path.join(tempRoot, "MEMORY.md");

  const rpc = new FakeRpcClient();
  const fsApi = new FakeFsApi();
  await fsApi.writeFile(
    filePath,
    [
      "# Memory",
      "This stock memory note has no tags but should still ingest.",
    ].join("\n"),
  );

  const handle = createMarkdownIngestionHandle(
    {
      markdownIngestionEnabled: true,
      markdownIngestionRoots: [tempRoot],
      markdownIngestionInclude: ["skills/*/*.md"],
      markdownIngestionDebounceMs: 0,
      markdownIngestionSnapshotPath: snapshotPath(tempRoot),
    },
    async () => rpc as never,
    console,
    fsApi as never,
  );

  await handle.start();

  assert.equal(rpc.calls.filter((call) => call.method === "ingest_markdown_document").length, 1);
  assert.equal(rpc.documents.get(filePath)?.sourceMeta.sourceKind, "generic");

  await handle.stop();
});

test("obsidian markdown ingestion accepts inline tags like #project", async () => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "libravdb-obsidian-inline-"));
  const filePath = path.join(tempRoot, "project-note.md");

  const rpc = new FakeRpcClient();
  const fsApi = new FakeFsApi();
  await fsApi.writeFile(
    filePath,
    [
      "# Vault",
      "This note mentions #project and should ingest.",
      "```ts",
      "const example = '#ignore-me';",
      "```",
    ].join("\n"),
  );

  const handle = createMarkdownIngestionHandle(
    {
      markdownIngestionEnabled: false,
      markdownIngestionObsidianEnabled: true,
      markdownIngestionObsidianRoots: [tempRoot],
      markdownIngestionObsidianDebounceMs: 0,
      markdownIngestionObsidianSnapshotPath: snapshotPath(tempRoot, "obsidian"),
    },
    async () => rpc as never,
    console,
    fsApi as never,
  );

  await handle.start();

  assert.equal(rpc.calls.filter((call) => call.method === "ingest_markdown_document").length, 1);
  assert.equal(rpc.documents.get(filePath)?.sourceMeta.sourceKind, "obsidian");

  await handle.stop();
});

test("obsidian markdown ingestion accepts CRLF frontmatter tags", async () => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "libravdb-obsidian-crlf-"));
  const filePath = path.join(tempRoot, "windows-note.md");

  const rpc = new FakeRpcClient();
  const fsApi = new FakeFsApi();
  await fsApi.writeFile(
    filePath,
    [
      "---",
      "tags: [openclaw]",
      "---",
      "",
      "# Vault",
      "This note uses CRLF frontmatter.",
    ].join("\r\n"),
  );

  const handle = createMarkdownIngestionHandle(
    {
      markdownIngestionEnabled: false,
      markdownIngestionObsidianEnabled: true,
      markdownIngestionObsidianRoots: [tempRoot],
      markdownIngestionObsidianDebounceMs: 0,
      markdownIngestionObsidianSnapshotPath: snapshotPath(tempRoot, "obsidian"),
    },
    async () => rpc as never,
    console,
    fsApi as never,
  );

  await handle.start();

  assert.equal(rpc.calls.filter((call) => call.method === "ingest_markdown_document").length, 1);
  assert.equal(rpc.documents.get(filePath)?.sourceMeta.sourceKind, "obsidian");

  await handle.stop();
});

test("obsidian markdown ingestion accepts tags in headings", async () => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "libravdb-obsidian-heading-tag-"));
  const filePath = path.join(tempRoot, "heading-tag.md");

  const rpc = new FakeRpcClient();
  const fsApi = new FakeFsApi();
  await fsApi.writeFile(
    filePath,
    [
      "# Project #openclaw",
      "This note only has an Obsidian tag in the heading.",
    ].join("\n"),
  );

  const handle = createMarkdownIngestionHandle(
    {
      markdownIngestionEnabled: false,
      markdownIngestionObsidianEnabled: true,
      markdownIngestionObsidianRoots: [tempRoot],
      markdownIngestionObsidianDebounceMs: 0,
      markdownIngestionObsidianSnapshotPath: snapshotPath(tempRoot, "obsidian"),
    },
    async () => rpc as never,
    console,
    fsApi as never,
  );

  await handle.start();

  assert.equal(rpc.calls.filter((call) => call.method === "ingest_markdown_document").length, 1);
  assert.equal(rpc.documents.get(filePath)?.sourceMeta.sourceKind, "obsidian");

  await handle.stop();
});

test("markdown ingestion stop waits for an in-flight startup scan", async () => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "libravdb-md-stop-"));
  const notePath = path.join(tempRoot, "slow.md");
  await fsp.writeFile(notePath, "# Slow note\n\nThis scan is intentionally held open.");

  let callStarted!: () => void;
  const callStartedPromise = new Promise<void>((resolve) => {
    callStarted = resolve;
  });
  let releaseCall!: () => void;
  const releaseCallPromise = new Promise<void>((resolve) => {
    releaseCall = resolve;
  });
  let rpcCompleted = false;

  const rpc = {
    async ingestMarkdownDocument(_params: unknown) {
      callStarted();
      await releaseCallPromise;
      rpcCompleted = true;
      return { ok: true };
    },
  };

  const handle = createMarkdownIngestionHandle(
    {
      markdownIngestionEnabled: true,
      markdownIngestionRoots: [tempRoot],
      markdownIngestionDebounceMs: 0,
      markdownIngestionSnapshotPath: snapshotPath(tempRoot),
    },
    async () => rpc as never,
    { error() {}, warn() {} },
  );

  const startPromise = handle.start();
  await callStartedPromise;

  let stopResolved = false;
  const stopPromise = handle.stop().then(() => {
    stopResolved = true;
  });

  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(stopResolved, false, "stop must wait for the in-flight scan before resolving");
  assert.equal(rpcCompleted, false, "the held RPC should still be in flight");

  releaseCall();
  await stopPromise;
  await startPromise;
  assert.equal(rpcCompleted, true);
});

test("markdown ingestion prunes excluded directories before recursion", async () => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "libravdb-md-prune-"));
  const docsDir = path.join(tempRoot, "docs");
  const nodeModulesDir = path.join(tempRoot, "node_modules", "pkg");
  const includedPath = path.join(docsDir, "guide.md");
  const excludedPath = path.join(nodeModulesDir, "README.md");

  const rpc = new FakeRpcClient();
  const fsApi = new FakeFsApi();
  await fsApi.mkdir(docsDir, { recursive: true });
  await fsApi.mkdir(nodeModulesDir, { recursive: true });
  await fsApi.writeFile(includedPath, "# Guide\n\nThis should ingest.");
  await fsApi.writeFile(excludedPath, "# Package\n\nThis should not even be walked.");

  const infoMessages: string[] = [];
  const handle = createMarkdownIngestionHandle(
    {
      markdownIngestionEnabled: true,
      markdownIngestionRoots: [tempRoot],
      markdownIngestionExclude: ["node_modules/**", "**/node_modules/**"],
      markdownIngestionDebounceMs: 0,
      markdownIngestionSnapshotPath: path.join(tempRoot, "snapshot.json"),
    },
    async () => rpc as never,
    { error() {}, warn() {}, info: (message: string) => infoMessages.push(message) },
    fsApi as never,
  );

  await handle.start();

  assert.equal(rpc.calls.filter((call) => call.method === "ingest_markdown_document").length, 1);
  assert.equal(rpc.documents.has(includedPath), true);
  assert.equal(rpc.documents.has(excludedPath), false);
  assert.equal([...fsApi.callbacks.keys()].some((watched) => watched.includes(`${path.sep}node_modules`)), false);
  assert.equal(infoMessages.some((message) => message.includes("prunedDirs=1")), true);

  await handle.stop();
});

for (const change of ["tenant", "endpoint"] as const) {
  test(`Markdown snapshots follow the ${change} destination and preserve earlier cleanup state`, async () => {
    const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "libravdb-snapshot-target-"));
    const filePath = path.join(tempRoot, "guide.md");
    const fsApi = new FakeFsApi();
    await fsApi.writeFile(filePath, "# Guide\nUnchanged content must reach the new destination.", 42);
    const base = {
      markdownIngestionEnabled: true,
      markdownIngestionRoots: [tempRoot],
      markdownIngestionSnapshotPath: snapshotPath(tempRoot),
      tenantId: "tenant-a",
      grpcEndpoint: "tcp:127.0.0.1:37421",
    };
    const changed = { ...base, ...(change === "tenant"
      ? { tenantId: "tenant-b" } : { grpcEndpoint: "tcp:127.0.0.1:37422" }) };
    const firstRpc = new FakeRpcClient();
    const secondRpc = new FakeRpcClient();
    const run = async (config: typeof base, rpc: FakeRpcClient) => {
      const handle = createMarkdownIngestionHandle(config, async () => rpc as never, { error() {}, warn() {} }, fsApi);
      try { await handle.start(); } finally { await handle.stop(); }
    };
    try {
      await run(base, firstRpc);
      await run(changed, secondRpc);
      assert.equal(secondRpc.documents.get(filePath)?.text, firstRpc.documents.get(filePath)?.text,
        "a checkpoint from another destination must not suppress upload");
      const callsBeforeRestart = secondRpc.calls.length;
      await run(changed, secondRpc);
      assert.equal(secondRpc.calls.length, callsBeforeRestart, "same-destination restart should reuse the checkpoint");
      await fsApi.rm(filePath);
      await run(base, firstRpc);
      assert.equal(firstRpc.documents.has(filePath), false, "switching back must retain the original destination's cleanup state");
      assert.equal(secondRpc.documents.has(filePath), true, "cleanup in the first destination must not affect the second");
      await run(changed, secondRpc);
      assert.equal(secondRpc.documents.has(filePath), false);
    } finally {
      await fsp.rm(tempRoot, { recursive: true, force: true });
    }
  });
}


test("legacy destination snapshots retry unverified files across partial migration and restart", async (t) => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "libravdb-snapshot-migrate-"));
  const files = ["good.md", "retry.md", "removed.md"].map((name) => path.join(tempRoot, name));
  const checkpoint = snapshotPath(tempRoot);
  const fsApi = new FakeFsApi();
  const rpc = new FakeRpcClient();
  const config = {
    markdownIngestionEnabled: true,
    markdownIngestionRoots: [tempRoot],
    markdownIngestionSnapshotPath: checkpoint,
    tenantId: "migration-tenant",
  };
  for (const file of files) await fsApi.writeFile(file, `# ${path.basename(file)}\nSaved content.`, 42);
  const run = async () => {
    const handle = createMarkdownIngestionHandle(config, async () => rpc as never, { error() {}, warn() {} }, fsApi);
    try { await handle.start(); } finally { await handle.stop(); }
  };
  try {
    await run();
    const legacy = JSON.parse(await fsp.readFile(checkpoint, "utf8"));
    delete legacy.destination;
    delete legacy.otherDestinations;
    legacy.version = 1;
    await fsp.writeFile(checkpoint, JSON.stringify(legacy));
    await fsApi.rm(files[2]!);
    const openReadStream = fsApi.openReadStream.bind(fsApi);
    const failedRead = t.mock.method(fsApi, "openReadStream", async (file: string) => {
      if (file === files[1]) throw Object.assign(new Error("temporary read failure"), { code: "EACCES" });
      return openReadStream(file);
    });
    const callsBeforeMigration = rpc.calls.length;
    await run();
    failedRead.mock.restore();
    const migrationCalls = rpc.calls.slice(callsBeforeMigration);
    assert.equal(migrationCalls.filter((call) => call.method === "ingest_markdown_document").length, 1,
      "legacy content hashes do not prove upload to the current destination");
    assert.equal(rpc.documents.has(files[2]!), false, "legacy cleanup history is retained");
    const callsBeforeRetry = rpc.calls.length;
    await run();
    const retryCalls = rpc.calls.slice(callsBeforeRetry);
    assert.equal(retryCalls.length, 1);
    assert.equal((retryCalls[0]!.params as { sourceDoc: string }).sourceDoc, files[1]);
    const callsBeforeVerifiedRestart = rpc.calls.length;
    await run();
    assert.equal(rpc.calls.length, callsBeforeVerifiedRestart);
  } finally {
    t.mock.restoreAll();
    await fsp.rm(tempRoot, { recursive: true, force: true });
  }
});

test("markdown ingestion persists snapshots across adapter restarts", async () => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "libravdb-md-snapshot-"));
  const filePath = path.join(tempRoot, "guide.md");
  const snapshotPath = path.join(tempRoot, "snapshot.json");
  await fsp.writeFile(filePath, "# Guide\n\nThis should ingest once across restarts.");

  const firstRpc = new FakeRpcClient();
  const firstHandle = createMarkdownIngestionHandle(
    {
      markdownIngestionEnabled: true,
      markdownIngestionRoots: [tempRoot],
      markdownIngestionDebounceMs: 0,
      markdownIngestionSnapshotPath: snapshotPath,
    },
    async () => firstRpc as never,
    { error() {}, warn() {}, info() {} },
  );

  await firstHandle.start();
  await firstHandle.stop();

  assert.equal(firstRpc.calls.filter((call) => call.method === "ingest_markdown_document").length, 1);
  assert.equal(JSON.parse(await fsp.readFile(snapshotPath, "utf8")).files[filePath].sourceDoc, filePath);

  const secondRpc = new FakeRpcClient();
  const infoMessages: string[] = [];
  const secondHandle = createMarkdownIngestionHandle(
    {
      markdownIngestionEnabled: true,
      markdownIngestionRoots: [tempRoot],
      markdownIngestionDebounceMs: 0,
      markdownIngestionSnapshotPath: snapshotPath,
    },
    async () => secondRpc as never,
    { error() {}, warn() {}, info: (message: string) => infoMessages.push(message) },
  );

  await secondHandle.start();

  assert.equal(secondRpc.calls.filter((call) => call.method === "ingest_markdown_document").length, 0);
  assert.equal(infoMessages.some((message) => message.includes("loaded 1 generic file snapshots")), true);
  assert.equal(infoMessages.some((message) => message.includes("unchanged=1")), true);

  await secondHandle.stop();
});

test("markdown ingestion startup processes newest files first in mtime mode", async () => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "libravdb-md-priority-"));
  const oldestPath = path.join(tempRoot, "old.md");
  const newestPath = path.join(tempRoot, "new.md");
  await fsp.writeFile(oldestPath, "# Old\n\noldest");
  await fsp.writeFile(newestPath, "# New\n\nnewest");
  const now = Date.now();
  await fsp.utimes(oldestPath, now / 1000, (now - 5000) / 1000);
  await fsp.utimes(newestPath, now / 1000, now / 1000);

  const rpc = new FakeRpcClient();
  const handle = createMarkdownIngestionHandle(
    {
      markdownIngestionEnabled: true,
      markdownIngestionRoots: [tempRoot],
      markdownIngestionDebounceMs: 0,
      markdownIngestionSnapshotPath: snapshotPath(tempRoot),
      markdownIngestionPriorityMode: "mtime",
    },
    async () => rpc as never,
    { error() {}, warn() {}, info() {} },
  );

  await handle.start();

  const ingestCalls = rpc.calls.filter((call) => call.method === "ingest_markdown_document");
  assert.equal(ingestCalls.length, 2);
  assert.equal((ingestCalls[0].params as { sourceDoc: string }).sourceDoc, newestPath);
  assert.equal((ingestCalls[1].params as { sourceDoc: string }).sourceDoc, oldestPath);

  await handle.stop();
});

test("markdown ingestion startup defers files exceeding per-file max token cap", async () => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "libravdb-md-budget-"));
  const smallPath = path.join(tempRoot, "small.md");
  const mediumPath = path.join(tempRoot, "medium.md");
  const oversizedPath = path.join(tempRoot, "oversized.md");
  await fsp.writeFile(smallPath, "# Small\n\nok");
  await fsp.writeFile(mediumPath, "# Medium\n\n" + "m".repeat(900));
  await fsp.writeFile(oversizedPath, "# Oversized\n\n" + "x".repeat(1200));

  const rpc = new FakeRpcClient();
  const handle = createMarkdownIngestionHandle(
    {
      markdownIngestionEnabled: true,
      markdownIngestionRoots: [tempRoot],
      markdownIngestionDebounceMs: 0,
      markdownIngestionSnapshotPath: snapshotPath(tempRoot),
      markdownIngestionPriorityMode: "fifo",
      markdownIngestionMaxTokensPerFile: 200,
    },
    async () => rpc as never,
    { error() {}, warn() {}, info() {} },
  );

  try {
    await handle.start();

    const ingested = rpc.calls
      .filter((call) => call.method === "ingest_markdown_document")
      .map((call) => (call.params as { sourceDoc: string }).sourceDoc);
    assert.equal(ingested.includes(smallPath), true);
    assert.equal(ingested.includes(mediumPath), false);
    assert.equal(ingested.includes(oversizedPath), false);
  } finally {
    await handle.stop();
  }
});

test("markdown ingestion retracts a cached document when it becomes oversized", async () => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "libravdb-md-oversized-retract-"));
  const filePath = path.join(tempRoot, "notes.md");

  const rpc = new FakeRpcClient();
  const fsApi = new FakeFsApi();
  await fsApi.writeFile(filePath, "# Notes\n\nsmall enough");
  const handle = createMarkdownIngestionHandle(
    {
      markdownIngestionEnabled: true,
      markdownIngestionRoots: [tempRoot],
      markdownIngestionDebounceMs: 0,
      markdownIngestionSnapshotPath: snapshotPath(tempRoot),
      markdownIngestionMaxTokensPerFile: 64,
    },
    async () => rpc as never,
    { error() {}, warn() {}, info() {} },
    fsApi as never,
  );

  try {
    await handle.start();
    assert.equal(rpc.documents.has(filePath), true, "first scan should ingest the small file");

    await fsApi.writeFile(filePath, "# Notes\n\n" + "x".repeat(2000));
    fsApi.callbacks.get(tempRoot)?.[0]?.("change", path.basename(filePath));
    await delay(25);

    assert.equal(rpc.documents.has(filePath), false, "oversized update should retract stale authored content");
    assert.equal(
      rpc.calls.some((call) => call.method === "delete_authored_document" && (call.params as { sourceDoc: string }).sourceDoc === filePath),
      true,
      "oversized cached file should issue a delete for its sourceDoc",
    );
  } finally {
    await handle.stop();
  }
});

test("markdown ingestion startup streams reads without fsApi.readFile dependency", async () => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "libravdb-md-stream-"));
  const filePath = path.join(tempRoot, "stream.md");

  const rpc = new FakeRpcClient();
  const fsBase = new FakeFsApi();
  await fsBase.writeFile(filePath, "# Stream\n\n" + "s".repeat(5000));

  const fsApi = {
    readdir: fsBase.readdir.bind(fsBase),
    stat: fsBase.stat.bind(fsBase),
    watch: fsBase.watch.bind(fsBase),
    openReadStream: fsBase.openReadStream.bind(fsBase),
    readFile: async (_file: string) => {
      throw new Error("readFile should not be called when streaming ingest is enabled");
    },
  };
  const handle = createMarkdownIngestionHandle(
    {
      markdownIngestionEnabled: true,
      markdownIngestionRoots: [tempRoot],
      markdownIngestionDebounceMs: 0,
      markdownIngestionSnapshotPath: snapshotPath(tempRoot),
    },
    async () => rpc as never,
    { error() {}, warn() {}, info() {} },
    fsApi as never,
  );

  try {
    await handle.start();
    assert.equal(rpc.calls.filter((call) => call.method === "ingest_markdown_document").length, 3);
  } finally {
    await handle.stop();
  }
});

test("backpressure resume cursor skips already-processed files on retry scan", async () => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "libravdb-md-resume-"));
  const newestPath = path.join(tempRoot, "03-newest.md");
  const middlePath = path.join(tempRoot, "02-middle.md");
  const oldestPath = path.join(tempRoot, "01-oldest.md");
  const now = Date.now();
  await fsp.writeFile(newestPath, "# Newest\n\nMost recently modified.");
  await fsp.writeFile(middlePath, "# Middle\n\nMiddle recency.");
  await fsp.writeFile(oldestPath, "# Oldest\n\nOldest file.");
  await fsp.utimes(newestPath, now / 1000, now / 1000);
  await fsp.utimes(middlePath, now / 1000, (now - 2000) / 1000);
  await fsp.utimes(oldestPath, now / 1000, (now - 4000) / 1000);

  let ingestCallCount = 0;
  const rpc = new FakeRpcClient();
  rpc.feedbackSupplier = (_sourceDoc: string, _callIndex: number) => {
    ingestCallCount++;
    if (ingestCallCount === 1) {
      return { acceptMore: false, retryAfterMs: 50 };
    }
    return { acceptMore: true, retryAfterMs: 0 };
  };

  const handle = createMarkdownIngestionHandle(
    {
      markdownIngestionEnabled: true,
      markdownIngestionRoots: [tempRoot],
      markdownIngestionDebounceMs: 0,
      markdownIngestionSnapshotPath: snapshotPath(tempRoot),
      markdownIngestionPriorityMode: "mtime",
    },
    async () => rpc as never,
    { error() {}, warn() {}, info() {} },
  );

  try {
    await handle.start();

    const firstPassCalls = rpc.calls.filter((call) => call.method === "ingest_markdown_document");
    assert.equal(firstPassCalls.length, 1, "first scan should ingest only one file before backpressure");
    // With mtime sort, the newest file is first
    assert.equal(
      (firstPassCalls[0].params as { sourceDoc: string }).sourceDoc,
      newestPath,
      "first ingested file should be the newest file",
    );

    await delay(200);

    const allIngestCalls = rpc.calls.filter((call) => call.method === "ingest_markdown_document");
    assert.equal(allIngestCalls.length, 3, "resume scan should ingest remaining files");
    const ingestedPaths = allIngestCalls.map((call) => (call.params as { sourceDoc: string }).sourceDoc);
    assert.equal(ingestedPaths.filter((p) => p === newestPath).length, 1, "newest file ingested exactly once");
    assert.equal(ingestedPaths.includes(middlePath), true, "middle file should be ingested on resume");
    assert.equal(ingestedPaths.includes(oldestPath), true, "oldest file should be ingested on resume");
  } finally {
    await handle.stop();
  }
});

test("markdown ingestion preserves daemon retry delays across the active scan", async () => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "libravdb-md-backpressure-delay-"));
  const rpc = new FakeRpcClient();
  const fsApi = new FakeFsApi();
  await fsApi.writeFile(path.join(tempRoot, "first.md"), "First file", 2);
  await fsApi.writeFile(path.join(tempRoot, "second.md"), "Second file", 1);
  rpc.feedbackSupplier = (_sourceDoc, callIndex) => ({ acceptMore: callIndex > 0, retryAfterMs: 100 });
  const handle = createMarkdownIngestionHandle(
    {
      markdownIngestionEnabled: true,
      markdownIngestionRoots: [tempRoot],
      markdownIngestionDebounceMs: 0,
      markdownIngestionSnapshotPath: snapshotPath(tempRoot),
    },
    async () => rpc as never,
    { error() {}, warn() {}, info() {} },
    fsApi as never,
  );

  try {
    await handle.start();
    assert.equal(rpc.documents.size, 1);
    await delay(25);
    assert.equal(rpc.documents.size, 1, "the daemon's retry delay must survive scheduling inside a scan");
    await delay(150);
    assert.equal(rpc.documents.size, 2);
  } finally {
    await handle.stop();
    await fsp.rm(tempRoot, { recursive: true, force: true });
  }
});

test("markdown ingestion probes again after WAL pressure instead of preserving stale feedback forever", async () => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "libravdb-md-wal-resume-"));
  const rpc = new FakeRpcClient();
  const fsApi = new FakeFsApi();
  await fsApi.writeFile(path.join(tempRoot, "first.md"), "First file", 2);
  await fsApi.writeFile(path.join(tempRoot, "second.md"), "Second file", 1);
  rpc.feedbackSupplier = (_sourceDoc, callIndex) => ({
    acceptMore: true,
    walDepth: callIndex === 0 ? 90 : 0,
    walCapacity: 100,
  });
  const handle = createMarkdownIngestionHandle(
    {
      markdownIngestionEnabled: true,
      markdownIngestionRoots: [tempRoot],
      markdownIngestionDebounceMs: 0,
      markdownIngestionSnapshotPath: snapshotPath(tempRoot),
    },
    async () => rpc as never,
    { error() {}, warn() {}, info() {} },
    fsApi as never,
  );

  try {
    await handle.start();
    assert.equal(rpc.documents.size, 1);
    await handle.refresh();
    assert.equal(rpc.documents.size, 2, "a fresh scan must probe the daemon after the WAL drains");
  } finally {
    await handle.stop();
    await fsp.rm(tempRoot, { recursive: true, force: true });
  }
});

test("resume cursor invalidates when target file is deleted during pause", async () => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "libravdb-md-resume-deleted-"));
  const firstPath = path.join(tempRoot, "first.md");
  const secondPath = path.join(tempRoot, "second.md");
  const now = Date.now();

  const rpc = new FakeRpcClient();
  const fsApi = new FakeFsApi();
  let ingestCount = 0;
  rpc.feedbackSupplier = (_sourceDoc: string, _callIndex: number) => {
    ingestCount++;
    if (ingestCount === 1) {
      return { acceptMore: false, retryAfterMs: 5000 };
    }
    return { acceptMore: true, retryAfterMs: 0 };
  };

  await fsApi.writeFile(firstPath, "# First\n\nFirst file.");
  await fsApi.writeFile(secondPath, "# Second\n\nSecond file.");
  await fsApi.utimes(firstPath, now / 1000, now / 1000);
  await fsApi.utimes(secondPath, now / 1000, (now - 2000) / 1000);

  const handle = createMarkdownIngestionHandle(
    {
      markdownIngestionEnabled: true,
      markdownIngestionRoots: [tempRoot],
      markdownIngestionDebounceMs: 0,
      markdownIngestionSnapshotPath: snapshotPath(tempRoot),
      markdownIngestionPriorityMode: "mtime",
    },
    async () => rpc as never,
    { error() {}, warn() {}, info() {} },
    fsApi as never,
  );

  try {
    await handle.start();

    const afterFirstPass = rpc.calls.filter((call) => call.method === "ingest_markdown_document");
    assert.equal(afterFirstPass.length, 1, "first file should be ingested before backpressure");
    assert.equal(
      (afterFirstPass[0].params as { sourceDoc: string }).sourceDoc,
      firstPath,
      "first ingested file is the newest file",
    );

    await fsApi.rm(secondPath);
    await handle.refresh();

    const allCalls = rpc.calls;
    const ingestCalls = allCalls.filter((call) => call.method === "ingest_markdown_document");
    const deleteCalls = allCalls.filter((call) => call.method === "delete_authored_document");
    assert.equal(ingestCalls.length, 1, "no additional ingest calls after resume with deleted cursor target");
    assert.equal(deleteCalls.length, 1, "deleted cursor target should produce a delete call");
  } finally {
    await handle.stop();
  }
});

test("watcher-triggered scan resets resume cursor for full re-scan", async () => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "libravdb-md-watcher-reset-"));
  const firstPath = path.join(tempRoot, "first.md");
  const secondPath = path.join(tempRoot, "second.md");
  const now = Date.now();

  const rpc = new FakeRpcClient();
  const fsApi = new FakeFsApi();
  let ingestCount = 0;
  rpc.feedbackSupplier = (_sourceDoc: string, _callIndex: number) => {
    ingestCount++;
    if (ingestCount === 1) {
      return { acceptMore: false, retryAfterMs: 5000 };
    }
    return { acceptMore: true, retryAfterMs: 0 };
  };

  await fsApi.writeFile(firstPath, "# First\n\nOriginal content.");
  await fsApi.writeFile(secondPath, "# Second\n\nSecond file.");
  await fsApi.utimes(firstPath, now / 1000, now / 1000);
  await fsApi.utimes(secondPath, now / 1000, (now - 2000) / 1000);

  const handle = createMarkdownIngestionHandle(
    {
      markdownIngestionEnabled: true,
      markdownIngestionRoots: [tempRoot],
      markdownIngestionDebounceMs: 0,
      markdownIngestionSnapshotPath: snapshotPath(tempRoot),
      markdownIngestionPriorityMode: "mtime",
    },
    async () => rpc as never,
    { error() {}, warn() {}, info() {} },
    fsApi as never,
  );

  try {
    await handle.start();

    // First scan: newest file (firstPath) ingested, backpressure fires, cursor = secondPath
    const afterFirstPass = rpc.calls.filter((call) => call.method === "ingest_markdown_document");
    assert.equal(afterFirstPass.length, 1, "first file ingested before backpressure");
    assert.equal(
      (afterFirstPass[0].params as { sourceDoc: string }).sourceDoc,
      firstPath,
      "first ingested file is the newest file",
    );

    // Modify secondPath to trigger a watcher event; watcher clears cursor + timer
    await fsApi.writeFile(secondPath, "# Second\n\nModified to trigger watcher.");
    fsApi.callbacks.get(tempRoot)?.[0]?.("change", path.basename(secondPath));
    await delay(50);

    // Watcher-triggered full scan: firstPath unchanged (skip), secondPath changed → ingest
    const allIngestCalls = rpc.calls.filter((call) => call.method === "ingest_markdown_document");
    assert.equal(allIngestCalls.length, 2, "watcher-triggered scan does full re-scan from top");
  } finally {
    await handle.stop();
  }
});

test("ingest feedback interface stores all 8 daemon fields without dropping any", async () => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "libravdb-md-feedback-"));
  const filePath = path.join(tempRoot, "single.md");
  await fsp.writeFile(filePath, "# Single\n\nOne file to test full feedback passthrough.");

  const rpc = new FakeRpcClient();
  rpc.feedbackSupplier = () => ({
    queueDepth: 42,
    queueCapacity: 100,
    acceptMore: true,
    retryAfterMs: 0,
    processingTimeUs: 1234,
    nodesAccepted: 5,
    nodesRejected: 2,
    tokensIngested: 3200,
  });

  const handle = createMarkdownIngestionHandle(
    {
      markdownIngestionEnabled: true,
      markdownIngestionRoots: [tempRoot],
      markdownIngestionDebounceMs: 0,
      markdownIngestionSnapshotPath: snapshotPath(tempRoot),
    },
    async () => rpc as never,
    { error() {}, warn() {}, info() {} },
  );

  try {
    await handle.start();

    const ingestCalls = rpc.calls.filter((call) => call.method === "ingest_markdown_document");
    assert.equal(ingestCalls.length, 1, "file should be ingested with full feedback present");
    const callParams = ingestCalls[0].params as { sourceDoc: string };
    assert.equal(callParams.sourceDoc, filePath, "correct file ingested");
  } finally {
    await handle.stop();
  }
});

test("REPLACE and APPEND ingest modes are unaffected by feedback interface changes", async () => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "libravdb-md-ordinal-"));
  const filePath = path.join(tempRoot, "append-guard.md");
  await fsp.writeFile(filePath, "# Large\n\n" + "L".repeat(40000));

  const rpc = new FakeRpcClient();
  rpc.feedbackSupplier = () => ({
    queueDepth: 5,
    queueCapacity: 50,
    acceptMore: true,
    retryAfterMs: 0,
    processingTimeUs: 900,
    nodesAccepted: 3,
    nodesRejected: 0,
    tokensIngested: 1000,
  });

  const handle = createMarkdownIngestionHandle(
    {
      markdownIngestionEnabled: true,
      markdownIngestionRoots: [tempRoot],
      markdownIngestionDebounceMs: 0,
      markdownIngestionSnapshotPath: snapshotPath(tempRoot),
    },
    async () => rpc as never,
    { error() {}, warn() {}, info() {} },
  );

  try {
    await handle.start();

    const ingestCalls = rpc.calls.filter((call) => call.method === "ingest_markdown_document");
    assert.equal(ingestCalls.length, 20, "large file should be split into multiple chunks");
    assert.equal(
      (ingestCalls[0].params as { mode: number }).mode,
      0,
      "first chunk should use REPLACE mode",
    );
    assert.equal(
      (ingestCalls[1].params as { mode: number }).mode,
      1,
      "second chunk should use APPEND mode",
    );
  } finally {
    await handle.stop();
  }
});

test("markdown ingestion default-excludes dependency and build directories", async () => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "libravdb-md-default-exclude-"));
  const keepPath = path.join(tempRoot, "docs", "guide.md");
  const nodeModulesPath = path.join(tempRoot, "node_modules", "pkg", "CHANGELOG.md");
  const gitPath = path.join(tempRoot, ".git", "README.md");
  const distPath = path.join(tempRoot, "dist", "README.md");
  const nestedNodeModulesPath = path.join(tempRoot, "packages", "app", "node_modules", "pkg", "README.md");
  const nestedBuildPath = path.join(tempRoot, "packages", "app", "build", "README.md");

  const rpc = new FakeRpcClient();
  const fsApi = new FakeFsApi();
  await fsApi.mkdir(path.dirname(keepPath), { recursive: true });
  await fsApi.mkdir(path.dirname(nodeModulesPath), { recursive: true });
  await fsApi.mkdir(path.dirname(gitPath), { recursive: true });
  await fsApi.mkdir(path.dirname(distPath), { recursive: true });
  await fsApi.mkdir(path.dirname(nestedNodeModulesPath), { recursive: true });
  await fsApi.mkdir(path.dirname(nestedBuildPath), { recursive: true });
  await fsApi.writeFile(keepPath, "# Keep\n\nUser-authored doc.");
  await fsApi.writeFile(nodeModulesPath, "# Changelog\n\nDependency docs.");
  await fsApi.writeFile(gitPath, "# Git internals\n\nVCS docs.");
  await fsApi.writeFile(distPath, "# Build output\n\nBuild artifact.");
  await fsApi.writeFile(nestedNodeModulesPath, "# Nested deps\n\nShould not ingest.");
  await fsApi.writeFile(nestedBuildPath, "# Nested build\n\nShould not ingest.");

  const handle = createMarkdownIngestionHandle(
    {
      markdownIngestionEnabled: true,
      markdownIngestionRoots: [tempRoot],
      markdownIngestionDebounceMs: 0,
    },
    async () => rpc as never,
    console,
    fsApi as never,
  );

  await handle.start();

  assert.equal(rpc.calls.filter((call) => call.method === "ingest_markdown_document").length, 1);
  assert.equal(rpc.documents.has(keepPath), true);
  assert.equal(rpc.documents.has(nodeModulesPath), false);
  assert.equal(rpc.documents.has(gitPath), false);
  assert.equal(rpc.documents.has(distPath), false);
  assert.equal(rpc.documents.has(nestedNodeModulesPath), false);
  assert.equal(rpc.documents.has(nestedBuildPath), false);

  await handle.stop();
});

// ---------------------------------------------------------------------------
// Hardening: a root whose directory enumeration never returns must not block
// startup forever, and transient read/stat failures must never delete
// documents from the daemon. Motivated by a production incident where iCloud
// Drive enumeration blocked ~20s per call in an uninterruptible syscall
// (missing file-provider consent), libuv retried on EINTR indefinitely,
// gateway readiness never completed, and the cron scheduler was down for 48h.
// ---------------------------------------------------------------------------

class HangingReaddirFsApi extends FakeFsApi {
  constructor(private readonly hangPrefix: string) { super(); }
  readdirAttempts = 0;
  hangEnabled = true;
  override async readdir(dir: string): Promise<FsDirentLike[]> {
    const abs = path.resolve(dir);
    const prefix = path.resolve(this.hangPrefix);
    if (this.hangEnabled && (abs === prefix || abs.startsWith(prefix + path.sep))) {
      this.readdirAttempts += 1;
      return new Promise(() => {}); // blocks forever, like an uninterruptible open
    }
    return super.readdir(dir);
  }
}

test("a root whose walk never completes is quarantined instead of blocking start()", async () => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "libravdb-markdown-quarantine-"));
  const hungRoot = path.join(tempRoot, "hung");
  const goodRoot = path.join(tempRoot, "good");
  const rpc = new FakeRpcClient();
  const fsApi = new HangingReaddirFsApi(hungRoot);
  await fsApi.mkdir(hungRoot);
  await fsApi.mkdir(goodRoot);
  await fsApi.writeFile(path.join(goodRoot, "note.md"), "# healthy root\n", 1000);

  const seededPath = path.join(hungRoot, "seeded.md");
  await fsApi.writeFile(seededPath, "# seeded before the hang\n", 500);

  const errors: string[] = [];
  const makeHandle = () => createMarkdownIngestionHandle(
    {
      markdownIngestionEnabled: true,
      markdownIngestionRoots: [hungRoot, goodRoot],
      markdownIngestionSnapshotPath: snapshotPath(tempRoot),
      markdownIngestionWalkTimeoutMs: 200,
    },
    async () => rpc as never,
    { error: (m: string) => errors.push(m), warn: () => {}, info: () => {} } as never,
    fsApi as never,
  );

  // Phase 1: healthy. The soon-to-hang root ingests a document, so the
  // no-deletion assertion below has something real to protect.
  fsApi.hangEnabled = false;
  const warmup = makeHandle();
  await warmup.start();
  assert.ok(rpc.documents.has(path.resolve(seededPath)), "seed ingest failed");
  await warmup.stop();

  // Phase 2: the same root now hangs, like a restart into broken consent.
  fsApi.hangEnabled = true;
  const handle = makeHandle();
  const startedAt = Date.now();
  await handle.start();
  const elapsed = Date.now() - startedAt;

  // start() returned despite the hung root, and well under the hang horizon.
  assert.ok(elapsed < 5_000, `start() took ${elapsed}ms; the hung root blocked it`);
  // The healthy root was still ingested.
  assert.ok(
    rpc.calls.some((c) => c.method === "ingest_markdown_document"),
    "healthy root was not ingested",
  );
  // Nothing was deleted: a partial walk must never feed the prune pass. The
  // seeded document under the hung root is the concrete thing at stake.
  assert.equal(
    rpc.calls.filter((c) => c.method === "delete_authored_document").length,
    0,
    "quarantined scan deleted documents",
  );
  assert.ok(
    rpc.documents.has(path.resolve(seededPath)),
    "the document seeded under the hung root was lost",
  );
  assert.ok(
    errors.some((m) => m.includes("quarantined")),
    "quarantine was not reported at error level",
  );

  // The quarantine holds: another refresh does not touch the hung root again.
  const attemptsAfterStart = fsApi.readdirAttempts;
  assert.equal(attemptsAfterStart, 1, "expected exactly one enumeration attempt on the hung root");
  await handle.refresh();
  assert.equal(fsApi.readdirAttempts, attemptsAfterStart, "quarantined root was re-enumerated");

  await handle.stop();
});

class FailingReadFsApi extends FakeFsApi {
  failReadsFor = new Set<string>();
  failReadsEnoentFor = new Set<string>();
  failStatsFor = new Set<string>();
  override async openReadStream(filePath: string) {
    if (this.failReadsFor.has(path.resolve(filePath))) {
      throw Object.assign(new Error(`EPERM: operation not permitted, open '${filePath}'`), { code: "EPERM" });
    }
    if (this.failReadsEnoentFor.has(path.resolve(filePath))) {
      throw Object.assign(new Error(`ENOENT: no such file or directory, open '${filePath}'`), { code: "ENOENT" });
    }
    return super.openReadStream(filePath);
  }
  override async stat(filePath: string) {
    if (this.failStatsFor.has(path.resolve(filePath))) {
      throw Object.assign(new Error(`EINTR: interrupted system call, stat '${filePath}'`), { code: "EINTR" });
    }
    return super.stat(filePath);
  }
}

test("a transient read failure keeps the document; only ENOENT deletes it", async () => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "libravdb-markdown-readerr-"));
  const root = path.join(tempRoot, "docs");
  const notePath = path.join(root, "note.md");
  const rpc = new FakeRpcClient();
  const fsApi = new FailingReadFsApi();
  await fsApi.mkdir(root);
  await fsApi.writeFile(notePath, "# v1\n", 1000);

  const warns: string[] = [];
  const handle = createMarkdownIngestionHandle(
    {
      markdownIngestionEnabled: true,
      markdownIngestionRoots: [root],
      markdownIngestionSnapshotPath: snapshotPath(tempRoot),
    },
    async () => rpc as never,
    { error: () => {}, warn: (m: string) => warns.push(m), info: () => {} } as never,
    fsApi as never,
  );
  await handle.start();
  assert.ok(rpc.documents.has(path.resolve(notePath)), "initial ingest failed");

  // The file changes but reading it now fails with EPERM: the document must
  // survive. The old behavior deleted it on any read failure.
  await fsApi.writeFile(notePath, "# v2\n", 2000);
  fsApi.failReadsFor.add(path.resolve(notePath));
  await handle.refresh();
  assert.equal(
    rpc.calls.filter((c) => c.method === "delete_authored_document").length,
    0,
    "a transient read failure deleted the document",
  );
  assert.ok(rpc.documents.has(path.resolve(notePath)), "document lost after read failure");
  // The original failure detail must survive to the log: errno text is how the
  // production incident behind this change was diagnosed.
  assert.ok(
    warns.some((m) => m.includes("EPERM")),
    `expected a warning carrying the EPERM detail, got: ${JSON.stringify(warns)}`,
  );

  // Reading heals: the changed content is ingested on the next scan.
  fsApi.failReadsFor.clear();
  await handle.refresh();
  assert.ok(
    rpc.documents.get(path.resolve(notePath))?.text.includes("v2"),
    "healed file was not re-ingested",
  );

  // Control 1: ENOENT surfaced by the READ itself (file vanishes between stat
  // and open) retires the document through safeReadFileStreamed's own branch.
  await fsApi.writeFile(notePath, "# v3\n", 3000);
  fsApi.failReadsEnoentFor.add(path.resolve(notePath));
  await handle.refresh();
  assert.ok(
    !rpc.documents.has(path.resolve(notePath)),
    "an ENOENT read no longer retires the document",
  );
  await fsApi.rm(notePath);
  fsApi.failReadsEnoentFor.clear();
  await handle.refresh();
  assert.equal(
    rpc.calls.filter((c) => c.method === "delete_authored_document").length,
    1,
    "a document retired during a complete scan was deleted twice by the next prune pass",
  );

  // Control 2: genuine deletion from disk still retires via the prune pass.
  await fsApi.writeFile(notePath, "# v4\n", 4000);
  await handle.refresh();
  assert.ok(rpc.documents.has(path.resolve(notePath)), "re-ingest before prune control failed");
  await fsApi.rm(notePath);
  await handle.refresh();
  assert.ok(!rpc.documents.has(path.resolve(notePath)), "ENOENT no longer deletes");

  await handle.stop();
});

test("a transient stat failure protects the file from the prune pass", async () => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "libravdb-markdown-staterr-"));
  const root = path.join(tempRoot, "docs");
  const aPath = path.join(root, "a.md");
  const bPath = path.join(root, "b.md");
  const rpc = new FakeRpcClient();
  const fsApi = new FailingReadFsApi();
  await fsApi.mkdir(root);
  await fsApi.writeFile(aPath, "# a\n", 1000);
  await fsApi.writeFile(bPath, "# b\n", 1000);

  const warns: string[] = [];
  const handle = createMarkdownIngestionHandle(
    {
      markdownIngestionEnabled: true,
      markdownIngestionRoots: [root],
      markdownIngestionSnapshotPath: snapshotPath(tempRoot),
    },
    async () => rpc as never,
    { error: () => {}, warn: (m: string) => warns.push(m), info: () => {} } as never,
    fsApi as never,
  );
  await handle.start();
  assert.ok(rpc.documents.has(path.resolve(aPath)) && rpc.documents.has(path.resolve(bPath)));

  // a.md still exists but stat fails transiently (EINTR). The old walk left it
  // out of the current-files set, so the prune pass deleted its document.
  fsApi.failStatsFor.add(path.resolve(aPath));
  await handle.refresh();
  assert.ok(
    rpc.documents.has(path.resolve(aPath)),
    "a transiently unstattable file was pruned from the daemon",
  );
  assert.ok(
    warns.some((m) => m.includes("EINTR")),
    `expected a warning carrying the EINTR detail, got: ${JSON.stringify(warns)}`,
  );

  await handle.stop();
});

class SlowButProgressingFsApi extends FakeFsApi {
  constructor(private readonly delayMs: number) { super(); }
  override async stat(filePath: string) {
    await delay(this.delayMs);
    return super.stat(filePath);
  }
}

test("a root slower than the walk timeout is NOT quarantined while it keeps completing work", async () => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "libravdb-markdown-slow-"));
  const root = path.join(tempRoot, "slow");
  const rpc = new FakeRpcClient();
  // Each stat takes 60ms against a 400ms stall window, so no single step comes
  // close to stalling even on a loaded runner, while the whole walk (10 files,
  // ~360ms) still has to outlive a naive total-elapsed cap set at the same
  // value. That is the distinction under test.
  const fsApi = new SlowButProgressingFsApi(60);
  await fsApi.mkdir(root);
  for (let i = 0; i < 10; i += 1) {
    await fsApi.writeFile(path.join(root, `note-${i}.md`), `# note ${i}\n`, 1000 + i);
  }

  const errors: string[] = [];
  const handle = createMarkdownIngestionHandle(
    {
      markdownIngestionEnabled: true,
      markdownIngestionRoots: [root],
      markdownIngestionSnapshotPath: snapshotPath(tempRoot),
      markdownIngestionWalkTimeoutMs: 400,
    },
    async () => rpc as never,
    { error: (m: string) => errors.push(m), warn: () => {}, info: () => {} } as never,
    fsApi as never,
  );

  await handle.start();

  // The walk outlived the timeout but never stalled, so the
  // root must be fully ingested and never quarantined. A total-elapsed cap
  // would have quarantined it here.
  assert.deepEqual(errors, [], `slow-but-healthy root was quarantined: ${errors.join(" | ")}`);
  assert.equal(
    rpc.documents.size,
    10,
    `expected all 10 files ingested, got ${rpc.documents.size}`,
  );

  await handle.stop();
});

class FailingReaddirFsApi extends FakeFsApi {
  failReaddirFor = new Set<string>();
  override async readdir(dir: string): Promise<FsDirentLike[]> {
    if (this.failReaddirFor.has(path.resolve(dir))) {
      throw Object.assign(new Error(`EPERM: operation not permitted, scandir '${dir}'`), { code: "EPERM" });
    }
    return super.readdir(dir);
  }
}

test("a directory we cannot enumerate does not prune the documents hidden behind it", async () => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "libravdb-markdown-readdirerr-"));
  const root = path.join(tempRoot, "docs");
  const subDir = path.join(root, "sub");
  const topPath = path.join(root, "top.md");
  const hiddenPath = path.join(subDir, "hidden.md");
  const rpc = new FakeRpcClient();
  const fsApi = new FailingReaddirFsApi();
  await fsApi.mkdir(root);
  await fsApi.mkdir(subDir);
  await fsApi.writeFile(topPath, "# top\n", 1000);
  await fsApi.writeFile(hiddenPath, "# hidden\n", 1000);

  const handle = createMarkdownIngestionHandle(
    {
      markdownIngestionEnabled: true,
      markdownIngestionRoots: [root],
      markdownIngestionSnapshotPath: snapshotPath(tempRoot),
      markdownIngestionMaxTokensPerFile: 100,
    },
    async () => rpc as never,
    { error: () => {}, warn: () => {}, info: () => {} } as never,
    fsApi as never,
  );
  await handle.start();
  assert.ok(rpc.documents.has(path.resolve(hiddenPath)), "initial ingest of nested file failed");

  // The subdirectory becomes unreadable (EPERM). Its file is now invisible to
  // the walk — but invisible is not deleted, so its document must survive.
  fsApi.failReaddirFor.add(path.resolve(subDir));
  await handle.refresh();
  assert.ok(
    rpc.documents.has(path.resolve(hiddenPath)),
    "a document behind an unreadable directory was pruned",
  );
  assert.ok(rpc.documents.has(path.resolve(topPath)), "visible sibling was lost");

  // A file discovered only during a partial walk must still be tracked, or a
  // later complete scan cannot prune it when it is deleted.
  const lateFile = path.join(root, "late.md");
  await fsApi.writeFile(lateFile, "# late\n", 2000);
  await handle.refresh(); // still partial: subDir remains unreadable
  assert.ok(rpc.documents.has(path.resolve(lateFile)), "late file was not ingested");
  fsApi.failReaddirFor.clear();
  await fsApi.rm(lateFile);
  await handle.refresh(); // complete walk now
  assert.ok(
    !rpc.documents.has(path.resolve(lateFile)),
    "a file first seen during a partial walk was never tracked, so its deletion was missed",
  );

  // A file whose document is retired DURING a partial walk, while the file
  // itself stays present, must not be re-tracked: the next complete scan would
  // then delete an already-deleted document. The oversize path is the clean
  // way to retire a document without the file leaving the walk.
  const grower = path.join(root, "grower.md");
  const countDeletes = () => rpc.calls.filter(
    (c) => c.method === "delete_authored_document"
      && (c.params as { sourceDoc: string }).sourceDoc === path.resolve(grower),
  ).length;
  await fsApi.writeFile(grower, "# small\n", 3000);
  fsApi.failReaddirFor.add(path.resolve(subDir));
  await handle.refresh();
  assert.ok(rpc.documents.has(path.resolve(grower)), "grower was not ingested while small");

  // Still a partial walk. The file is present in the walk but now exceeds the
  // per-file cap, so its document is retired.
  await fsApi.writeFile(grower, `# big\n${"x".repeat(4000)}\n`, 4000);
  await handle.refresh();
  assert.ok(!rpc.documents.has(path.resolve(grower)), "oversized document was not retired");
  const deletesAfterRetire = countDeletes();
  assert.equal(deletesAfterRetire, 1, "expected exactly one retire for the oversized file");

  // Now the file leaves for real and a COMPLETE walk runs. Its document is
  // already gone, so nothing further should be deleted for it.
  await fsApi.rm(grower);
  fsApi.failReaddirFor.clear();
  await handle.refresh();
  assert.equal(
    countDeletes(),
    deletesAfterRetire,
    "an already-retired document was deleted a second time by the prune pass",
  );

  // Control: an ENOENT from readdir itself (the directory is gone, not
  // unreadable) is real absence, so its files are pruned normally.
  fsApi.failReaddirFor.clear();
  await fsApi.rmdir(subDir);
  await handle.refresh();
  assert.ok(
    !rpc.documents.has(path.resolve(hiddenPath)),
    "files under a genuinely removed directory were not pruned",
  );

  await handle.stop();
});

test("an obsidian note that stops qualifying is retired without being re-tracked", async () => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "libravdb-markdown-obsidian-retire-"));
  const root = path.join(tempRoot, "vault");
  const subDir = path.join(root, "sub");
  const notePath = path.join(root, "note.md");
  const rpc = new FakeRpcClient();
  const fsApi = new FailingReaddirFsApi();
  await fsApi.mkdir(root);
  await fsApi.mkdir(subDir);
  await fsApi.writeFile(path.join(subDir, "keep.md"), "#project keep\n", 1000);
  await fsApi.writeFile(notePath, "#project a tagged note\n", 1000);

  const handle = createMarkdownIngestionHandle(
    {
      markdownIngestionObsidianEnabled: true,
      markdownIngestionObsidianRoots: [root],
      markdownIngestionObsidianSnapshotPath: snapshotPath(tempRoot, "obsidian"),
    },
    async () => rpc as never,
    { error: () => {}, warn: () => {}, info: () => {} } as never,
    fsApi as never,
  );
  await handle.start();
  assert.ok(rpc.documents.has(path.resolve(notePath)), "tagged note was not ingested");

  const countDeletes = () => rpc.calls.filter(
    (c) => c.method === "delete_authored_document"
      && (c.params as { sourceDoc: string }).sourceDoc === path.resolve(notePath),
  ).length;

  // Partial walk: the note loses its tag, so it stops qualifying and its
  // document is retired. This path returns "skipped", not "deleted" — the
  // reason retirement is recorded at the deletion site rather than inferred
  // from the result at the call site.
  fsApi.failReaddirFor.add(path.resolve(subDir));
  await fsApi.writeFile(notePath, "just prose now, no tag\n", 2000);
  await handle.refresh();
  assert.ok(!rpc.documents.has(path.resolve(notePath)), "untagged note was not retired");
  assert.equal(countDeletes(), 1, "expected exactly one retire");

  // The file then leaves and a complete walk runs: nothing more to delete.
  await fsApi.rm(notePath);
  fsApi.failReaddirFor.clear();
  await handle.refresh();
  assert.equal(
    countDeletes(),
    1,
    "a document retired by obsidian filtering was deleted again by the prune pass",
  );

  await handle.stop();
});

for (const failFirst of [false, true]) {
test(`overlapping root snapshots retain documents after restart (first rename fails: ${failFirst})`, async (t) => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "libravdb-snapshot-order-"));
  const roots = [path.join(tempRoot, "a"), path.join(tempRoot, "b")];
  const files = roots.map((root) => path.join(root, "note.md"));
  const checkpoint = snapshotPath(tempRoot);
  const fsApi = new FakeFsApi();
  const rpc = new FakeRpcClient();
  for (const root of roots) await fsApi.mkdir(root);
  const config = {
    markdownIngestionEnabled: true,
    markdownIngestionRoots: roots,
    markdownIngestionDebounceMs: 0,
    markdownIngestionSnapshotPath: checkpoint,
  };
  const logger = { error() {}, warn() {} };
  const handle = createMarkdownIngestionHandle(config, async () => rpc as never, logger, fsApi);
  let releaseFirst!: () => void;
  const firstBlocked = new Promise<void>((resolve) => { releaseFirst = resolve; });
  let firstStarted!: () => void;
  const firstStartedPromise = new Promise<void>((resolve) => { firstStarted = resolve; });
  let secondIngested!: () => void;
  const secondIngestedPromise = new Promise<void>((resolve) => { secondIngested = resolve; });
  let savedSnapshot: string | undefined;
  const temporarySnapshots = new Map<string, string>();
  let renameCount = 0;
  // Model independently delayed atomic renames without relying on disk timing.
  const readFile = fsp.readFile.bind(fsp);
  const writeFile = fsp.writeFile.bind(fsp);
  const rename = fsp.rename.bind(fsp);
  const mkdir = fsp.mkdir.bind(fsp);
  t.mock.method(fsp, "readFile", async (...args: Parameters<typeof fsp.readFile>) => {
    if (String(args[0]) === checkpoint) {
      if (savedSnapshot === undefined) throw Object.assign(new Error("missing snapshot"), { code: "ENOENT" });
      return savedSnapshot;
    }
    return readFile(...args);
  });
  t.mock.method(fsp, "mkdir", async (...args: Parameters<typeof fsp.mkdir>) => {
    if (String(args[0]) === tempRoot) return undefined;
    return mkdir(...args);
  });
  t.mock.method(fsp, "writeFile", async (...args: Parameters<typeof fsp.writeFile>) => {
    if (String(args[0]).startsWith(`${checkpoint}.`)) {
      temporarySnapshots.set(String(args[0]), String(args[1]));
      return;
    }
    return writeFile(...args);
  });
  t.mock.method(fsp, "rename", async (...args: Parameters<typeof fsp.rename>) => {
    if (String(args[1]) !== checkpoint) return rename(...args);
    if (++renameCount === 1) {
      firstStarted();
      await firstBlocked;
      if (failFirst) throw new Error("temporary snapshot rename failure");
    }
    savedSnapshot = temporarySnapshots.get(String(args[0]));
  });
  rpc.feedbackSupplier = (sourceDoc) => {
    if (sourceDoc === files[1]) secondIngested();
    return undefined;
  };
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    await handle.start();
    await fsApi.writeFile(files[0]!, "# First root\nPersistent first document.");
    fsApi.callbacks.get(roots[0]!)![0]!("change", "note.md");
    t.mock.timers.tick(0);
    await firstStartedPromise;
    await fsApi.writeFile(files[1]!, "# Second root\nPersistent second document.");
    fsApi.callbacks.get(roots[1]!)![0]!("change", "note.md");
    t.mock.timers.tick(0);
    await secondIngestedPromise;
    await new Promise<void>((resolve) => setImmediate(resolve));
    releaseFirst();
    await handle.stop();
    assert.equal(rpc.documents.has(files[1]!), true);

    // The second file disappears while the plugin is offline. Its snapshot is
    // the only way the next instance knows it must retire the authored record.
    await fsApi.rm(files[1]!);
    const restarted = createMarkdownIngestionHandle(config, async () => rpc as never, logger, fsApi);
    try {
      await restarted.start();
      assert.equal(rpc.documents.has(files[1]!), false, "the second root must remain tracked across restart");
      assert.equal(rpc.documents.has(files[0]!), true);
    } finally {
      await restarted.stop();
    }
  } finally {
    releaseFirst();
    await handle.stop();
    t.mock.restoreAll();
    await fsp.rm(tempRoot, { recursive: true, force: true });
  }
});
}

test("watchers discover a Markdown root through multiple initially missing ancestors", async t => {
  class ExistingDirectoryFs extends FakeFsApi {
    override watch(dir: string, callback: (event: string, filename: string | Buffer | null) => void) {
      if (!this.dirs.has(dir)) throw Object.assign(new Error("missing directory"), { code: "ENOENT" });
      return super.watch(dir, callback);
    }
    emit(dir: string, filename: string) {
      for (const callback of [...(this.callbacks.get(dir) ?? [])]) callback("rename", filename);
    }
  }
  const temp = await fsp.mkdtemp(path.join(os.tmpdir(), "libravdb-missing-ancestors-"));
  const first = path.join(temp, "new-workspace");
  const second = path.join(first, "notes");
  const root = path.join(second, "vault");
  const note = path.join(root, "note.md");
  const fsApi = new ExistingDirectoryFs();
  await fsApi.mkdir(temp);
  const rpc = new FakeRpcClient();
  const handle = createMarkdownIngestionHandle({
    markdownIngestionEnabled: true, markdownIngestionRoots: [root],
    markdownIngestionSnapshotPath: snapshotPath(temp), markdownIngestionDebounceMs: 0,
  }, async () => rpc as never, { info() {}, warn() {}, error() {} }, fsApi as never);
  t.after(async () => { await handle.stop(); await fsp.rm(temp, { recursive: true, force: true }); });
  async function until(predicate: () => boolean) {
    for (let i = 0; i < 100 && !predicate(); i++) await delay(5);
    assert.ok(predicate(), "watcher must follow newly created ancestors to the source root");
  }
  await handle.start();
  assert.equal(rpc.calls.length, 0);
  await fsApi.mkdir(first);
  fsApi.emit(temp, "new-workspace");
  await until(() => fsApi.callbacks.has(first));
  await fsApi.writeFile(note, "created after startup", 1000);
  fsApi.emit(first, "notes");
  await until(() => rpc.documents.get(note)?.text === "created after startup");
  await fsApi.writeFile(note, "later edit", 2000);
  fsApi.emit(root, "note.md");
  await until(() => rpc.documents.get(note)?.text === "later edit");
  await fsApi.rmdir(second);
  fsApi.emit(second, "notes");
  await until(() => !rpc.documents.has(note) && fsApi.callbacks.has(first));
  await fsApi.writeFile(note, "recreated ancestor", 3000);
  fsApi.emit(first, "notes");
  await until(() => rpc.documents.get(note)?.text === "recreated ancestor");
  await handle.stop();
  assert.equal(fsApi.callbacks.size, 0);
});

for (const replacedRoot of [true, false]) {
  test(`watchers resume after replacing a ${replacedRoot ? "root" : "nested directory"}`, async () => {
    class InodeFs extends FakeFsApi {
      generations = new Map<string, number>();
      override watch(dir: string, callback: (event: string, filename: string | Buffer | null) => void) {
        if (!this.dirs.has(dir)) throw Object.assign(new Error("missing directory"), { code: "ENOENT" });
        const generation = this.generations.get(dir) ?? 0;
        return super.watch(dir, (event, filename) => {
          if ((this.generations.get(dir) ?? 0) === generation) callback(event, filename);
        });
      }
      emit(dir: string, event: string, filename: string) {
        for (const callback of [...(this.callbacks.get(dir) ?? [])]) callback(event, filename);
      }
      replace(dir: string) {
        this.generations.set(dir, (this.generations.get(dir) ?? 0) + 1);
      }
    }
    const temp = await fsp.mkdtemp(path.join(os.tmpdir(), "libravdb-watch-replace-"));
    const root = path.join(temp, "notes");
    const target = replacedRoot ? root : path.join(root, "nested");
    const note = path.join(target, "note.md");
    const fsApi = new InodeFs();
    const rpc = new FakeRpcClient();
    await fsApi.writeFile(note, "original", 1000);
    const handle = createMarkdownIngestionHandle({
      markdownIngestionEnabled: true, markdownIngestionRoots: [root],
      markdownIngestionSnapshotPath: snapshotPath(temp), markdownIngestionDebounceMs: 0,
    }, async () => rpc as never, { info() {}, warn() {}, error() {} }, fsApi as never);
    async function until(predicate: () => boolean) {
      for (let i = 0; i < 100 && !predicate(); i++) await delay(5);
      assert.ok(predicate(), "watcher failed to observe the current directory");
    }
    try {
      await handle.start();
      assert.equal(rpc.documents.get(note)?.text, "original");
      // An old inode can deliver its final rename event, but never changes in
      // a new directory subsequently created at the same path.
      fsApi.emit(target, "rename", path.basename(target));
      await fsApi.rmdir(target);
      fsApi.replace(target);
      fsApi.emit(path.dirname(target), "rename", path.basename(target));
      await until(() => !rpc.documents.has(note));
      await fsApi.writeFile(note, "replacement", 2000);
      fsApi.emit(path.dirname(target), "rename", path.basename(target));
      await until(() => rpc.documents.get(note)?.text === "replacement");
      await fsApi.writeFile(note, "later edit", 3000);
      fsApi.emit(target, "change", "note.md");
      await until(() => rpc.documents.get(note)?.text === "later edit");
    } finally {
      await handle.stop();
      assert.equal(fsApi.callbacks.size, 0, "stop must close parent and directory watchers");
      await fsp.rm(temp, { recursive: true, force: true });
    }
  });
}
