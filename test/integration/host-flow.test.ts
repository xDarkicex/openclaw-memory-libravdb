import test from "node:test";
import assert from "node:assert/strict";

import { buildContextEngineFactory as createContextEngineFactory, FLUSH_ASYNC_INGESTION } from "../../src/context-engine.js";
import { createMemoryLogger } from "../helpers/logger.js";
import type { LoggerLike, PluginConfig, SearchResult } from "../../src/types.js";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

// Clean stale manifests from previous test runs before any test executes.
const MANIFEST_DIR = path.join(os.homedir(), ".openclaw", "libravdb-manifests");
if (fs.existsSync(MANIFEST_DIR)) {
  for (const entry of fs.readdirSync(MANIFEST_DIR, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.startsWith("test-session")) {
      fs.unlinkSync(path.join(MANIFEST_DIR, entry.name));
    }
  }
}

/**
 * Drains pending async ingestion queues via the FLUSH_ASYNC_INGESTION symbol.
 * Symbol-keyed to prevent accidental string-keyed discovery in production.
 */
async function flushIngestion(engine: Record<string | symbol, unknown>) {
  const fn = engine[FLUSH_ASYNC_INGESTION] as (() => Promise<void>) | undefined;
  if (fn) await fn();
}

function uniqueSessionId(label: string): string {
  return `test-session-${label}-${process.pid}`;
}

const NOOP_LOGGER: LoggerLike = {
  error() {},
  info() {},
  warn() {},
};

function effectiveAssembleBudget(tokenBudget: number): number {
  const proportionalHeadroom = Math.max(1, Math.floor(tokenBudget * 0.2));
  const headroom = Math.min(256, proportionalHeadroom);
  return Math.max(1, tokenBudget - headroom);
}

/**
 * StaticContractRpc replaces the complex, logic-heavy mock with a strict API boundary.
 * It tracks outgoing calls and returns predefined static responses matching rpc_pb.d.ts,
 * ensuring the TS wrapper is tested purely as a transport layer.
 */
class StaticContractRpc {
  public calls: Array<{ method: string; params: any }> = [];
  public mockResponses = new Map<string, any>();

  async call<T>(method: string, params: Record<string, unknown>): Promise<T> {
    this.calls.push({ method, params });

    if (this.mockResponses.has(method)) {
      const mockValue = this.mockResponses.get(method);
      if (mockValue instanceof Error) {
        throw mockValue;
      }
      return mockValue as T;
    }

    // Default static success responses matching rpc_pb.d.ts
    switch (method) {
      case "bootstrap_session_kernel":
      case "ingest_message_kernel":
      case "after_turn_kernel":
      case "bump_access_counts":
      case "flush":
      case "health":
        return { ok: true } as unknown as T;
      case "assemble_context_internal":
        return {
          messages: [],
          estimatedTokens: 0,
          systemPromptAddition: "",
          debug: { recoveryTriggerFired: false, crossSessionRawRecovery: false },
        } as unknown as T;
      case "compact_session":
        return { didCompact: true } as unknown as T;
      default:
        throw new Error(`Static mock missing default response for method: ${method}`);
    }
  }

  // Helper to get the most recent call for a specific method
  getLastCall(method: string): any {
    const reversed = [...this.calls].reverse();
    return reversed.find((c) => c.method === method)?.params || null;
  }
}

