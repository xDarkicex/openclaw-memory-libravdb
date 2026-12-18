import { TenantSearch } from "./tenant-search.js";
import { createPromiseClient } from "@connectrpc/connect";
import type { CallOptions, Interceptor } from "@connectrpc/connect";
import type { PartialMessage } from "@bufbuild/protobuf";
import { createGrpcTransport, Http2SessionManager } from "@connectrpc/connect-node";
import { LibravDB } from "@xdarkicex/libravdb-contracts/client";
import { createHmac } from "node:crypto";
import fs from "node:fs";
import type { LoggerLike } from "./types.js";
import { formatError } from "./format-error.js";
import { decodeRecordReference, encodeRecordReference, type RoutedSearchResult } from "./record-reference.js";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import type {
  AfterTurnKernelRequest,
  AfterTurnKernelResponse,
  BeforeTurnKernelRequest,
  BeforeTurnKernelResponse,
  AssembleContextInternalRequest,
  AssembleContextInternalResponse,
  BootstrapSessionKernelRequest,
  BootstrapSessionKernelResponse,
  CompactSessionRequest,
  CompactSessionResponse,
  DeleteAuthoredDocumentRequest,
  DeleteAuthoredDocumentResponse,
  DreamPromotionResponse,
  ExportMemoryRequest,
  ExportMemoryResponse,
  FlushNamespaceRequest,
  FlushNamespaceResponse,
  FlushRequest,
  FlushResponse,
  HealthRequest,
  HealthResponse,
  IngestMarkdownDocumentRequest,
  IngestMarkdownDocumentResponse,
  IngestMessageKernelRequest,
  IngestMessageKernelResponse,
  EnsureCollectionsRequest,
  InsertTextRequest,
  DeleteRequest,
  ListByMetaRequest,
  ListByMetaResponse,
  ListCollectionRequest,
  ListCollectionResponse,
  ListLifecycleJournalRequest,
  ListLifecycleJournalResponse,
  MarkMemorySupersededRequest,
  MarkMemorySupersededResponse,
  MemoryStatusRequest,
  MemoryStatusResponse,
  PromoteDreamEntriesRequest,
  RankCandidatesRequest,
  RankCandidatesResponse,
  RebuildIndexRequest,
  RebuildIndexResponse,
  ReindexAuthoredDocumentRequest,
  ReindexAuthoredDocumentResponse,
  SearchTextCollectionsRequest,
  SearchTextRequest,
  SearchTextResponse,
  SessionLifecycleHintRequest,
  SessionLifecycleHintResponse,
  SummarizeMessagesRequest,
  SummarizeMessagesResponse,
  ExpandSummaryRequest,
  ExpandSummaryResponse,
  UpsertUserCardRequest,
  UpsertUserCardResponse,
  GetUserCardRequest,
  GetUserCardResponse,
} from "@xdarkicex/libravdb-contracts";

export interface QueryOptions {
  referenceTime?: string;
  operation?: string;
  operands?: Record<string, string>;
  unit?: string;
  domain?: string;
  predicate?: string;
  maxEvidence?: number;
  maxRounds?: number;
  kind?: string;
  signals?: string[];
  constraints?: Array<{op: string; left: string; right: string}>;
  history?: {keys: string[]; left?: QueryCut; right?: QueryCut; from?: string; until?: string};
}
export interface QueryCut {
  knowledge?: {case: "knownLsn"; value: bigint} | {case: "knownAt"; value: string};
  validAt?: string;
}

export interface LibravDBClientOptions {
  endpoint?: string;
  secret?: string;
  timeoutMs?: number;
  tlsCaPath?: string;
  tlsMode?: "auto" | "tls" | "insecure";
  tlsClientCertPath?: string;
  tlsClientKeyPath?: string;
  /** Stable tenant key for multi-agent DB routing. Attached as the
   *  `libravdb-tenant-key` gRPC metadata header on every call. */
  tenantKey?: string;
}

