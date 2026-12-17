import test from "node:test";
import assert from "node:assert/strict";

import { buildContextEngineFactory, consumeSubagentBudget } from "../../src/context-engine.js";
import { createMemoryDescribeTool, createMemoryExpandTool, createMemoryGrepTool } from "../../src/tools/memory-recall.js";
import type { LibravDBClient } from "../../src/libravdb-client.js";
import type { PluginRuntime } from "../../src/plugin-runtime.js";

const silentLogger = {
  error(_message: string) {},
  warn(_message: string) {},
  info(_message: string) {},
};

class FakeRecallClient {
  public calls: Array<{ method: string; params: Record<string, unknown> }> = [];

  async expandSummary(params: Record<string, unknown>) {
    this.calls.push({ method: "expandSummary", params });
    return {
      text: "expanded summary text",
      metadataJson: new TextEncoder().encode(JSON.stringify({
        eviction_cue: "summary cue",
        continuity_lineage: {
          source_turn_ids: ["turn-1"],
          parent_summary_ids: ["sum-parent"],
        },
      })),
    };
  }

  async searchText(params: Record<string, unknown>) {
    this.calls.push({ method: "searchText", params });
    return {
      results: [{
        id: "sum-1",
        score: 0.9,
        text: "needle inside summary text",
        metadataJson: new TextEncoder().encode(JSON.stringify({
          role: "assistant",
          eviction_cue: "summary cue",
        })),
      }],
    };
  }
}

function fakeRuntime(client: FakeRecallClient): PluginRuntime {
  return {
    getClient: async () => client as unknown as LibravDBClient,
    emitLifecycleHint: async () => {},
    onShutdown: () => {},
    shutdown: async () => {},
  };
}

test("memory_describe defaults to the active session id", async () => {
  const client = new FakeRecallClient();
  const tool = createMemoryDescribeTool(
    async () => client as unknown as LibravDBClient,
    () => "active-session",
    silentLogger,
  );

  const result = await tool.execute("call-1", { summaryId: "sum-1" });

  assert.equal((result.details as { found: boolean }).found, true);
  assert.deepEqual(client.calls[0], {
    method: "expandSummary",
    params: { sessionId: "active-session", summaryId: "sum-1", maxDepth: 0 },
  });
});

test("memory_grep defaults to the active session id", async () => {
  const client = new FakeRecallClient();
  const tool = createMemoryGrepTool(
    async () => client as unknown as LibravDBClient,
    () => "active-session",
    silentLogger,
  );

  const result = await tool.execute("call-1", { pattern: "needle", scope: "summaries" });

  assert.equal((result.details as { totalMatches: number }).totalMatches, 1);
  assert.equal(client.calls[0]?.method, "searchText");
  assert.equal(client.calls[0]?.params.collection, "session_summary:active-session");
});

test("memory_grep applies limit across summaries and messages and reports omitted matches", async () => {
  const client = new FakeRecallClient();
  const tool = createMemoryGrepTool(async () => client as unknown as LibravDBClient, () => "active-session", silentLogger);

  const result = await tool.execute("grep-global-limit", { pattern: "needle", scope: "both", limit: 1 });

  assert.equal(result.details.summaries.length + result.details.turns.length, 1);
  assert.equal(result.details.totalMatches, 1);
  assert.equal(result.details.truncated, true);
});

test("memory_grep reports truncation when matching results exceed a single-corpus limit", async () => {
  const client = new FakeRecallClient();
  const originalSearch = client.searchText.bind(client);
  client.searchText = async (params) => {
    const response = await originalSearch(params);
    return { results: [...response.results, { ...response.results[0]!, id: "sum-2" }] };
  };
  const tool = createMemoryGrepTool(async () => client as unknown as LibravDBClient, () => "active-session", silentLogger);

  const result = await tool.execute("grep-truncation", { pattern: "needle", scope: "summaries", limit: 1 });

  assert.equal(result.details.summaries.length, 1);
  assert.equal(result.details.truncated, true);
});

