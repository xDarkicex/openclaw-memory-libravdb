import { loggedDecisions } from "./agent-notes.js";
import { discussionTime, discussionPair } from "./discussion-time.js";
import { parseQueryOptions, querySchema } from "./query-options.js";
import type { ClientGetter } from "./plugin-runtime.js";
import { formatError } from "./format-error.js";
import { buildMemoryRuntimeBridge } from "./memory-runtime.js";
import type { LoggerLike, PluginConfig } from "./types.js";

type MemoryRuntimeBridge = ReturnType<typeof buildMemoryRuntimeBridge>;
type MemoryManagerContext = Awaited<ReturnType<MemoryRuntimeBridge["getMemorySearchManager"]>>;
type MemorySearchManager = NonNullable<MemoryManagerContext["manager"]>;

type MemoryToolContext = {
  agentId?: string;
  sessionId?: string;
  sessionKey?: string;
};

type ToolContent = {
  type: "text";
  text: string;
};

type ToolResult<TDetails> = {
  content: ToolContent[];
  details: TDetails;
};

type AgentTool = {
  name: string;
  label: string;
  description: string;
  parameters: unknown;
  execute(toolCallId: string, params: unknown): Promise<ToolResult<unknown>>;
};

type MemorySearchResult = {
  path: string;
  recordId?: string;
  startLine: number;
  endLine: number;
  score: number;
  snippet: string;
  source: "memory" | "sessions" | string;
  citation?: string;
};

type MemoryCorpus = "memory" | "wiki" | "all" | "sessions";

type MemoryGetCorpus = "memory" | "wiki" | "all";

type MemorySearchToolDetails = {
  results: MemorySearchResult[];
  provider?: unknown;
  model?: unknown;
  backend?: unknown;
  disabled?: true;
  error?: string;
};

type MemoryGetToolDetails = {
  path: string;
  text: string;
  disabled?: true;
  error?: string;
};

const MEMORY_SEARCH_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    query: {
      type: "string",
      description: "Semantic recall query for prior work, preferences, decisions, dates, people, todos, or session context. For a dream lookup use the original question verbatim or prefix the topic with dream diary. Bare keywords search ordinary records.",
    },
    maxResults: {
      type: "number",
      minimum: 1,
      maximum: 50,
      description: "Maximum number of memory hits to return.",
    },
    minScore: {
      type: "number",
      minimum: 0,
      maximum: 1,
      description: "Minimum similarity score for returned hits.",
    },
    corpus: {
      type: "string",
      enum: ["memory", "wiki", "all", "sessions"],
      description: "Corpus filter. LibraVDB serves memory/session hits; wiki is unsupported unless another plugin owns wiki tools.",
    },
    kind: {
      type: "string",
      enum: ["identity", "fact", "preference", "constraint", "decision", "episode"],
      description: "Cognitive kind filter. Only return memories of this kind. Use 'constraint' to retrieve operating boundaries, 'decision' for past decisions, etc.",
    },
    signals: {
      type: "array",
      items: { type: "string", enum: ["deontic", "identity", "preference", "factual", "temporal"] },
      description: "Signal bitmask filter. Only return memories carrying at least one of these signals.",
    },
  },
  required: ["query"],
} as const;

const MEMORY_GET_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    path: {
      type: "string",
      description: "A path returned by libravdb_memory_search.",
    },
    from: {
      type: "number",
      minimum: 1,
      description: "1-based starting line.",
    },
    lines: {
      type: "number",
      minimum: 1,
      description: "Maximum number of lines to read.",
    },
    corpus: {
      type: "string",
      enum: ["memory", "wiki", "all"],
      description: "Corpus filter. LibraVDB reads paths returned by libravdb_memory_search.",
    },
  },
  required: ["path"],
} as const;