export function resolveClientEndpoint(configuredEndpoint?: string): string {
  if (configuredEndpoint && configuredEndpoint !== "auto") return configuredEndpoint;
  if (process.env.LIBRAVDB_GRPC_ENDPOINT) return process.env.LIBRAVDB_GRPC_ENDPOINT;

  if (process.platform === "win32") return "tcp:127.0.0.1:37421";

  const sockName = "libravdb.sock";
  const candidateDirs = [
    path.join(os.homedir(), ".libravdbd", "run"),
    "/opt/homebrew/var/libravdbd/run",
    "/usr/local/var/libravdbd/run",
    "/var/run/libravdbd",
    "/run/libravdbd",
  ];

  for (const dir of candidateDirs) {
    const fullPath = path.join(dir, sockName);
    if (fs.existsSync(fullPath)) return `unix:${fullPath}`;
  }
  return `unix:${path.join(os.homedir(), ".libravdbd", "run", sockName)}`;
}

export function isLegacyJsonRpcHealthResponse(payload: string): boolean {
  try {
    const parsed = JSON.parse(payload.trim()) as { jsonrpc?: unknown; result?: { ok?: unknown } };
    return parsed.jsonrpc === "2.0" && parsed.result?.ok === true;
  } catch {
    return false;
  }
}

export async function detectLegacyJsonRpcDaemon(endpoint: string, timeoutMs = 500): Promise<boolean> {
  if (!endpoint.startsWith("unix:")) {
    return false;
  }
  const socketPath = endpoint.slice(5);
  if (!socketPath) {
    return false;
  }

  return await new Promise<boolean>((resolve) => {
    let settled = false;
    let response = "";
    const socket = net.createConnection(socketPath);
    const finish = (value: boolean) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      socket.removeAllListeners();
      socket.destroy();
      resolve(value);
    };
    const timer = setTimeout(() => finish(false), Math.max(1, timeoutMs));
    timer.unref?.();

    socket.setEncoding("utf8");
    socket.on("connect", () => {
      socket.write('{"jsonrpc":"2.0","id":1,"method":"health","params":{}}\n');
    });
    socket.on("data", (chunk) => {
      response += chunk;
      if (isLegacyJsonRpcHealthResponse(response)) {
        finish(true);
      } else if (response.length > 4096) {
        finish(false);
      }
    });
    socket.on("end", () => finish(isLegacyJsonRpcHealthResponse(response)));
    socket.on("close", () => finish(isLegacyJsonRpcHealthResponse(response)));
    socket.on("error", () => finish(false));
  });
}

type PromiseClient = ReturnType<typeof createPromiseClient<typeof LibravDB>>;

// ---------------------------------------------------------------------------
// Extracted for testability — exported so tests can exercise the nonce
// lifecycle state machine directly without mocking Connect-ES internals.
// ---------------------------------------------------------------------------

interface RpcMutex {
  current: Promise<void>;
  lock(): Promise<() => void>;
}

function createRpcMutex(): RpcMutex {
  return {
    current: Promise.resolve(),
    async lock() {
      let release!: () => void;
      const p = new Promise<void>(r => release = r);
      const prev = this.current;
      this.current = prev.then(() => p);
      await prev;
      return release;
    }
  };
}

export interface AuthInterceptorState {
  readonly secret: string | undefined;
  nonceHex: string | undefined;
  bootstrap(signal?: AbortSignal): Promise<void>;
  readonly rpcMutex: RpcMutex;
}

async function acquireRpcLock(mutex: RpcMutex, signal?: AbortSignal): Promise<() => void> {
  signal?.throwIfAborted();
  const pending = mutex.lock();
  if (!signal) return pending;

  return await new Promise<() => void>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    pending.then((release) => {
      signal.removeEventListener("abort", onAbort);
      if (signal.aborted) {
        // Preserve the nonce queue's ordering, but release this abandoned
        // slot as soon as the preceding call has finished.
        release();
        return;
      }
      resolve(release);
    }, (error) => {
      signal.removeEventListener("abort", onAbort);
      reject(error);
    });
    if (signal.aborted) onAbort();
  });
}

