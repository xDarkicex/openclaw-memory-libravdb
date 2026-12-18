import test from "node:test";
import assert from "node:assert/strict";

import { buildMemoryRuntimeBridge } from "../../src/memory-runtime.js";
import type { PluginConfig, SearchResult } from "../../src/types.js";

class FakeRpc {
  public calls: Array<{ method: string; params: Record<string, unknown> }> = [];

  async status() {
    this.calls.push({ method: "status", params: {} });
    return {
      ok: true,
      message: "ok",
      turnCount: 12,
      memoryCount: 4,
      gatingThreshold: 0.35,
      abstractiveReady: false,
      embeddingProfile: "all-minilm-l6-v2",
      sessionTurnCount: 7,
    };
  }

  async searchText(params: Record<string, unknown>) {
    this.calls.push({ method: "searchText", params });
    return {
      results: [
        {
          id: "dream-1",
          score: 0.93,
          text: "dream recall item",
          metadata: { collection: String(params.collection) },
        },
      ],
    };
  }

  async searchTextCollections(params: Record<string, unknown>) {
    this.calls.push({ method: "searchTextCollections", params });
    const collections = params.collections as string[] | undefined;
    return {
      results: [
        {
          id: "m1",
          score: 0.91,
          text: "remembered item",
          metadata: { collection: collections?.[0] ?? "user:u1" },
        },
      ],
    };
  }
}

test("memory runtime bridge searches the resolved durable namespace under the latest host contract", async () => {
  const rpc = new FakeRpc();
  const cfg: PluginConfig = { topK: 6, useSessionRecallProjection: true };
  const runtime = buildMemoryRuntimeBridge(async () => rpc as never, cfg);
  const { manager } = await runtime.getMemorySearchManager();
  assert.ok(manager);
  const sessionKey = "fixed-session";

  const result = await manager.search({ query: "find prior context", sessionKey });
  assert.ok(Array.isArray(result));

  assert.equal(rpc.calls[0]?.method, "status");
  assert.equal(rpc.calls[1]?.method, "searchTextCollections");

  const collections = rpc.calls[1]?.params.collections as string[] | undefined;
  assert.ok(Array.isArray(collections));
  assert.equal(collections[0]?.startsWith("user:"), true, "first collection is user-scoped");
  assert.equal(collections[1], "global");
  assert.equal(rpc.calls[1]?.params.k, 6);
  assert.equal(result.length, 1);
  assert.equal(result[0]?.snippet, "remembered item");
  assert.equal(result[0]?.source, "memory");
});

test("memory runtime bridge adds dream results to normal memory when cross-session recall is enabled", async () => {
  for (const cfg of [{}, { crossSessionRecall: true }] satisfies PluginConfig[]) {
    const rpc = new FakeRpc();
    const runtime = buildMemoryRuntimeBridge(async () => rpc as never, cfg);
    const { manager } = await runtime.getMemorySearchManager();
    assert.ok(manager);

    const result = await manager.search({ query: "tell me about your dreams from last week", userId: "u1" });

    assert.ok(Array.isArray(result));
    assert.equal(rpc.calls[1]?.method, "searchTextCollections");
    assert.equal(rpc.calls[2]?.method, "searchText");
    assert.deepEqual(rpc.calls[2]?.params.collection, "dream:u1");
    assert.equal(result.length, 2);
    assert.equal(result[0]?.snippet, "dream recall item");
    assert.equal(result[1]?.snippet, "remembered item");
  }
});

test("memory runtime bridge keeps normal results when the dream collection is empty", async () => {
  const rpc = new FakeRpc();
  rpc.searchText = async (params: Record<string, unknown>) => {
    rpc.calls.push({ method: "searchText", params });
    return { results: [] };
  };
  const runtime = buildMemoryRuntimeBridge(async () => rpc as never, {});
  const { manager } = await runtime.getMemorySearchManager();
  assert.ok(manager);

  const result = await manager.search({ query: "tell me about your dreams", userId: "u1" });

  assert.ok(Array.isArray(result));
  assert.deepEqual(result.map((item) => item.snippet), ["remembered item"]);
  assert.equal(rpc.calls[1]?.method, "searchTextCollections");
  assert.equal(rpc.calls[2]?.method, "searchText");
});