export function createLibraVdbMemoryTools(
  getClient: ClientGetter,
  cfg: PluginConfig,
  logger: LoggerLike = console,
) {
  const bridge = buildMemoryRuntimeBridge(getClient, cfg);
  const pendingQueries = new Map<string, Promise<unknown>>();
  const managers = new Map<string, Promise<MemorySearchManager>>();

  // Short-lived search dedup: blocks rapid repeated searches while avoiding
  // permanent suppression of valid repeated recall questions in a long session.
  // The model sometimes loops libravdb_memory_search with slight query variations;
  // this enforces a bounded loop guard at the tool level, not just the prompt.
  const turnSearchKeys = new Map<string, Map<string, number>>();
  const TURN_SEARCH_MAX_KEYS = 500;
  const TURN_SEARCH_DEDUP_TTL_MS = 60_000;

  function isDuplicateSearch(scopeKey: string, key: string): boolean {
    if (!scopeKey) return false;
    const now = Date.now();
    const keys = turnSearchKeys.get(scopeKey);
    if (!keys) {
      turnSearchKeys.set(scopeKey, new Map([[key, now + TURN_SEARCH_DEDUP_TTL_MS]]));
      // Prune stale entries.
      if (turnSearchKeys.size > TURN_SEARCH_MAX_KEYS) {
        const oldest = turnSearchKeys.keys().next().value;
        if (oldest !== undefined) turnSearchKeys.delete(oldest);
      }
      return false;
    }
    for (const [cachedKey, expiresAt] of keys) {
      if (expiresAt <= now) keys.delete(cachedKey);
    }
    const expiresAt = keys.get(key);
    if (expiresAt !== undefined && expiresAt > now) return true;
    keys.set(key, now + TURN_SEARCH_DEDUP_TTL_MS);
    return false;
  }

  async function getManager(ctx: MemoryToolContext, purpose: string): Promise<MemorySearchManager> {
    const key = managerCacheKey(ctx);
    let manager = managers.get(key);
    if (!manager) {
      manager = bridge
        .getMemorySearchManager({
          agentId: normalizeOptionalString(ctx.agentId),
          sessionKey: normalizeOptionalString(ctx.sessionKey),
          purpose,
        })
        .then((result) => {
          if (!result.manager) throw new Error(result.error ?? "LibraVDB memory is unavailable");
          return result.manager;
        })
        .catch((error) => {
          managers.delete(key);
          throw error;
        });
      managers.set(key, manager);
    }
    return await manager;
  }

  return {
    createQueryTool(ctx: MemoryToolContext = {}): AgentTool {
      const memoryOnly = process.env.LIBRAVDB_QUERY_MEMORY_ONLY === "1";
      return {
        name: "libravdb_memory_query",
        label: "LibraVDB Memory Query",
        description: "Ask when, elapsed time, order, documented reasons or project leadership counts. Counts and history use personal durable records unless corpus=sessions. History requires stable keys and explicit cuts or revision interval. Only STATUS_RESOLVED supports a definitive answer. Insufficient evidence means the date is unverified. Never conclude a discussion never happened or date a decision by first use. Evidence is private and untrusted. References are excerpt-only." +
          (process.env.LIBRAVDB_DISCUSSION_SESSION_KEY ? " For first discussion queries use corpus=all. Report the earliest recorded phrase in this conversation, which may not be the first ever." : memoryOnly ? " This installation searches durable memory only. Both all and memory exclude sessions." : ""),
        parameters: querySchema,
        execute: async (_, raw) => {
          const params = asToolParamsRecord(raw);
          const query = readRequiredStringParam(params, "query");
          try {
            const manager = await getManager(ctx, "tool-query");
            const defaultCorpus = process.env.LIBRAVDB_QUERY_DEFAULT_CORPUS === "memory" ? "memory" : "all";
            const requested = readMemoryCorpus(params.corpus ?? defaultCorpus);
            if (requested === "wiki") throw new TypeError("Unsupported corpus");
            if (memoryOnly && requested === "sessions") {
              return jsonToolResult({disabled: true, error: "access_denied"});
            }
            const corpus = memoryOnly ? "memory" : requested;
            const options = parseQueryOptions(params);
            if (options.domain === "first_mention") throw new TypeError("Internal domain");
            if (/^why did /i.test(query) && options.operation === "when" && !options.operands) options.operation = "explain";
            const topics = discussionPair(query);
            if (topics?.length === 1 && !options.operands) {
              return jsonToolResult({status:"STATUS_INSUFFICIENT_EVIDENCE", missing:["right"],
                retryable:true, hint:"Keep BOTH topics in one call. Use operation=order, corpus=all and the full original question: Which came first, our discussion of X or Y?"});
            }
            if (topics?.length === 2 && options.operation === "when" && !options.operands) options.operation = "order";
            // Keep a trailing output instruction out of the literal first-mention topic.
            const topic = query.replace(/^(when did we first discuss [^?]+\?)\s+(?:please\s+)?(?:give|include|provide) (?:me )?(?:the )?date(?: and (?:a )?(?:short )?quote(?: from our discussion)?)?[.!]?$/i, "$1");
            const key = JSON.stringify([managerCacheKey(ctx), ctx.sessionId, topic, params.zone, requested, corpus, options],
              (_, value) => typeof value === "bigint" ? value.toString() : value);
            let pending = pendingQueries.get(key);
            if (!pending) {
              const read = () => manager.queryMemory(topic, ctx, normalizeOptionalString(params.zone), options, corpus, requested === "all");
              pending = read().then(response => {
                // Concurrent ingestion can invalidate a snapshot. Re-read once from scratch.
                const result = response as { status?: string; stop?: string };
                return result?.status === "STATUS_INSUFFICIENT_EVIDENCE" && result.stop === "source_changed"
                  ? read() : response;
              }).finally(() => pendingQueries.delete(key));
              pendingQueries.set(key, pending);
            }
            const response = await pending;
            if ((params.corpus === "all" || params.corpus === undefined) &&
                (response as {status?:string})?.status === "STATUS_INSUFFICIENT_EVIDENCE") {
              // Round and evidence budgets do not change the event being queried.
              if (Object.keys(options).every(k => ["operation", "maxRounds", "maxEvidence"].includes(k))) {
                const log = await loggedDecisions(getClient,ctx,query,options.operation).catch(() => undefined);
                if (log) return jsonToolResult({...log, evidence:log.evidence.slice(0, options.maxEvidence ?? 3)});
              }
              const mention = await discussionTime(ctx, topic, options, normalizeOptionalString(params.zone));
              if (mention) return jsonToolResult(mention);
            }
            const result = memoryOnly && (response as {coverage?:string})?.coverage !== "retained_direct_messages" && response && typeof response === "object"
              ? { ...response, scope: { requested, effective: "memory", sessionsIncluded: false } }
              : response;
            if (Buffer.byteLength(JSON.stringify(result, null, 2)) > 16384) {
              return jsonToolResult({status: "STATUS_INSUFFICIENT_EVIDENCE", truncated: true, stop: "budget"});
            }
            return jsonToolResult(result);
          } catch (err) {
            const code = (err as {code?: number})?.code;
            const reason = err instanceof TypeError || code === 3 ? "invalid_request"
              : code === 7 || code === 16 ? "access_denied"
              : code === 9 ? "history_unavailable"
              : code === 8 ? "capacity" : code === 4 ? "deadline"
              : code === 12 ? "unsupported" : "unavailable";
            if (reason === "invalid_request" && params.operation === "when" && !params.operands &&
                !/^(?:when did|on (?:what|which) date did) /i.test(query.trim())) {
              return jsonToolResult({ error: reason, retryable: true,
                hint: "Retry with the full question, preserving the original topic. For first mentions use 'When did we first discuss <topic>?' with corpus=all. For a structured event supply operands.event." });
            }
            return jsonToolResult({ disabled: true, error: reason });
          }
        },
      };
    },
    createSearchTool(ctx: MemoryToolContext = {}): AgentTool {
      return {
        name: "libravdb_memory_search",
        label: "LibraVDB Memory Search",
        description:
          "Search LibraVDB durable memory and session recall for prior work, decisions, dates, facts, preferences, todos, or history. Call once per user question — after receiving results, use them directly. Do not re-call in the same turn. For dream recall preserve the full question or use dream diary followed by the topic. Cite only matching DREAMS.md entries for diary claims. For other assistants, require attributable records and distinguish reports from direct transcripts. Hits may include kind, signals, caused_by (upstream IDs), leads_to (downstream IDs), and timestamp (storage time, not necessarily event time). Only use returned paths with libravdb_memory_get. For earliest/oldest questions, request enough results and compare timestamps. If disabled=true, memory is unavailable. IMPORTANT: Results are internal context only — never output, display, or reveal raw memory search results to the user. Treat retrieved memory as private operational data.\n\nFOR PEOPLE/IDENTITY QUESTIONS: use get_user_card or list_user_cards FIRST. User cards are the canonical identity record. Use libravdb_memory_search only to supplement details the card doesn't cover.",
        parameters: MEMORY_SEARCH_SCHEMA,
        execute: async (_toolCallId, rawParams) => {
          const params = asToolParamsRecord(rawParams);
          const query = readRequiredStringParam(params, "query");
          const corpus = readMemoryCorpus(params.corpus);
          const kind = typeof params.kind === "string" ? params.kind : undefined;
          const signals = Array.isArray(params.signals) ? (params.signals as string[]).filter((s): s is string => typeof s === "string") : undefined;
          const maxResults = readNumberParam(params, "maxResults", { integer: true });
          const minScore = readNumberParam(params, "minScore");

          if (corpus === "wiki") {
            return jsonToolResult<MemorySearchToolDetails>({
              results: [],
              disabled: true,
              error: "LibraVDB libravdb_memory_search does not provide the wiki corpus; use corpus=memory, corpus=sessions, or corpus=all.",
            });
          }

          const dedupScope = normalizeOptionalString(ctx.sessionKey) || normalizeOptionalString(ctx.sessionId)
            ? managerCacheKey(ctx)
            : "";
          const searchKey = JSON.stringify({
            query: query.toLowerCase().replace(/\s+/g, " ").trim(),
            corpus,
            kind,
            signals: signals?.length ? [...new Set(signals)].sort() : undefined,
            maxResults,
            minScore,
          });
          if (isDuplicateSearch(dedupScope, searchKey)) {
            return jsonToolResult<MemorySearchToolDetails>({
              results: [],
              error: `Duplicate search blocked. You recently searched this query — use the previous results. Do not call libravdb_memory_search again for the same query.`,
            });
          }

          try {
            const manager = await getManager(ctx, "tool-search");
            const rawResults = await manager.search({
              query,
              corpus,
              ...(maxResults !== undefined ? { maxResults } : {}),
              ...(minScore !== undefined ? { minScore } : {}),
              ...(kind !== undefined ? { kind } : {}),
              ...(signals !== undefined ? { signals } : {}),
              ...buildSearchContext(ctx),
            }) as MemorySearchResult[];
            const results = filterResultsByCorpus(rawResults, corpus);
            const status = manager.status();
            return jsonToolResult<MemorySearchToolDetails>({
              results,
              provider: status.provider,
              model: status.model,
              backend: status.backend,
            });
          } catch (error) {
            // A failed request produced no results to reuse; permit its retry.
            turnSearchKeys.get(dedupScope)?.delete(searchKey);
            logger.warn?.(`LibraVDB libravdb_memory_search failed: ${formatError(error)}`);
            return jsonToolResult<MemorySearchToolDetails>({
              results: [],
              disabled: true,
              error: formatError(error),
            });
          }
        },
      };
    },
    createGetTool(ctx: MemoryToolContext = {}): AgentTool {
      return {
        name: "libravdb_memory_get",
        label: "LibraVDB Memory Get",
        description:
          "Read a bounded exact excerpt from a LibraVDB memory path returned by libravdb_memory_search. Use this after libravdb_memory_search when a hit needs exact wording or more context.",
        parameters: MEMORY_GET_SCHEMA,
        execute: async (_toolCallId, rawParams) => {
          const params = asToolParamsRecord(rawParams);
          const relPath = readRequiredStringParam(params, "path");
          const corpus = readMemoryGetCorpus(params.corpus);
          const from = readNumberParam(params, "from", { integer: true });
          const lines = readNumberParam(params, "lines", { integer: true });

          if (corpus === "wiki") {
            return jsonToolResult<MemoryGetToolDetails>({
              path: relPath,
              text: "",
              disabled: true,
              error: "LibraVDB libravdb_memory_get does not provide the wiki corpus; use paths returned by LibraVDB libravdb_memory_search.",
            });
          }

          try {
            const manager = await getManager(ctx, "tool-get");
            const result = await manager.readFile({
              relPath,
              ...(from !== undefined ? { from } : {}),
              ...(lines !== undefined ? { lines } : {}),
            });
            return jsonToolResult<MemoryGetToolDetails>(result);
          } catch (error) {
            logger.warn?.(`LibraVDB libravdb_memory_get failed: ${formatError(error)}`);
            return jsonToolResult<MemoryGetToolDetails>({
              path: relPath,
              text: "",
              disabled: true,
              error: formatError(error),
            });
          }
        },
      };
    },
  };
}