export function createAuthInterceptor(
  state: AuthInterceptorState,
): Interceptor {
  return (next) => async (req) => {
    // Health does not participate in the nonce chain — bypass the
    // mutex entirely so recovery can call Health without deadlocking.
    if (req.method.name === "Health" || !state.secret) {
      return next(req);
    }

    const release = await acquireRpcLock(state.rpcMutex, req.signal);
    try {
      req.signal?.throwIfAborted();
      // Lost the nonce? Recover inside the lock so queued requests
      // wait for the chain to be restored instead of failing spuriously.
      if (state.secret && !state.nonceHex) {
        await state.bootstrap(req.signal);
        if (!state.nonceHex) {
          throw new Error("LibraVDB: bootstrap handshake did not return a nonce");
        }
      }

      if (state.secret && state.nonceHex) {
        const hmac = createHmac("sha256", state.secret);
        hmac.update(state.nonceHex);
        req.header.set("x-libravdb-nonce", state.nonceHex);
        req.header.set("x-libravdb-auth", hmac.digest("hex"));
      }

      let res;
      try {
        res = await next(req);
      } catch (error) {
        if (state.secret && state.nonceHex) {
          state.nonceHex = undefined;
        }
        throw error;
      }

      if (state.secret) {
        const nextNonce = res.header.get("x-libravdb-nonce") || res.trailer.get("x-libravdb-nonce");
        if (nextNonce) {
          state.nonceHex = nextNonce;
        } else {
          state.nonceHex = undefined;
        }
      }
      return res;
    } finally {
      release();
    }
  };
}

export class LibravDBClient {
  private client: PromiseClient;
  private readonly sessionManager: Http2SessionManager;
  private readonly secret: string | undefined;
  private readonly endpoint: string;
  private readonly legacyProbeTimeoutMs: number;
  private nonceHex: string | undefined;
  private closed = false;
  private tenantKey: string | undefined;
  private readTenants: string[] = [];
  private readonly tenantSearch = new TenantSearch();

  constructor(options: LibravDBClientOptions = {}) {
    this.secret = options.secret ?? loadSecretFromEnv();

    const rawEndpoint = resolveClientEndpoint(options.endpoint);
    this.endpoint = rawEndpoint;
    this.legacyProbeTimeoutMs = Math.min(options.timeoutMs ?? 30000, 1000);
    const isUnix = rawEndpoint.startsWith("unix:");
    const socketPath = isUnix ? rawEndpoint.slice(5) : undefined;
    const credMode = resolveCredentialMode(rawEndpoint, options.tlsMode);
    const isInsecure = isUnix || credMode === "insecure";
    const targetUrl = isUnix 
      ? "http://localhost" 
      : rawEndpoint.replace(/^tcp:/, isInsecure ? "http://" : "https://");

    let rootCerts: Buffer | null = null;
    let clientKey: Buffer | null = null;
    let clientCert: Buffer | null = null;

    if (!isInsecure && options.tlsCaPath) {
      rootCerts = fs.readFileSync(options.tlsCaPath);
    }
    if (!isInsecure && options.tlsClientCertPath && options.tlsClientKeyPath) {
      clientCert = fs.readFileSync(options.tlsClientCertPath);
      clientKey = fs.readFileSync(options.tlsClientKeyPath);
    }

    const rpcMutex = createRpcMutex();
    const self = this;

    const authInterceptor = createAuthInterceptor({
      secret: this.secret,
      get nonceHex() { return self.nonceHex; },
      set nonceHex(v: string | undefined) { self.nonceHex = v; },
      bootstrap: (signal) => self.bootstrapHandshake({ signal }),
      rpcMutex,
    });

    this.tenantKey = options.tenantKey;

    const interceptors: Interceptor[] = [];
    interceptors.push((next) => async (req) => {
      if (self.tenantKey && !req.header.has("libravdb-tenant-key")) {
        req.header.set("libravdb-tenant-key", self.tenantKey);
      }
      const tenant = req.header.get("libravdb-tenant-key") ?? "";
      const response = await next(req);
      if (!response.stream && (req.method.name === "SearchText" || req.method.name === "SearchTextCollections")) {
        for (const item of (response.message as SearchTextResponse).results) {
          (item as RoutedSearchResult).sourceTenant = tenant;
        }
      }
      return response;
    });
    interceptors.push(authInterceptor);
    interceptors.push((next) => async (req) => {
      self.guardOpen();
      return next(req);
    });

    this.sessionManager = new Http2SessionManager(targetUrl, undefined,
      isUnix
        ? { createConnection: () => net.connect(socketPath!) } as any
        : {
            ...(rootCerts ? { ca: rootCerts } : {}),
            ...(clientKey ? { key: clientKey } : {}),
            ...(clientCert ? { cert: clientCert } : {}),
            ...(isInsecure ? { rejectUnauthorized: false } : {}),
          });
    const transport = createGrpcTransport({
      baseUrl: targetUrl,
      httpVersion: "2",
      sessionManager: this.sessionManager,
      defaultTimeoutMs: options.timeoutMs ?? 30000,
      interceptors,
    });

    this.client = createPromiseClient(LibravDB, transport);
  }