function buildContextEngineFactory(
  getRpc: any,
  cfg: Parameters<typeof createContextEngineFactory>[1],
  logger: LoggerLike = NOOP_LOGGER,
) {
  const rpcPromise = getRpc();
  const runtime = {
    getClient: async () => {
      const rpc = await rpcPromise;
      return {
        async bootstrapSessionKernel(params: any) {
          return rpc.call("bootstrap_session_kernel", params);
        },
        async ingestMessageKernel(params: any) {
          return rpc.call("ingest_message_kernel", params);
        },
        async afterTurnKernel(params: any) {
          return rpc.call("after_turn_kernel", params);
        },
        async compactSession(params: any) {
          return rpc.call("compact_session", params);
        },
        async assembleContextInternal(params: any) {
          return rpc.call("assemble_context_internal", params);
        },
        async searchTextCollections(params: any) {
          return rpc.call("search_text_collections", params);
        },
      };
    },
    getKernel: async () => null,
    emitLifecycleHint: async () => {},
    onShutdown: () => {},
    shutdown: async () => {},
  } as unknown as import("../../src/plugin-runtime.js").PluginRuntime;
  return createContextEngineFactory(runtime, cfg, logger);
}

test("bootstrap correctly forwards session arguments to the RPC layer", async () => {
  const rpc = new StaticContractRpc();
  const cfg: PluginConfig = { rpcTimeoutMs: 1000 };

  const context = buildContextEngineFactory(async () => rpc as never, cfg);

  await context.bootstrap({
    sessionId: "test-session",
    sessionKey: "test-key",
    userId: "test-user",
  });

  const params = rpc.getLastCall("bootstrap_session_kernel");
  assert.ok(params, "Expected bootstrap_session_kernel to be called");
  assert.equal(params.sessionId, "test-session");
  assert.equal(params.sessionKey, "test-key");
  assert.equal(params.userId, "test-user");
});

test("ingest correctly forwards message payload to the RPC layer", async () => {
  const rpc = new StaticContractRpc();
  const cfg: PluginConfig = { rpcTimeoutMs: 1000 };

  const context = buildContextEngineFactory(async () => rpc as never, cfg);

  await context.ingest({
    sessionId: "test-session",
    message: { role: "user", content: "hello world", id: "msg-123" },
    isHeartbeat: true,
  });

  const params = rpc.getLastCall("ingest_message_kernel");
  assert.ok(params, "Expected ingest_message_kernel to be called");
  assert.equal(params.sessionId, "test-session");
  assert.equal(params.isHeartbeat, true);
  assert.deepEqual(params.message, { role: "user", content: "hello world", id: "msg-123" });
});