test("memory runtime bridge merges, deduplicates, and caps dream and normal results", async () => {
  const rpc = new FakeRpc();
  rpc.searchTextCollections = async (params: Record<string, unknown>) => {
    rpc.calls.push({ method: "searchTextCollections", params });
    return {
      results: [
        { id: "normal", score: 0.95, text: "normal memory", metadata: { collection: "user:u1" } },
        { id: "shared", score: 0.7, text: "lower-ranked duplicate", metadata: { collection: "user:u1" } },
      ],
    };
  };
  rpc.searchText = async (params: Record<string, unknown>) => {
    rpc.calls.push({ method: "searchText", params });
    return {
      results: [
        { id: "dream", score: 0.9, text: "dream memory", metadata: { collection: "dream:u1" } },
        { id: "shared", score: 0.8, text: "higher-ranked duplicate", metadata: { collection: "dream:u1" } },
        { id: "overflow", score: 0.6, text: "outside result limit", metadata: { collection: "dream:u1" } },
      ],
    };
  };
  const runtime = buildMemoryRuntimeBridge(async () => rpc as never, {});
  const { manager } = await runtime.getMemorySearchManager();
  assert.ok(manager);

  const result = await manager.search({
    query: "tell me about your dreams",
    userId: "u1",
    limit: 3,
    kind: "episodic",
    signals: ["visual"],
  });

  assert.ok(Array.isArray(result));
  assert.deepEqual(result.map((item) => item.snippet), [
    "normal memory",
    "dream memory",
    "higher-ranked duplicate",
  ]);
  assert.deepEqual(rpc.calls[1]?.params.kind, "episodic");
  assert.deepEqual(rpc.calls[1]?.params.signals, ["visual"]);
  assert.deepEqual(rpc.calls[2]?.params.kind, "episodic");
  assert.deepEqual(rpc.calls[2]?.params.signals, ["visual"]);
});

test("memory runtime bridge rejects invalid dream collections before daemon search", async () => {
  const rpc = new FakeRpc();
  const runtime = buildMemoryRuntimeBridge(async () => rpc as never, {});
  const { manager } = await runtime.getMemorySearchManager();
  assert.ok(manager);

  await assert.rejects(
    manager.search({
      query: "tell me about your dreams from last week",
      userId: "a".repeat(123),
    }),
    /Invalid collection namespace/,
  );
  assert.equal(
    rpc.calls.some((call) => call.method === "searchText"),
    false,
    "invalid dream collection should not be sent to the daemon",
  );
});

test("memory runtime bridge treats dream queries as session-scoped searches when cross-session recall is disabled", async () => {
  const rpc = new FakeRpc();
  const runtime = buildMemoryRuntimeBridge(async () => rpc as never, { crossSessionRecall: false });
  const { manager } = await runtime.getMemorySearchManager();
  assert.ok(manager);

  const result = await manager.search({
    query: "tell me about your dreams from last week",
    userId: "u1",
    sessionId: "s1",
  });

  assert.ok(Array.isArray(result));
  assert.equal(rpc.calls[1]?.method, "searchText");
  assert.equal(rpc.calls[1]?.params.collection, "session:s1");
  assert.equal(rpc.calls.some((call) => call.params.collection === "dream:u1"), false);
  assert.equal(rpc.calls.some((call) => Array.isArray(call.params.collections)), false);
  assert.equal(result.length, 1);
});