  async bootstrapHandshake(opts?: Pick<CallOptions, "signal" | "timeoutMs">): Promise<void> {
    this.guardOpen();
    try {
      await this.client.health(
        { service: "" },
        {
          ...opts,
          onHeader: (headers) => {
            const nonce = headers.get("x-libravdb-nonce");
            if (nonce) this.nonceHex = nonce;
          },
        },
      );
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      if (detail.includes("Protocol error") && await detectLegacyJsonRpcDaemon(this.endpoint, this.legacyProbeTimeoutMs)) {
        throw new Error(
          `LibraVDB: failed to handshake with daemon: ${detail}. ` +
          "The endpoint answered legacy JSON-RPC health; this plugin requires a gRPC-compatible libravdbd daemon. " +
          "Update or restart libravdbd with gRPC support, or pin the plugin to a daemon-compatible release.",
        );
      }
      throw new Error(
        `LibraVDB: failed to handshake with daemon: ${detail}`,
      );
    }
  }

  private guardOpen(): void {
    if (this.closed) {
      throw new Error("LibravDB client is closed");
    }
  }

  /** Update the default tenant for subsequent gRPC calls.
   *  This does not bind queued application work to a particular agent. */
  setTenantKey(key: string): void {
    this.tenantKey = key;
  }

  /** Set additional tenants to search across. Only used by searchTextCollections.
   *  Empty by default — zero overhead for single-tenant setups. */
  setReadTenants(tenants: string[]): void {
    this.readTenants = [...tenants];
  }

  // ── Session lifecycle ────────────────────────────────────────────

  async health(req: PartialMessage<HealthRequest> = {}): Promise<HealthResponse> {
    this.guardOpen();
    return this.client.health(req);
  }

  async status(req: PartialMessage<MemoryStatusRequest> = {}): Promise<MemoryStatusResponse> {
    this.guardOpen();
    return this.client.status(req);
  }

  async flush(req: PartialMessage<FlushRequest> = {}): Promise<FlushResponse> {
    this.guardOpen();
    return this.client.flush(req);
  }

  async sessionLifecycleHint(
    req: PartialMessage<SessionLifecycleHintRequest>,
  ): Promise<SessionLifecycleHintResponse> {
    this.guardOpen();
    return this.client.sessionLifecycleHint(req);
  }

  async listLifecycleJournal(
    req: PartialMessage<ListLifecycleJournalRequest>,
  ): Promise<ListLifecycleJournalResponse> {
    this.guardOpen();
    return this.client.listLifecycleJournal(req);
  }

  // ── Ingest ───────────────────────────────────────────────────────

  async ingestMarkdownDocument(
    req: PartialMessage<IngestMarkdownDocumentRequest>,
  ): Promise<IngestMarkdownDocumentResponse> {
    this.guardOpen();
    return this.client.ingestMarkdownDocument(req);
  }

  async promoteDreamEntries(
    req: PartialMessage<PromoteDreamEntriesRequest>,
  ): Promise<DreamPromotionResponse> {
    this.guardOpen();
    return this.client.promoteDreamEntries(req);
  }