test("assemble passes correct configuration mapping and returns expected payload", async () => {
  const rpc = new StaticContractRpc();

  rpc.mockResponses.set("assemble_context_internal", {
    messages: [{ role: "assistant", content: "Mocked recalled context" }],
    estimatedTokens: 150,
    systemPromptAddition: "<recalled_memories>static memory data</recalled_memories>",
    debug: { recoveryTriggerFired: true, crossSessionRawRecovery: false },
  });

  const cfg: PluginConfig = {
    rpcTimeoutMs: 1000,
    topK: 12,
    tokenBudgetFraction: 0.8,
    useSessionRecallProjection: true,
    continuityMinTurns: 4,
    continuityTailBudgetTokens: 640,
    continuityPriorContextTokens: 320,
    section7CoarseTopK: 24,
    section7SecondPassTopK: 6,
    section7Theta1: 0.74,
    section7Kappa: 2.5,
    section7HopEta: 0.31,
    section7HopThreshold: 0.52,
    section7AuthorityRecencyLambda: 0.002,
    section7AuthorityRecencyWeight: 0.4,
    section7AuthorityFrequencyWeight: 0.3,
    section7AuthorityAuthoredWeight: 0.2,
    section7AuthoritySalienceWeight: 0.40,
    section7RecencyAccessLambda: 0.00001,
    recoveryFloorScore: 0.12,
    recoveryMinTopK: 5,
    recoveryMinConfidenceMean: 0.42,
  };

  const context = buildContextEngineFactory(async () => rpc as never, cfg);

  const assembled = await context.assemble({
    sessionId: "test-session",
    userId: "test-user",
    messages: [{ role: "user", content: "what do you remember?" }],
    tokenBudget: 1000,
    prompt: "system prompt text",
  });

  // Verify outbound payload mapping
  const params = rpc.getLastCall("assemble_context_internal");
  assert.ok(params, "Expected assemble_context_internal to be called");
  assert.equal(params.sessionId, "test-session");
  assert.equal(params.userId, "test-user");
  assert.equal(params.tokenBudget, 1000);
  assert.equal(params.prompt, "system prompt text");
  const msgs = (params.messages as any[]).map(({ id, ...rest }: any) => rest);
  assert.deepEqual(msgs, [{ role: "user", content: "what do you remember?" }]);

  // Verify configuration overrides were mapped correctly
  assert.equal(params.config.topK, 12);
  assert.equal(params.config.tokenBudgetFraction, 0.8);
  assert.equal(params.config.useSessionRecallProjection, true);
  assert.equal(params.config.continuityMinTurns, 4);
  assert.equal(params.config.continuityTailBudgetTokens, 640);
  assert.equal(params.config.continuityPriorContextTokens, 320);
  assert.equal(params.config.section7CoarseTopK, 24);
  assert.equal(params.config.section7SecondPassTopK, 6);
  assert.equal(params.config.section7Theta1, 0.74);
  assert.equal(params.config.section7Kappa, 2.5);
  assert.equal(params.config.section7HopEta, 0.31);
  assert.equal(params.config.section7HopThreshold, 0.52);
  assert.equal(params.config.section7AuthorityRecencyWeight, 0.4);
  assert.equal(params.config.section7AuthorityFrequencyWeight, 0.3);
  assert.equal(params.config.section7AuthorityAuthoredWeight, 0.2);
  assert.equal(params.config.section7AuthoritySalienceWeight, 0.40);
  assert.equal(params.config.section7RecencyAccessLambda, 0.00001);
  assert.equal(params.config.recoveryFloorScore, 0.12);
  assert.equal(params.config.recoveryMinTopK, 5);
  assert.equal(params.config.recoveryMinConfidenceMean, 0.42);
  assert.equal(params.emitDebug, true);

  // Daemon-normalized messages are not replayed into provider history. They
  // cannot preserve structured tool protocol; only the daemon's explicit
  // system prompt addition and exact OpenClaw source messages are authoritative.
  assert.ok(assembled.estimatedTokens >= 150);
  assert.equal(
    assembled.systemPromptAddition,

    "<recalled_memories>static memory data</recalled_memories>",
  );
  assert.doesNotMatch(assembled.systemPromptAddition, /Mocked recalled context/);

  assert.equal(assembled.messages.length, 1);
  assert.equal(assembled.messages[0]?.role, "user");
  assert.equal(assembled.messages[0]?.content, "what do you remember?");
  assert.equal(assembled.promptAuthority, "preassembly_may_overflow");
  assert.equal(assembled.debug?.recoveryTriggerFired, true);
});

test("assemble clamps oversized daemon context to token budget", async () => {
  const rpc = new StaticContractRpc();
  rpc.mockResponses.set("assemble_context_internal", {
    messages: [
      { role: "assistant", content: "A".repeat(3200) },
      { role: "assistant", content: "B".repeat(3200) },
    ],
    estimatedTokens: 5000,
    systemPromptAddition: "x",
    debug: { recoveryTriggerFired: false, crossSessionRawRecovery: false },
  });

  const cfg: PluginConfig = { rpcTimeoutMs: 1000 };
  const context = buildContextEngineFactory(async () => rpc as never, cfg);

  const assembled = await context.assemble({
    sessionId: "test-session",
    userId: "test-user",
    messages: [{ role: "user", content: "hello" }],
    tokenBudget: 512,
  });

  assert.ok(assembled.estimatedTokens <= effectiveAssembleBudget(512));
  assert.equal(assembled.messages[0]?.role, "user");
});