test("memory_grep regex mode matches safe regex patterns", async () => {
  const client = new FakeRecallClient();
  const tool = createMemoryGrepTool(
    async () => client as unknown as LibravDBClient,
    () => "active-session",
    silentLogger,
  );

  const result = await tool.execute("call-1", { pattern: "need(le|les)", mode: "regex", scope: "summaries" });

  assert.equal((result.details as { totalMatches: number }).totalMatches, 1);
  assert.equal(client.calls[0]?.method, "searchText");
});

test("memory_grep rejects nested quantified regex before searching", async () => {
  const client = new FakeRecallClient();
  const tool = createMemoryGrepTool(
    async () => client as unknown as LibravDBClient,
    () => "active-session",
    silentLogger,
  );

  await assert.rejects(
    () => tool.execute("call-1", { pattern: "(a+)+$", mode: "regex", scope: "summaries" }),
    /nested quantified groups/u,
  );
  assert.equal(client.calls.length, 0);
});

test("memory_expand defaults to the active session id", async () => {
  const client = new FakeRecallClient();
  const tool = createMemoryExpandTool(
    async () => client as unknown as LibravDBClient,
    () => undefined,
    silentLogger,
    () => "active-session",
  );

  const result = await tool.execute("call-1", { summaryIds: ["sum-1"] });

  assert.equal((result.details as { summaryId: string }).summaryId, "sum-1");
  assert.deepEqual(client.calls[0], {
    method: "expandSummary",
    params: { sessionId: "active-session", summaryId: "sum-1", maxDepth: 1 },
  });
});

test("memory_expand explicit session id takes precedence over active session id", async () => {
  const client = new FakeRecallClient();
  const tool = createMemoryExpandTool(
    async () => client as unknown as LibravDBClient,
    () => undefined,
    silentLogger,
    () => "active-session",
  );

  const result = await tool.execute("call-1", {
    summaryIds: ["sum-1"],
    sessionId: "explicit-session",
  });

  assert.equal((result.details as { summaryId: string }).summaryId, "sum-1");
  assert.deepEqual(client.calls[0], {
    method: "expandSummary",
    params: { sessionId: "explicit-session", summaryId: "sum-1", maxDepth: 1 },
  });
});

test("memory_expand graph mode preserves typed causal and hop edges", async () => {
  class GraphRecallClient extends FakeRecallClient {
    override async expandSummary(params: Record<string, unknown>) {
      this.calls.push({ method: "expandSummary", params });
      return {
        text: "",
		metadataJson: new Uint8Array(),
        whyIds: ["premise-1"],
        howIds: ["outcome-1"],
        hopTargets: ["person-1"],
        connected: [
          { recordId: "premise-1", text: "canary rollout limits blast radius", depth: 1, edgeType: "why_ids", edgeWeight: 1 },
          { recordId: "person-1", text: "release owner", depth: 1, edgeType: "hop_targets", edgeWeight: 0.5 },
        ],
      };
    }
  }

  const client = new GraphRecallClient();
  const tool = createMemoryExpandTool(
    async () => client as unknown as LibravDBClient,
    () => undefined,
    silentLogger,
  );

  const result = await tool.execute("call-graph", { record_id: "policy-1", maxDepth: 2 });
  const details = result.details as {
    connected: Array<{ recordId: string; edgeType: string; edgeWeight: number }>;
  };

  assert.deepEqual(client.calls[0], {
    method: "expandSummary",
    params: { recordId: "policy-1", maxDepth: 2 },
  });
  assert.deepEqual(details.connected, [
    { recordId: "premise-1", text: "canary rollout limits blast radius", depth: 1, edgeType: "why_ids", edgeWeight: 1 },
    { recordId: "person-1", text: "release owner", depth: 1, edgeType: "hop_targets", edgeWeight: 0.5 },
  ]);
  assert.match(result.content[0]?.text ?? "", /edge=why_ids/);
  assert.match(result.content[0]?.text ?? "", /edge=hop_targets/);
});