  async reindexAuthoredDocument(
    req: PartialMessage<ReindexAuthoredDocumentRequest>,
  ): Promise<ReindexAuthoredDocumentResponse> {
    this.guardOpen();
    return this.client.reindexAuthoredDocument(req);
  }

  async deleteAuthoredDocument(
    req: PartialMessage<DeleteAuthoredDocumentRequest>,
  ): Promise<DeleteAuthoredDocumentResponse> {
    this.guardOpen();
    return this.client.deleteAuthoredDocument(req);
  }

  async markMemorySuperseded(
    req: PartialMessage<MarkMemorySupersededRequest>,
  ): Promise<MarkMemorySupersededResponse> {
    this.guardOpen();
    return this.client.markMemorySuperseded(req);
  }

  // ── Search / query ───────────────────────────────────────────────

  async queryMemory(query: string, collections: string[], zone?: string, options: QueryOptions = {}): Promise<unknown> {
    this.guardOpen();
    if (!collections.length || this.readTenants.some(t => t !== this.tenantKey)) {
      throw new Error("Temporal query requires a single authorized scope.");
    }
    // The released contracts may predate this optional RPC.
    const client = this.client as typeof this.client & {
      queryMemory?: (request: {query: string; collections: string[]; zone?: string}) =>
        Promise<{toJson(): unknown}>;
    };
    if (!client.queryMemory) throw new Error("Temporal query unavailable.");
    const response = await client.queryMemory({...options, query, collections, ...(zone ? {zone} : {})});
    return response.toJson();
  }

  private readonly mentionPages = new Set<string>();
  async insertMentionPage(collection:string,id:string,text:string) {
    this.guardOpen();
    const key=collection+":"+id;
    if (this.mentionPages.has(key)) return;
    const result=await this.client.insertText({collection:"_internal:mentions:"+collection,id,text});
    if (!result.ok) throw new Error("Mention ingestion unavailable");
    if (this.mentionPages.size >= 256) this.mentionPages.clear();
    this.mentionPages.add(key);
  }

  async insertAgentNote(id: string, text: string, metadata: Record<string, unknown>) {
    this.guardOpen();
    const result = await this.client.insertText({
      collection: "agent_notes", id, text, metadataJson: new TextEncoder().encode(JSON.stringify(metadata)),
    });
    if (!result.ok) throw new Error("Note write rejected");
  }

  async searchText(req: PartialMessage<SearchTextRequest>, opts?: CallOptions): Promise<SearchTextResponse> {
    this.guardOpen();
    return this.client.searchText(req, opts);
  }

  async ensureCollections(req: PartialMessage<EnsureCollectionsRequest>, opts?: CallOptions) {
    this.guardOpen();
    return this.client.ensureCollections(req, opts);
  }

  async insertText(req: PartialMessage<InsertTextRequest>, opts?: CallOptions) {
    this.guardOpen();
    return this.client.insertText(req, opts);
  }

  async deleteText(req: PartialMessage<DeleteRequest>, opts?: CallOptions) {
    this.guardOpen();
    return this.client.delete(req, opts);
  }

  async searchTextCollections(
    req: PartialMessage<SearchTextCollectionsRequest>,
    opts?: Pick<CallOptions, "signal">,
  ): Promise<SearchTextResponse> {
    this.guardOpen();
    if (this.readTenants.length === 0) {
      return this.client.searchTextCollections(req, opts);
    }
    return this.tenantSearch.search(this.readTenants, req.k, tenant =>
      this.client.searchTextCollections(req, {
        ...opts,
        headers: { "libravdb-tenant-key": tenant },
      }), opts?.signal);
  }

  async listCollection(req: PartialMessage<ListCollectionRequest>, opts?: CallOptions): Promise<ListCollectionResponse> {
    this.guardOpen();
    return this.client.listCollection(req, opts);
  }

  // ── Memory ───────────────────────────────────────────────────────

  async exportMemory(req: PartialMessage<ExportMemoryRequest>): Promise<ExportMemoryResponse> {
    this.guardOpen();
    return this.client.exportMemory(req);
  }