test("memory runtime bridge returns no results for dream queries without a session when cross-session recall is disabled", async () => {
  const rpc = new FakeRpc();
  const runtime = buildMemoryRuntimeBridge(async () => rpc as never, { crossSessionRecall: false });
  const { manager } = await runtime.getMemorySearchManager();
  assert.ok(manager);

  const result = await manager.search({ query: "tell me about your dreams", userId: "u1" });

  assert.deepEqual(result, []);
  assert.equal(rpc.calls.some((call) => call.params.collection === "dream:u1"), false);
});

test("memory runtime bridge does not retrieve durable memory through an explicit corpus when cross-session recall is disabled", async () => {
  for (const sessionId of [undefined, "s1"]) {
    const rpc = new FakeRpc();
    const runtime = buildMemoryRuntimeBridge(async () => rpc as never, { crossSessionRecall: false });
    const { manager } = await runtime.getMemorySearchManager();
    assert.ok(manager);

    const result = await manager.search({ query: "prior preferences", userId: "u1", corpus: "memory", sessionId });

    assert.deepEqual(result, []);
    assert.equal(rpc.calls.filter((call) => call.method.startsWith("searchText")).length, 0);
  }
});

test("memory runtime bridge falls back to session-scoped namespace when no other identity is present", async () => {
  const rpc = new FakeRpc();
  const runtime = buildMemoryRuntimeBridge(async () => rpc as never, {});
  const { manager } = await runtime.getMemorySearchManager();
  assert.ok(manager);

  const result = await manager.search({ query: "find prior context", sessionId: "s-fallback" });

  assert.ok(Array.isArray(result));
  assert.equal(rpc.calls[1]?.method, "searchTextCollections");
  const collections = rpc.calls[1]?.params.collections as string[] | undefined;
  assert.ok(Array.isArray(collections));
  assert.equal(collections[0], "session:s-fallback");
  assert.equal(collections[1]?.startsWith("user:"), true);
  assert.equal(collections[2], "global");
});

test("memory runtime bridge uses the host array shape for string searches", async () => {
  const rpc = new FakeRpc();
  const runtime = buildMemoryRuntimeBridge(async () => rpc as never, {});
  const { manager } = await runtime.getMemorySearchManager();
  assert.ok(manager);

  const result = await manager.search("find prior context", { sessionKey: "fixed-session" });

  assert.ok(Array.isArray(result));
  assert.equal(result.length, 1);
  assert.equal(result[0]?.snippet, "remembered item");
});

test("string memory searches apply kind and signal filters like structured searches", async (t) => {
  const records = [
    { id: "factual-episode", text: "a factual episode", score: 0.95, kind: "episode", signals: ["factual"] },
    { id: "temporal-fact", text: "a temporal fact", score: 0.9, kind: "fact", signals: ["temporal"] },
    { id: "temporal-episode", text: "a temporal episode", score: 0.85, kind: "episode", signals: ["temporal"] },
  ];
  const filters = [
    { options: { kind: "episode" }, expected: ["factual-episode", "temporal-episode"] },
    { options: { signals: ["factual"] }, expected: ["factual-episode"] },
    { options: { kind: "episode", signals: ["factual"] }, expected: ["factual-episode"] },
  ];

  for (const query of ["recall past context", "tell me about your dreams"]) {
    for (const { options, expected } of filters) {
      await t.test(`${query}: ${JSON.stringify(options)}`, async () => {
        const rpc = new FakeRpc();
        const matchingRecords = (params: Record<string, unknown>, collection: string) => records
          .filter((record) => !params.kind || record.kind === params.kind)
          .filter((record) => !Array.isArray(params.signals) || params.signals.every((signal) => record.signals.includes(String(signal))))
          .map((record) => ({ ...record, metadata: { collection } }));
        rpc.searchTextCollections = async (params) => ({ results: matchingRecords(params, "user:u1") });
        rpc.searchText = async (params) => ({ results: matchingRecords(params, String(params.collection)) });
        const { manager } = await buildMemoryRuntimeBridge(async () => rpc as never, {})
          .getMemorySearchManager();
        const searchOptions = { userId: "u1", limit: 8, ...options };

        assert.ok(manager);
        const structured = await manager.search({ query, ...searchOptions }) as Array<{ snippet: string }>;
        const native = await manager.search(query, searchOptions);

        assert.deepEqual(native.map((record) => record.snippet), records.filter((record) => expected.includes(record.id)).map((record) => record.text), `${query}: string result scope must honor both filter options`);
        assert.deepEqual(native.map((record) => record.snippet), structured.map((record) => record.snippet), `${query}: both API shapes must retrieve the same filtered memories`);
      });
    }
  }
});