test("assemble fail-closed on sidecar errors with budget-clamped fallback", async () => {
  const rpc = new StaticContractRpc();
  rpc.mockResponses.set("assemble_context_internal", new Error("Sidecar socket unavailable"));

  const cfg: PluginConfig = { rpcTimeoutMs: 1000, compactThreshold: 100000 };
  const context = buildContextEngineFactory(async () => rpc as never, cfg);
  const toolCalls = [{ id: "call-1", type: "function", function: { name: "memory", arguments: "{}" } }];

  const assembled = await context.assemble({
    sessionId: "test-session",
    userId: "test-user",
    messages: [
      { role: "user", content: "U".repeat(2200) },
      { role: "assistant", content: "short fallback", tool_calls: toolCalls },
    ],
    tokenBudget: 512,
  });

  assert.ok(assembled.estimatedTokens <= effectiveAssembleBudget(512));
  // User turn reinjection takes priority; when the fallback user dominates the
  // budget, downstream tool_calls may be dropped to preserve the user turn.
  assert.ok(assembled.messages.length >= 1);
  assert.equal(assembled.messages[0]?.role, "user");
  assert.equal(assembled.systemPromptAddition, "");
  assert.equal(
    assembled.promptAuthority,
    "assembled",
    "a budget-clamped exact source suffix must be the precheck authority",
  );
});

test("assemble triggers force compaction at dynamic 80% threshold before daemon assembly", async () => {
  const rpc = new StaticContractRpc();
  rpc.mockResponses.set("compact_session", { didCompact: true });
  rpc.mockResponses.set("assemble_context_internal", {
    messages: [{ role: "assistant", content: "ok" }],
    estimatedTokens: 32,
    systemPromptAddition:
      "<compacted_session_context>\nCompacted history\n</compacted_session_context>",
  });

  const cfg: PluginConfig = {
    rpcTimeoutMs: 1000,
    compactionThresholdFraction: 0.8,
  };
  const logger = createMemoryLogger();
  const context = buildContextEngineFactory(async () => rpc as never, cfg, logger);

  const sourceMessages = Array.from({ length: 60 }, (_, index) => ({
    role: index % 2 === 0 ? "user" : "assistant",
    content: `${index} ${"X".repeat(220)}`,
  }));
  const assembled = await context.assemble({
    sessionId: "test-session",
    userId: "test-user",
    messages: sourceMessages,
    tokenBudget: 3000,
  });

  const compactParams = rpc.getLastCall("compact_session");
  assert.ok(compactParams, "Expected compact_session to be called");
  assert.equal(compactParams.sessionId, "test-session");
  assert.equal(compactParams.force, true);
  assert.ok(compactParams.currentTokenCount >= 2400, "currentTokenCount above clamp threshold");

  const assembleParams = rpc.getLastCall("assemble_context_internal");
  assert.ok(assembleParams, "Expected assemble_context_internal to be called after compaction");

  assert.match(
    assembled.systemPromptAddition,
    /<compacted_session_context>/,
  );
  assert.equal(assembled.promptAuthority, "assembled");
  assert.ok(assembled.messages.length < sourceMessages.length);
  assert.doesNotMatch(JSON.stringify(assembled.messages), /"content":"ok"/);

  assert.equal(logger.warns.length, 0);
  assert.ok(logger.infos.some((message) => /predictive compaction trigger phase=assemble/.test(message)));
  assert.ok(logger.infos.some((message) => /predictive compaction completed phase=assemble/.test(message)));
});

test("assemble prefers authoritative currentTokenCount for predictive compaction", async () => {
  const rpc = new StaticContractRpc();
  rpc.mockResponses.set("compact_session", { didCompact: true });
  rpc.mockResponses.set("assemble_context_internal", {
    messages: [{ role: "assistant", content: "ok" }],
    estimatedTokens: 32,
    systemPromptAddition: "",
  });

  const cfg: PluginConfig = {
    rpcTimeoutMs: 1000,
    compactionThresholdFraction: 0.8,
  };
  const context = buildContextEngineFactory(async () => rpc as never, cfg);

  await context.assemble({
    sessionId: "test-session",
    userId: "test-user",
    messages: [{ role: "assistant", content: "small" }],
    tokenBudget: 3000,
    currentTokenCount: 2500,
  });

  const compactParams = rpc.getLastCall("compact_session");
  assert.ok(compactParams, "Expected compact_session to be called");
  assert.equal(compactParams.currentTokenCount, 2500);
  assert.equal(compactParams.force, true);
});