  async flushNamespace(req: PartialMessage<FlushNamespaceRequest>): Promise<FlushNamespaceResponse> {
    this.guardOpen();
    return this.client.flushNamespace(req);
  }

  // ── Index ────────────────────────────────────────────────────────

  async rebuildIndex(
    req: PartialMessage<RebuildIndexRequest>,
    opts?: { timeoutMs?: number },
  ): Promise<RebuildIndexResponse> {
    this.guardOpen();
    return this.client.rebuildIndex(req, opts);
  }

  // ── Kernel ───────────────────────────────────────────────────────

  async bootstrapSessionKernel(
    req: PartialMessage<BootstrapSessionKernelRequest>,
  ): Promise<BootstrapSessionKernelResponse> {
    this.guardOpen();
    return this.client.bootstrapSessionKernel(req);
  }

  async ingestMessageKernel(
    req: PartialMessage<IngestMessageKernelRequest>,
  ): Promise<IngestMessageKernelResponse> {
    this.guardOpen();
    return this.client.ingestMessageKernel(req);
  }

  async afterTurnKernel(
    req: PartialMessage<AfterTurnKernelRequest>,
  ): Promise<AfterTurnKernelResponse> {
    this.guardOpen();
    return this.client.afterTurnKernel(req);
  }

  async beforeTurnKernel(
    req: PartialMessage<BeforeTurnKernelRequest>,
    opts?: CallOptions,
  ): Promise<BeforeTurnKernelResponse> {
    this.guardOpen();
    return this.client.beforeTurnKernel(req, opts);
  }

  async assembleContextInternal(
    req: PartialMessage<AssembleContextInternalRequest>,
    opts?: CallOptions,
  ): Promise<AssembleContextInternalResponse> {
    this.guardOpen();
    return this.client.assembleContextInternal(req, opts);
  }

  async compactSession(
    req: PartialMessage<CompactSessionRequest>,
  ): Promise<CompactSessionResponse> {
    this.guardOpen();
    return this.client.compactSession(req);
  }

  async summarizeMessages(
    req: PartialMessage<SummarizeMessagesRequest>,
    opts?: CallOptions,
  ): Promise<SummarizeMessagesResponse> {
    this.guardOpen();
    return this.client.summarizeMessages(req, opts);
  }

  async observeMemoryRead(path: string, version: bigint): Promise<void> {
    const ref = decodeRecordReference(path);
    if (!ref?.collection || ref.tenant !== (this.tenantKey ?? "") || !version || version <= 0n) return;
    this.guardOpen();
    await this.client.bumpAccessCounts(
      { updates: [{ collection: ref.collection, ids: [ref.id] }] },
      { headers: { "libravdb-read-version": version.toString(), "libravdb-tenant-key": ref.tenant }, timeoutMs: 1000 },
    );
  }