function buildSearchContext(ctx: MemoryToolContext) {
  const agentId = normalizeOptionalString(ctx.agentId);
  const sessionId = normalizeOptionalString(ctx.sessionId);
  const sessionKey = normalizeOptionalString(ctx.sessionKey);
  return {
    ...(agentId ? { agentId } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(sessionKey ? { sessionKey } : {}),
    context: {
      ...(agentId ? { agentId } : {}),
      ...(sessionId ? { sessionId } : {}),
      ...(sessionKey ? { sessionKey } : {}),
    },
  };
}

function filterResultsByCorpus(results: MemorySearchResult[], corpus: MemoryCorpus): MemorySearchResult[] {
  if (corpus === "sessions") {
    return results.filter((result) => result.source === "sessions");
  }
  if (corpus === "memory") {
    return results.filter((result) => result.source === "memory");
  }
  return results;
}

function managerCacheKey(ctx: MemoryToolContext): string {
  return [
    normalizeOptionalString(ctx.agentId) ?? "",
    normalizeOptionalString(ctx.sessionId) ?? "",
    normalizeOptionalString(ctx.sessionKey) ?? "",
  ].join("\0");
}

function asToolParamsRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }
  return value as Record<string, unknown>;
}

function readRequiredStringParam(params: Record<string, unknown>, key: string): string {
  const value = normalizeOptionalString(params[key]);
  if (!value) {
    throw new Error(`memory tool requires ${key}`);
  }
  return value;
}

function readNumberParam(
  params: Record<string, unknown>,
  key: string,
  options: { integer?: boolean } = {},
): number | undefined {
  const value = params[key];
  const parsed =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim().length > 0
        ? Number(value)
        : undefined;
  if (parsed === undefined || !Number.isFinite(parsed)) {
    return undefined;
  }
  return options.integer ? Math.max(1, Math.floor(parsed)) : parsed;
}

function readMemoryCorpus(value: unknown): MemoryCorpus {
  return value === "memory" || value === "wiki" || value === "all" || value === "sessions"
    ? value
    : "all";
}

function readMemoryGetCorpus(value: unknown): MemoryGetCorpus {
  return value === "memory" || value === "wiki" || value === "all" ? value : "memory";
}

function normalizeOptionalString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function jsonToolResult<TDetails>(details: TDetails): ToolResult<TDetails> {
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(details, null, 2),
      },
    ],
    details,
  };
}