test("assemble keeps compactThreshold explicit override when compactSessionTokenBudget is zero", async () => {
  const rpc = new StaticContractRpc();
  rpc.mockResponses.set("compact_session", { didCompact: true });
  rpc.mockResponses.set("assemble_context_internal", {
    messages: [{ role: "assistant", content: "ok" }],
    estimatedTokens: 32,
    systemPromptAddition: "",
  });

  const context = buildContextEngineFactory(async () => rpc as never, {
    rpcTimeoutMs: 1000,
    compactThreshold: 3000,
    compactSessionTokenBudget: 0,
  });

  await context.assemble({
    sessionId: "test-session",
    userId: "test-user",
    messages: [{ role: "assistant", content: "small" }],
    tokenBudget: 262144,
    currentTokenCount: 3354,
  });

  const compactParams = rpc.getLastCall("compact_session");
  assert.ok(compactParams, "Expected explicit compactThreshold to trigger compaction");
  assert.equal(compactParams.currentTokenCount, 3354);
});

test("assemble blocks assembly when server declines over-budget compaction", async () => {
  const rpc = new StaticContractRpc();
  rpc.mockResponses.set("compact_session", { didCompact: false });
  rpc.mockResponses.set("assemble_context_internal", {
    messages: [{ role: "assistant", content: "recalled" }],
    estimatedTokens: 40,
    systemPromptAddition: "<recalled>x</recalled>",
  });

  const cfg: PluginConfig = {
    rpcTimeoutMs: 1000,
    compactionThresholdFraction: 0.8,
  };
  const logger = createMemoryLogger();
  const context = buildContextEngineFactory(async () => rpc as never, cfg, logger);

  const assembled = await context.assemble({
    sessionId: "test-session",
    userId: "test-user",
    messages: [{ role: "assistant", content: "X".repeat(12000) }],
    tokenBudget: 3000,
  });

  // When the daemon declines compaction while over budget, the engine
  // treats it as a blocking failure and falls back to budget-clamped context
  // instead of calling assemble_context_internal.
  const assembleCalls = rpc.calls.filter((call) => call.method === "assemble_context_internal");
  assert.equal(assembleCalls.length, 0, "assemble_context_internal must be blocked when compaction declines over budget");
  assert.ok(assembled.estimatedTokens <= effectiveAssembleBudget(3000));

  assert.ok(logger.infos.some((message) => /did not compact.*phase=assemble/.test(message)));

});

test("assemble blocks daemon assembly when predictive compaction fails", async () => {
  const rpc = new StaticContractRpc();
  rpc.mockResponses.set("compact_session", new Error("transaction conflict"));
  rpc.mockResponses.set("assemble_context_internal", {
    messages: [{ role: "assistant", content: "should-not-be-used" }],
    estimatedTokens: 9999,
    systemPromptAddition: "x",
  });

  const cfg: PluginConfig = {
    rpcTimeoutMs: 1000,
    compactionThresholdFraction: 0.8,
  };
  const context = buildContextEngineFactory(async () => rpc as never, cfg);

  const assembled = await context.assemble({
    sessionId: "test-session",
    userId: "test-user",
    messages: [{ role: "assistant", content: "Y".repeat(4000) }],
    tokenBudget: 3000,
    currentTokenCount: 2500,
  });

  assert.ok(assembled.estimatedTokens <= effectiveAssembleBudget(3000));
  const assembleCalls = rpc.calls.filter((call) => call.method === "assemble_context_internal");
  assert.equal(assembleCalls.length, 0, "assemble_context_internal must be blocked on compaction failure");
});