  async expandSummary(
    req: PartialMessage<ExpandSummaryRequest>,
    opts?: Pick<CallOptions, "signal">,
  ): Promise<ExpandSummaryResponse> {
    this.guardOpen();
    const graphMode = Boolean(req.recordId);
    const reference = decodeRecordReference((graphMode ? req.recordId : req.summaryId) ?? "");
    const tenant = reference?.tenant;
    if (tenant !== undefined && tenant !== (this.tenantKey ?? "") && (!tenant || !this.readTenants.includes(tenant))) {
      throw new Error("Record reference tenant is outside configured read access");
    }
    let routed = req;
    if (reference) {
      if (graphMode) {
        routed = { ...req, recordId: reference.id };
      } else {
        const prefix = "session_summary:";
        if (!reference.collection.startsWith(prefix) || reference.collection.length === prefix.length) {
          throw new Error("Summary reference must identify a session_summary collection");
        }
        routed = { ...req, summaryId: reference.id, sessionId: reference.collection.slice(prefix.length) };
      }
    }
    const response = await this.client.expandSummary(
      routed,
      tenant ? { ...opts, headers: { "libravdb-tenant-key": tenant } } : opts,
    );
    if (reference) {
      // Graph edges stay within the source tenant. Their collections are not
      // present in this response, so leave that component empty.
      const edgeReference = (id: string) => encodeRecordReference(reference.tenant, "", id);
      for (const edge of response.connected) edge.recordId = edgeReference(edge.recordId);
      response.whyIds = response.whyIds.map(edgeReference);
      response.howIds = response.howIds.map(edgeReference);
      response.hopTargets = response.hopTargets.map(edgeReference);
      if (!graphMode) {
        const summaryReference = (id: string) => encodeRecordReference(reference.tenant, reference.collection, id);
        response.summaryId = summaryReference(response.summaryId || reference.id);
        try {
          const meta = JSON.parse(new TextDecoder().decode(response.metadataJson));
          const lineage = meta?.continuity_lineage;
          if (lineage && typeof lineage === "object" && !Array.isArray(lineage)) {
            for (const [key, qualify] of [
              ["parent_summary_ids", summaryReference],
              ["source_turn_ids", edgeReference],
            ] as const) {
              if (Array.isArray(lineage[key])) {
                lineage[key] = lineage[key].map((id: unknown) => typeof id === "string" ? qualify(id) : id);
              }
            }
            response.metadataJson = new TextEncoder().encode(JSON.stringify(meta));
          }
        } catch { /* Preserve opaque metadata if it cannot be decoded. */ }
      }
    }
    return response;
  }

  async rankCandidates(
    req: PartialMessage<RankCandidatesRequest>,
  ): Promise<RankCandidatesResponse> {
    this.guardOpen();
    return this.client.rankCandidates(req);
  }

  // ── User Card ────────────────────────────────────────────────────

  async upsertUserCard(
    req: PartialMessage<UpsertUserCardRequest>,
  ): Promise<UpsertUserCardResponse> {
    this.guardOpen();
    return this.client.upsertUserCard(req);
  }

  async getUserCard(
    req: PartialMessage<GetUserCardRequest>,
    opts?: Pick<CallOptions, "signal">,
  ): Promise<GetUserCardResponse> {
    this.guardOpen();
    return this.client.getUserCard(req, opts);
  }

  async listByMeta(
    req: PartialMessage<ListByMetaRequest>,
    opts?: CallOptions,
  ): Promise<ListByMetaResponse> {
    this.guardOpen();
    return this.client.listByMeta(req, opts);
  }

  close(): void {
    this.closed = true;
    this.sessionManager.abort();
  }
}

function resolveCredentialMode(
  endpoint: string,
  tlsMode?: "auto" | "tls" | "insecure",
): "insecure" | "tls" {
  if (tlsMode === "tls") return "tls";
  if (tlsMode === "insecure") return "insecure";
  const target = endpoint.startsWith("tcp:") ? endpoint.slice(4) : endpoint;
  if (target.startsWith("unix:")) return "insecure";
  const host = extractHost(target);
  const normalized = host.toLowerCase();
  return normalized === "localhost" || normalized === "127.0.0.1" || normalized === "::1"
    ? "insecure"
    : "tls";
}

function extractHost(target: string): string {
  const withoutDns = target.startsWith("dns:///") ? target.slice("dns:///".length) : target;
  if (withoutDns.startsWith("[")) {
    const close = withoutDns.indexOf("]");
    return close > 0 ? withoutDns.slice(1, close) : withoutDns;
  }
  const sep = withoutDns.lastIndexOf(":");
  return sep > 0 ? withoutDns.slice(0, sep) : withoutDns;
}

export function loadSecretFromEnv(logger?: LoggerLike): string | undefined {
  const secret = process.env.LIBRAVDB_AUTH_SECRET?.trim();
  if (secret) return secret;
  const secretPath = process.env.LIBRAVDB_AUTH_SECRET_FILE;
  if (secretPath) {
    try {
      return fs.readFileSync(secretPath, "utf8").trim() || undefined;
    } catch (error) {
      logger?.warn?.(`LibraVDB: failed to read auth secret file "${secretPath}": ${formatError(error)}`);
      return undefined;
    }
  }
  return undefined;
}