test("memory runtime bridge falls back to metadata text when search result text is blank", async () => {
  const metadataText = "Conversation info\n\n@Spartacus earliest remembered channel turn";
  const rpc = new FakeRpc();
  rpc.searchTextCollections = async (params: Record<string, unknown>) => {
    rpc.calls.push({ method: "searchTextCollections", params });
    return {
      results: [
        {
          id: "turn-1",
          score: 0.88,
          text: "",
          metadata: { collection: "session:s1" },
          metadataJson: new TextEncoder().encode(JSON.stringify({
            collection: "session:s1",
            text: metadataText,
            why_ids: ["parent", false],
            how_ids: ["child"],
            memory_kind: "decision",
            memory_signals: ["temporal"],
            ts: 1700000000000,
          })),
        },
      ],
    };
  };
  const runtime = buildMemoryRuntimeBridge(async () => rpc as never, {});
  const { manager } = await runtime.getMemorySearchManager();
  assert.ok(manager);

  const result = await manager.search({ query: "earliest remembered channel turn", sessionId: "s1" }) as Array<{
    path: string;
    snippet: string;
    source: string;
  }>;
  assert.equal(result.length, 1);
  assert.equal(result[0]?.snippet, metadataText);
  assert.deepEqual(result[0], {
    ...result[0], caused_by: ["parent"], leads_to: ["child"], kind: "decision",
    signals: ["temporal"], timestamp: "2023-11-14T22:13:20.000Z",
  });
  assert.equal(result[0]?.source, "sessions");

  const loaded = await manager.readFile({ relPath: result[0]?.path ?? "", from: 1, lines: 20 });
  assert.equal(loaded.text, metadataText);
});

test("memory runtime bridge treats non-object metadata JSON as missing", async () => {
  const rpc = new FakeRpc();
  (rpc as { searchTextCollections: (params: Record<string, unknown>) => Promise<{ results: unknown[] }> }).searchTextCollections = async (params) => {
    rpc.calls.push({ method: "searchTextCollections", params });
    return {
      results: [
        {
          id: "turn-1",
          score: 0.88,
          text: "remembered item survives non-object metadata",
          metadataJson: new TextEncoder().encode("null"),
        },
      ],
    };
  };
  const runtime = buildMemoryRuntimeBridge(async () => rpc as never, {});
  const { manager } = await runtime.getMemorySearchManager();
  assert.ok(manager);

  const result = await manager.search({ query: "remembered item", sessionId: "s1" }) as Array<{
    path: string;
    snippet: string;
    source: string;
  }>;

  assert.equal(result.length, 1);
  assert.equal(result[0]?.snippet, "remembered item survives non-object metadata");
  assert.equal(result[0]?.source, "memory");
});

test("memory runtime bridge does not authorize unreturned paths after string searches", async () => {
  const rpc = new FakeRpc();
  const runtime = buildMemoryRuntimeBridge(async () => rpc as never, {});
  const { manager } = await runtime.getMemorySearchManager();
  assert.ok(manager);

  await manager.search("find prior context", { userId: "u1" });
  await assert.rejects(
    manager.readFile({ relPath: "user%3Au1::m1", from: 1, lines: 1 }),
    /not returned by this search manager/,
  );

  assert.equal(
    rpc.calls.some((call) => call.method === "listCollection"),
    false,
    "string searches should not authorize paths they did not return",
  );
});