test("compact maps host budget requests onto legacy sidecar fields", async () => {
  const rpc = new StaticContractRpc();
  const cfg: PluginConfig = {
    rpcTimeoutMs: 1000,
    continuityMinTurns: 4,
    continuityTailBudgetTokens: 640,
    continuityPriorContextTokens: 320,
  };

  const context = buildContextEngineFactory(async () => rpc as never, cfg);

  await context.compact({
    sessionId: "test-session",
    force: true,
    tokenBudget: 2048,
  });

  const params = rpc.getLastCall("compact_session");
  assert.ok(params, "Expected compact_session to be called");
  assert.equal(params.sessionId, "test-session");
  assert.equal(params.force, true);
  assert.equal(params.targetSize, 2048);
  assert.equal(params.continuityMinTurns, 4);
  assert.equal(params.continuityTailBudgetTokens, 640);
  assert.equal(params.continuityPriorContextTokens, 320);
});

test("compact normalizes daemon compact response into SDK CompactResult", async () => {
  const rpc = new StaticContractRpc();
  rpc.mockResponses.set("compact_session", {
    didCompact: true,
    clustersFormed: 2,
    clustersDeclined: 1,
    turnsRemoved: 7,
    summaryMethod: "extractive",
    summaryText: "Compacted session history",
    meanConfidence: 0.91,
    tokensAfter: 4567,
  });

  const cfg: PluginConfig = { rpcTimeoutMs: 1000 };
  const context = buildContextEngineFactory(async () => rpc as never, cfg);

  const result = await context.compact({
    sessionId: "test-session",
    tokenBudget: 4567,
    currentTokenCount: 12345,
  });

  const params = rpc.getLastCall("compact_session");
  assert.ok(params, "Expected compact_session to be called");
  assert.equal(params.currentTokenCount, 12345);
  assert.equal(result.ok, true);
  assert.equal(result.compacted, true);
  assert.equal(result.reason, undefined);
  assert.equal(result.result?.summary, "Compacted session history");
  assert.equal(result.result?.tokensBefore, 12345);
  assert.equal(result.result?.tokensAfter, 4567);
  const details = result.result?.details as Record<string, unknown> | undefined;
  assert.equal(details?.clustersFormed, 2);
  assert.equal(details?.clustersDeclined, 1);
  assert.equal(details?.turnsRemoved, 7);
  assert.equal(details?.summaryMethod, "extractive");
  assert.equal(details?.meanConfidence, 0.91);
});

test("compact rejects token savings that still exceed the host budget", async () => {
  const rpc = new StaticContractRpc();
  rpc.mockResponses.set("compact_session", { didCompact: true, tokensAfter: 4567 });
  const context = buildContextEngineFactory(async () => rpc as never, { rpcTimeoutMs: 1000 });

  const result = await context.compact({
    sessionId: "test-session",
    tokenBudget: 2048,
    currentTokenCount: 12345,
  });

  assert.equal(result.ok, false);
  assert.equal(result.compacted, false);
  assert.equal(result.reason, "target_not_reached");
  assert.equal(result.result?.tokensAfter, 4567);
});

test("compact treats an already-compacted daemon session as a successful handoff", async () => {
  const rpc = new StaticContractRpc();
  rpc.mockResponses.set("compact_session", {
    didCompact: false,
    skippedNoNewTurns: true,
    lastCompactedTurn: 37n,
    totalTurns: 37n,
    tokenAccumulatorAfter: 0,
  });

  const context = buildContextEngineFactory(async () => rpc as never, { rpcTimeoutMs: 1000 });
  const result = await context.compact({
    sessionId: "already-compacted-session",
    tokenBudget: 2048,
    currentTokenCount: 12000,
  });

  assert.equal(result.ok, true);
  assert.equal(result.compacted, true);
  assert.equal(result.reason, undefined);
  const details = result.result?.details as Record<string, unknown> | undefined;
  assert.equal(details?.skippedNoNewTurns, true);
  assert.equal(details?.lastCompactedTurn, "37");
});