test("memory_expand uses remaining subagent budget instead of dropping the first oversized request", async () => {
  const client = new FakeRecallClient();
  const engine = buildContextEngineFactory(fakeRuntime(client), { userId: "u1", subagentTokenBudget: 1000 }, silentLogger);
  await engine.prepareSubagentSpawn({
    parentSessionKey: "parent",
    childSessionKey: "child",
  });
  const tool = createMemoryExpandTool(
    async () => client as unknown as LibravDBClient,
    () => "child",
    silentLogger,
  );

  const result = await tool.execute("call-1", { summaryIds: ["sum-1"], maxTokens: 8000 });

  assert.equal((result.details as { exceededBudget: boolean }).exceededBudget, false);
  assert.match((result.details as { text: string }).text, /expanded summary text/);
  assert.equal(client.calls[0]?.method, "expandSummary");
});

test("memory_expand graph mode enforces maxTokens without returning oversized connected records", async () => {
  const client = new FakeRecallClient();
  client.expandSummary = async (params) => {
    client.calls.push({ method: "expandSummary", params });
    return {
      text: "",
      metadataJson: new Uint8Array(),
      connected: [{ recordId: "large-record", text: "x".repeat(2000), depth: 1, edgeType: "why_ids", edgeWeight: 1 }],
    };
  };
  const tool = createMemoryExpandTool(async () => client as unknown as LibravDBClient, () => undefined, silentLogger);

  const result = await tool.execute("call-graph-budget", { record_id: "record-1", maxTokens: 100 });

  assert.equal(result.details.exceededBudget, true);
  assert.equal(result.details.truncated, true);
  assert.equal(result.details.text, "");
  assert.equal(result.details.connected?.length ?? 0, 0);
  assert.ok(result.content[0]!.text.length < 400);
});

test("memory_expand graph mode consumes and respects the subagent expansion budget", async () => {
  const client = new FakeRecallClient();
  const engine = buildContextEngineFactory(fakeRuntime(client), { userId: "u1", subagentTokenBudget: 100 }, silentLogger);
  const childSessionKey = "child-graph-budget";
  await engine.prepareSubagentSpawn({ parentSessionKey: "parent", childSessionKey });
  const tool = createMemoryExpandTool(async () => client as unknown as LibravDBClient, () => childSessionKey, silentLogger);

  try {
    const first = await tool.execute("graph-1", { record_id: "record-1", maxTokens: 100 });
    const second = await tool.execute("graph-2", { record_id: "record-2", maxTokens: 100 });

    assert.equal(first.details.exceededBudget, false);
    assert.equal(second.details.exceededBudget, true);
    assert.match(second.content[0]!.text, /budget exhausted/);
    assert.equal(client.calls.length, 1, "exhausted graph calls must not reach the daemon");
  } finally {
    await engine.onSubagentEnded({ childSessionKey, reason: "test" });
  }
});

test("memory_expand counts summary headers in the token budget", async () => {
  const client = new FakeRecallClient();
  client.expandSummary = async (params) => {
    client.calls.push({ method: "expandSummary", params });
    return { text: "x".repeat(400), metadataJson: new Uint8Array() };
  };
  const tool = createMemoryExpandTool(async () => client as unknown as LibravDBClient, () => undefined, silentLogger);

  const result = await tool.execute("summary-header-budget", { summaryIds: ["sum-1"], maxTokens: 100 });

  assert.equal(result.details.exceededBudget, true);
  assert.equal(result.details.text, "");
});

test("subagent spawn sanitizes invalid numeric expansion budgets", async () => {
  for (const [index, subagentTokenBudget] of [
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    -1,
  ].entries()) {
    const client = new FakeRecallClient();
    const engine = buildContextEngineFactory(
      fakeRuntime(client),
      { userId: "u1", subagentTokenBudget },
      silentLogger,
    );
    const childSessionKey = `child-invalid-budget-${index}`;

    await engine.prepareSubagentSpawn({
      parentSessionKey: "parent",
      childSessionKey,
    });

    assert.equal(consumeSubagentBudget(childSessionKey, 100), 100);
    assert.equal(consumeSubagentBudget(childSessionKey, 10_000), 7_900);
    await engine.onSubagentEnded({ childSessionKey, reason: "test" });
  }
});