test("memory runtime bridge respects disabled cross-session recall", async () => {
  const rpc = new FakeRpc();
  const runtime = buildMemoryRuntimeBridge(async () => rpc as never, {
    crossSessionRecall: false,
    useSessionRecallProjection: true,
  });
  const { manager } = await runtime.getMemorySearchManager();
  assert.ok(manager);

  const result = await manager.search({ query: "find session context", sessionId: "s1", userId: "u1" });

  assert.ok(Array.isArray(result));
  assert.equal(rpc.calls[1]?.method, "searchText");
  assert.equal(rpc.calls[1]?.params.collection, "session_recall:s1");
  assert.equal(rpc.calls.some((call) => call.method === "searchTextCollections"), false);
  assert.equal(result.length, 1);
});

test("memory runtime bridge treats whitespace-only structured queries as missing", async () => {
  const rpc = new FakeRpc();
  const runtime = buildMemoryRuntimeBridge(async () => rpc as never, {});
  const { manager } = await runtime.getMemorySearchManager();
  assert.ok(manager);

  const result = await manager.search({ query: "   " });

  assert.deepEqual(result, []);
  assert.deepEqual(rpc.calls.map((call) => call.method), ["status"]);
});

test("memory runtime bridge trims query and scope strings before searching", async () => {
  const rpc = new FakeRpc();
  const runtime = buildMemoryRuntimeBridge(async () => rpc as never, {});
  const { manager } = await runtime.getMemorySearchManager();
  assert.ok(manager);

  const result = await manager.search({
    query: "  find prior context  ",
    sessionId: "  s1  ",
    userId: "  u1  ",
  });

  assert.ok(Array.isArray(result));
  assert.equal(rpc.calls[1]?.method, "searchTextCollections");
  assert.deepEqual(rpc.calls[1]?.params.collections, ["session:s1", "user:u1", "global"]);
  assert.equal(rpc.calls[1]?.params.text, "find prior context");
});

test("memory runtime bridge returns no results without a session when cross-session recall is disabled", async () => {
  const rpc = new FakeRpc();
  const runtime = buildMemoryRuntimeBridge(async () => rpc as never, { crossSessionRecall: false });
  const { manager } = await runtime.getMemorySearchManager();
  assert.ok(manager);

  const result = await manager.search({ query: "find prior context", userId: "u1" });

  assert.deepEqual(result, []);
  assert.equal(rpc.calls.length, 1, "only the initial status check should run");
});

test("memory runtime bridge ignores whitespace-only session ids when cross-session recall is disabled", async () => {
  const rpc = new FakeRpc();
  const runtime = buildMemoryRuntimeBridge(async () => rpc as never, { crossSessionRecall: false });
  const { manager } = await runtime.getMemorySearchManager();
  assert.ok(manager);

  const result = await manager.search({ query: "find prior context", userId: "u1", sessionId: "   " });

  assert.deepEqual(result, []);
  assert.equal(rpc.calls.length, 1, "only the initial status check should run");
});

test("memory runtime bridge round-trips encoded collection names in result paths", async () => {
  const rpc = new FakeRpc();
  const runtime = buildMemoryRuntimeBridge(async () => rpc as never, {});
  const { manager } = await runtime.getMemorySearchManager();
  assert.ok(manager);

  const result = await manager.search({ query: "find prior context", userId: "u1::nested" }) as Array<{ path: string }>;
  const path = result[0]?.path;
  assert.equal(typeof path, "string");
  const loaded = await manager.readFile({ relPath: path ?? "", from: 1, lines: 1 });
  assert.equal(loaded.text, "remembered item");
});

test("memory runtime bridge rejects readFile paths not returned by search", async () => {
  const rpc = new FakeRpc();
  const runtime = buildMemoryRuntimeBridge(async () => rpc as never, {});
  const { manager } = await runtime.getMemorySearchManager();
  assert.ok(manager);

  await manager.search({ query: "find prior context", userId: "u1" });
  await assert.rejects(
    manager.readFile({ relPath: "global::m1", from: 1, lines: 1 }),
    /not returned by this search manager/,
  );

  assert.equal(
    rpc.calls.some((call) => call.method === "listCollection"),
    false,
    "crafted paths should be rejected before collection listing",
  );
});