test("compact rejects empty sessionId to prevent accidental session rollover", async () => {
  const rpc = new StaticContractRpc();
  const cfg: PluginConfig = { rpcTimeoutMs: 1000 };
  const context = buildContextEngineFactory(async () => rpc as never, cfg);

  await assert.rejects(
    context.compact({
      sessionId: " ",
      tokenBudget: 2048,
    }),
    /requires a non-empty sessionId/i,
  );
  assert.equal(rpc.getLastCall("compact_session"), null);
});

test("compact omits invalid currentTokenCount values from the wire request", async () => {
  const rpc = new StaticContractRpc();
  const cfg: PluginConfig = { rpcTimeoutMs: 1000 };
  const context = buildContextEngineFactory(async () => rpc as never, cfg);

  await context.compact({
    sessionId: "test-session",
    tokenBudget: 2048,
    currentTokenCount: Number.NaN,
  });

  const params = rpc.getLastCall("compact_session");
  assert.ok(params, "Expected compact_session to be called");
  assert.equal("currentTokenCount" in params, false);
});

test("afterTurn forwards only post-prompt messages and strips prePromptMessageCount", async () => {
  const rpc = new StaticContractRpc();
  const cfg: PluginConfig = { rpcTimeoutMs: 1000 };

  const context = buildContextEngineFactory(async () => rpc as never, cfg);

  const mockMessages = [
    { role: "user", content: "m1" },
    { role: "assistant", content: "m2" },
  ];

  const sid = uniqueSessionId("at1");
  await context.afterTurn({
    sessionId: sid,
    userId: "test-user",
    messages: mockMessages,
    prePromptMessageCount: 1,
    isHeartbeat: false,
  });
  await flushIngestion(context);

  const params = rpc.getLastCall("after_turn_kernel");
  assert.ok(params, "Expected after_turn_kernel to be called");
  assert.equal(params.sessionId, sid);
  assert.equal(params.userId, "test-user");
  assert.equal("prePromptMessageCount" in params, false, "prePromptMessageCount must not leak to daemon");
  assert.equal(params.isHeartbeat, false);
  const msgs = (params.messages as any[]).map(({ id, ...rest }: any) => rest);
  assert.deepEqual(msgs, [mockMessages[1]]);
});

test("afterTurn forwards latest message when prePromptMessageCount consumes all messages", async () => {
  const rpc = new StaticContractRpc();
  const cfg: PluginConfig = { rpcTimeoutMs: 1000 };
  const logger = createMemoryLogger();

  const context = buildContextEngineFactory(async () => rpc as never, cfg, logger);

  const mockMessages = [
    { role: "assistant", content: "final answer that should still persist" },
  ];

  await context.afterTurn({
    sessionId: uniqueSessionId("at2"),
    userId: "test-user",
    messages: mockMessages,
    prePromptMessageCount: 1,
    isHeartbeat: false,
  });
  await flushIngestion(context);

  const params = rpc.getLastCall("after_turn_kernel");
  assert.ok(params, "Expected after_turn_kernel to be called");
  assert.equal("prePromptMessageCount" in params, false, "prePromptMessageCount must not leak to daemon");
  const msgs = (params.messages as any[]).map(({ id, ...rest }: any) => rest);
  assert.deepEqual(msgs, mockMessages);
  assert.ok(
    logger.warns.some((message) => /forwarding latest message for compatibility/.test(message)),
    "boundary fallback should emit an operator warning",
  );
});