test("memory runtime bridge exposes cached status and keeps legacy helpers delegated", async () => {
  const rpc = new FakeRpc();
  const cfg: PluginConfig = {};
  const runtime = buildMemoryRuntimeBridge(async () => rpc as never, cfg);
  const { manager } = await runtime.getMemorySearchManager({ purpose: "status" });
  assert.ok(manager);

  const status = manager.status();
  const ingest = await manager.ingest();
  const sync = await manager.sync();
  const probe = await manager.probeEmbeddingAvailability();

  assert.equal(status.ok, true);
  assert.equal(status.backend, "builtin");
  assert.equal(status.provider, "libravdb");
  assert.equal(status.turnCount, 12);
  assert.equal(status.embeddingProfile, "all-minilm-l6-v2");
  assert.equal(status.sessionTurnCount, 7);
  assert.deepEqual(ingest, { ingested: false, delegatedToContextEngine: true });
  assert.deepEqual(sync, { synced: true, delegatedToContextEngine: true });
  assert.deepEqual(probe, { ok: true });
});

test("direct diary lookups search only the scoped diary by topic", async () => {
  const rpc = new FakeRpc();
  const { manager } = await buildMemoryRuntimeBridge(async () => rpc as never, {}).getMemorySearchManager();
  assert.ok(manager);
  for (const query of ["Which of my dreams was about the locust swarm?", "dream diary locust swarm"]) {
    await manager.search({ query, userId: "u1" });
  }
  assert.deepEqual(rpc.calls.filter(c => c.method.startsWith("search")).map(c => [c.params.collection, c.params.text]),
    [["dream:u1", "locust swarm"], ["dream:u1", "locust swarm"]]);
});

test("direct diary lookups never fall back to unrelated records when scoped out", async () => {
  const rpc = new FakeRpc();
  const { manager } = await buildMemoryRuntimeBridge(async () => rpc as never, { crossSessionRecall: false }).getMemorySearchManager();
  assert.ok(manager);
  assert.deepEqual(await manager.search({ query: "Which dream was about rain?", userId: "u1" }), []);
  assert.equal(rpc.calls.some(c => c.method.startsWith("search")), false);
});

test("direct diary topic matches outrank generic entries before applying the result limit", async () => {
  const rpc = new FakeRpc();
  rpc.searchText = async params => ({ results: [
    { id: "a", text: "a swarm of bees", score: 0.95, metadata: { collection: String(params.collection) } },
    { id: "b", text: "a swarm of locusts", score: 0.85, metadata: { collection: String(params.collection) } },
  ] });
  const { manager } = await buildMemoryRuntimeBridge(async () => rpc as never, {}).getMemorySearchManager();
  assert.ok(manager);
  const hits = await manager.search({ query: "Which dream was about a locust swarm?", userId: "u1", limit: 1 });
  assert.ok(Array.isArray(hits));
  assert.deepEqual(hits.map(hit => hit.snippet), ["a swarm of locusts"]);
});

test("only the first nonempty read of a returned result reports use", async () => {
  const reads: string[] = [];
  const rpc = Object.assign(new FakeRpc(), {
    async observeMemoryRead(path: string) { reads.push(path); },
  });
  const bridge = buildMemoryRuntimeBridge(async () => rpc as never, {});
  const { manager } = await bridge.getMemorySearchManager();
  assert.ok(manager);
  const results = await manager.search({ query: "find prior context", userId: "u1" }) as Array<{ path: string }>;
  const relPath = results[0]!.path;
  assert.equal(reads.length, 0);
  await manager.readFile({ relPath });
  await manager.readFile({ relPath });
  assert.deepEqual(reads, [relPath]);
});