test("afterTurn forwards all messages when prePromptMessageCount is absent", async () => {
  const rpc = new StaticContractRpc();
  const cfg: PluginConfig = { rpcTimeoutMs: 1000 };

  const context = buildContextEngineFactory(async () => rpc as never, cfg);

  const mockMessages = [
    { role: "user", content: "m1" },
    { role: "assistant", content: "m2" },
  ];

  await context.afterTurn({
    sessionId: uniqueSessionId("at3"),
    userId: "test-user",
    messages: mockMessages,
    isHeartbeat: false,
  });
  await flushIngestion(context);

  const params = rpc.getLastCall("after_turn_kernel");
  assert.ok(params, "Expected after_turn_kernel to be called");
  assert.equal(params.sessionId, uniqueSessionId("at3"));
  assert.equal(params.userId, "test-user");
  assert.equal("prePromptMessageCount" in params, false, "prePromptMessageCount must not leak to daemon");
  assert.equal(params.isHeartbeat, false);
  const msgs = (params.messages as any[]).map(({ id, ...rest }: any) => rest);
  assert.deepEqual(msgs, mockMessages);
});

test("afterTurn triggers predictive compaction from runtimeContext currentTokenCount", async () => {
  const rpc = new StaticContractRpc();
  rpc.mockResponses.set("compact_session", { didCompact: true });
  const cfg: PluginConfig = {
    rpcTimeoutMs: 1000,
    compactionThresholdFraction: 0.8,
  };
  const logger = createMemoryLogger();

  const context = buildContextEngineFactory(async () => rpc as never, cfg, logger);

  await context.afterTurn({
    sessionId: uniqueSessionId("at4"),
    userId: "test-user",
    messages: [
      { role: "user", content: "remember this" },
      { role: "assistant", content: "small" },
    ],
    prePromptMessageCount: 1,
    tokenBudget: 3000,
    runtimeContext: { currentTokenCount: 2800 },
  });
  await flushIngestion(context);

  const compactParams = rpc.getLastCall("compact_session");
  assert.ok(compactParams, "Expected compact_session to be called");
  assert.equal(compactParams.currentTokenCount, 2800);
  assert.equal(compactParams.force, true);
  assert.equal(logger.warns.length, 0);
  assert.ok(logger.infos.some((message) => /predictive compaction trigger phase=afterTurn/.test(message)));
  assert.ok(logger.infos.some((message) => /predictive compaction completed phase=afterTurn/.test(message)));
});

test("afterTurn does not trigger predictive compaction without authoritative currentTokenCount", async () => {
  const rpc = new StaticContractRpc();
  const cfg: PluginConfig = {
    rpcTimeoutMs: 1000,
    compactionThresholdFraction: 0.8,
  };

  const context = buildContextEngineFactory(async () => rpc as never, cfg);

  await context.afterTurn({
    sessionId: uniqueSessionId("at5"),
    userId: "test-user",
    messages: [
      { role: "user", content: "remember this" },
      { role: "assistant", content: "small" },
    ],
    prePromptMessageCount: 1,
    tokenBudget: 3000,
    runtimeContext: { currentTokenCount: Number.NaN },
  });
  await flushIngestion(context);

  assert.equal(rpc.getLastCall("compact_session"), null);
});

test("afterTurn triggers predictive compaction from oversized forwarded messages", async () => {
  const rpc = new StaticContractRpc();
  rpc.mockResponses.set("compact_session", { didCompact: true });
  const cfg: PluginConfig = {
    rpcTimeoutMs: 1000,
    compactionThresholdFraction: 0.8,
  };

  const context = buildContextEngineFactory(async () => rpc as never, cfg);

  await context.afterTurn({
    sessionId: uniqueSessionId("at6"),
    userId: "test-user",
    messages: [
      { role: "user", content: "please run the tool" },
      { role: "assistant", content: "x".repeat(12000) },
    ],
    prePromptMessageCount: 1,
    tokenBudget: 3000,
    runtimeContext: { currentTokenCount: Number.NaN },
  });
  await flushIngestion(context);

  const compactParams = rpc.getLastCall("compact_session");
  assert.ok(compactParams, "Expected compact_session to be called");
  // The oversized assistant message (~1000 tokens) pushes the resolved
  // token count above the 2000 clamp, triggering predictive compaction.
});
