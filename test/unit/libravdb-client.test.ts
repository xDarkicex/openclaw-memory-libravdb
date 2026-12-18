import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import http2 from "node:http2";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  resolveClientEndpoint,
  createAuthInterceptor,
  detectLegacyJsonRpcDaemon,
  isLegacyJsonRpcHealthResponse,
  LibravDBClient,
  loadSecretFromEnv,
} from "../../src/libravdb-client.js";

import type { AuthInterceptorState } from "../../src/libravdb-client.js";
import type { CallOptions } from "@connectrpc/connect";

test("collection reads forward cancellation options to the RPC", async () => {
  const client = new LibravDBClient({ endpoint: "http://localhost:1", secret: "test" });
  const controller = new AbortController();
  const opts = { signal: controller.signal };
  const calls: unknown[] = [];
  (client as any).client = Object.fromEntries(["listCollection", "listByMeta"].map(name => [name,
    async (_req: unknown, options: typeof opts) => { calls.push(options); return {}; },
  ]));
  try {
    await client.listCollection({ collection: "test" }, opts);
    await client.listByMeta({ collection: "test", key: "frameId", value: "test" }, opts);
    assert.deepEqual(calls, [opts, opts]);
  } finally { client.close(); }
});

async function withLegacyJsonRpcSocket(run: (endpoint: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(path.join(tmpdir(), "libravdb-legacy-jsonrpc-"));
  const socketPath = path.join(dir, "libravdb.sock");
  const server = net.createServer((socket) => {
    let replied = false;
    socket.setEncoding("utf8");
    socket.on("data", () => {
      if (replied) {
        return;
      }
      replied = true;
      socket.end('{"jsonrpc":"2.0","id":1,"result":{"ok":true,"message":"ok"}}\n');
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });

  try {
    await run(`unix:${socketPath}`);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error) reject(error);
        else resolve();
      });
    });
    rmSync(dir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// resolveClientEndpoint
// ---------------------------------------------------------------------------

test("resolveClientEndpoint returns explicit endpoint unchanged", () => {
  assert.equal(resolveClientEndpoint("tcp:10.0.0.1:37421"), "tcp:10.0.0.1:37421");
  assert.equal(resolveClientEndpoint("unix:/custom/path/sock"), "unix:/custom/path/sock");
});

test("resolveClientEndpoint returns env var when endpoint is undefined or auto", () => {
  const prev = process.env.LIBRAVDB_GRPC_ENDPOINT;
  try {
    process.env.LIBRAVDB_GRPC_ENDPOINT = "tcp:env-host:9999";
    assert.equal(resolveClientEndpoint(undefined), "tcp:env-host:9999");
    assert.equal(resolveClientEndpoint("auto"), "tcp:env-host:9999");
  } finally {
    if (prev !== undefined) process.env.LIBRAVDB_GRPC_ENDPOINT = prev;
    else delete process.env.LIBRAVDB_GRPC_ENDPOINT;
  }
});

test("resolveClientEndpoint uses the platform default without an override", () => {
  const previous = process.env.LIBRAVDB_GRPC_ENDPOINT;
  delete process.env.LIBRAVDB_GRPC_ENDPOINT;
  try {
    if (process.platform === "win32") assert.equal(resolveClientEndpoint(), "tcp:127.0.0.1:37421");
    else assert.ok(resolveClientEndpoint().startsWith("unix:"));
  } finally {
    if (previous !== undefined) process.env.LIBRAVDB_GRPC_ENDPOINT = previous;
  }
});

test("loadSecretFromEnv trims direct secrets", () => {
  const savedSecret = process.env.LIBRAVDB_AUTH_SECRET;
  const savedSecretFile = process.env.LIBRAVDB_AUTH_SECRET_FILE;
  try {
    process.env.LIBRAVDB_AUTH_SECRET = "  direct-secret  ";
    process.env.LIBRAVDB_AUTH_SECRET_FILE = "/should/not/be/read";

    assert.equal(loadSecretFromEnv(), "direct-secret");
  } finally {
    if (savedSecret === undefined) {
      delete process.env.LIBRAVDB_AUTH_SECRET;
    } else {
      process.env.LIBRAVDB_AUTH_SECRET = savedSecret;
    }
    if (savedSecretFile === undefined) {
      delete process.env.LIBRAVDB_AUTH_SECRET_FILE;
    } else {
      process.env.LIBRAVDB_AUTH_SECRET_FILE = savedSecretFile;
    }
  }
});

test("loadSecretFromEnv treats whitespace direct secrets as unset and falls back to secret file", () => {
  const savedSecret = process.env.LIBRAVDB_AUTH_SECRET;
  const savedSecretFile = process.env.LIBRAVDB_AUTH_SECRET_FILE;
  const dir = mkdtempSync(path.join(tmpdir(), "libravdb-secret-"));
  try {
    const secretFile = path.join(dir, "secret.txt");
    writeFileSync(secretFile, "  file-secret  \n");
    process.env.LIBRAVDB_AUTH_SECRET = "   ";
    process.env.LIBRAVDB_AUTH_SECRET_FILE = secretFile;

    assert.equal(loadSecretFromEnv(), "file-secret");
  } finally {
    if (savedSecret === undefined) {
      delete process.env.LIBRAVDB_AUTH_SECRET;
    } else {
      process.env.LIBRAVDB_AUTH_SECRET = savedSecret;
    }
    if (savedSecretFile === undefined) {
      delete process.env.LIBRAVDB_AUTH_SECRET_FILE;
    } else {
      process.env.LIBRAVDB_AUTH_SECRET_FILE = savedSecretFile;
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("loadSecretFromEnv ignores whitespace direct secrets without file fallback", () => {
  const savedSecret = process.env.LIBRAVDB_AUTH_SECRET;
  const savedSecretFile = process.env.LIBRAVDB_AUTH_SECRET_FILE;
  try {
    process.env.LIBRAVDB_AUTH_SECRET = " \t\n ";
    delete process.env.LIBRAVDB_AUTH_SECRET_FILE;

    assert.equal(loadSecretFromEnv(), undefined);
  } finally {
    if (savedSecret === undefined) {
      delete process.env.LIBRAVDB_AUTH_SECRET;
    } else {
      process.env.LIBRAVDB_AUTH_SECRET = savedSecret;
    }
    if (savedSecretFile === undefined) {
      delete process.env.LIBRAVDB_AUTH_SECRET_FILE;
    } else {
      process.env.LIBRAVDB_AUTH_SECRET_FILE = savedSecretFile;
    }
  }
});

test("isLegacyJsonRpcHealthResponse recognizes legacy health responses", () => {
  assert.equal(
    isLegacyJsonRpcHealthResponse('{"jsonrpc":"2.0","id":1,"result":{"ok":true,"message":"ok"}}'),
    true,
  );
  assert.equal(isLegacyJsonRpcHealthResponse('{"jsonrpc":"2.0","result":{"ok":false}}'), false);
  assert.equal(isLegacyJsonRpcHealthResponse("not json"), false);
});

test("detectLegacyJsonRpcDaemon probes legacy JSON-RPC unix health", { skip: process.platform === "win32" }, async () => {
  await withLegacyJsonRpcSocket(async (endpoint) => {
    assert.equal(await detectLegacyJsonRpcDaemon(endpoint, 500), true);
  });
});

// ---------------------------------------------------------------------------
// Client lifecycle
// ---------------------------------------------------------------------------

test("plaintext endpoints do not read unused TLS certificate files", () => {
  const missingPath = path.join(tmpdir(), `libravdb-missing-cert-${process.pid}-${Date.now()}`);
  for (const options of [
    { endpoint: "tcp:127.0.0.1:9" },
    { endpoint: "tcp:memory.internal:9", tlsMode: "insecure" as const },
    { endpoint: `unix:${path.join(tmpdir(), "libravdb.sock")}` },
  ]) {
    const client = new LibravDBClient({
      ...options,
      tlsCaPath: missingPath,
      tlsClientCertPath: missingPath,
      tlsClientKeyPath: missingPath,
    });
    client.close();
  }
});

test("TLS endpoints still require readable configured client certificates", () => {
  const missingPath = path.join(tmpdir(), `libravdb-missing-cert-${process.pid}-${Date.now()}`);
  assert.throws(() => new LibravDBClient({
    endpoint: "tcp:127.0.0.1:9",
    tlsMode: "tls",
    tlsClientCertPath: missingPath,
    tlsClientKeyPath: missingPath,
  }), /ENOENT/);
});

test("close prevents RPC methods", async () => {
  const client = new LibravDBClient({ secret: "test" });
  client.close();
  await assert.rejects(client.health({}), /client is closed/);
  await assert.rejects(client.status({}), /client is closed/);
  await assert.rejects(client.bootstrapHandshake(), /client is closed/);
});

test("close tears down an established gRPC HTTP/2 session", async () => {
  const server = http2.createServer();
  const sessions = new Set<http2.ServerHttp2Session>();
  let sessionClosed!: () => void;
  const closed = new Promise<void>((resolve) => { sessionClosed = resolve; });
  server.on("session", (session) => {
    sessions.add(session);
    session.once("close", () => {
      sessions.delete(session);
      sessionClosed();
    });
  });
  server.on("stream", (stream) => {
    stream.resume();
    stream.respond({ ":status": 200, "content-type": "application/grpc" }, { waitForTrailers: true });
    stream.once("wantTrailers", () => stream.sendTrailers({ "grpc-status": "0" }));
    stream.end(Buffer.from([0, 0, 0, 0, 0]));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as net.AddressInfo;
  const client = new LibravDBClient({ endpoint: `tcp:127.0.0.1:${address.port}`, secret: "" });
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await client.bootstrapHandshake();
    assert.equal(sessions.size, 1);
    client.close();
    client.close();
    await Promise.race([
      closed,
      new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(() => reject(new Error("client.close() retained its HTTP/2 session")), 500);
      }),
    ]);
    assert.equal(sessions.size, 0);
  } finally {
    clearTimeout(timeout);
    client.close();
    for (const session of sessions) session.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("close aborts an in-flight handshake and prevents a queued auth recovery connection", async () => {
  const server = http2.createServer();
  const sessions = new Set<http2.ServerHttp2Session>();
  let requestStarted!: () => void;
  const requestSeen = new Promise<void>((resolve) => { requestStarted = resolve; });
  let connections = 0;
  server.on("session", (session) => {
    connections++;
    sessions.add(session);
    session.once("close", () => sessions.delete(session));
  });
  server.on("stream", (stream) => {
    stream.resume();
    requestStarted();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as net.AddressInfo;
  const client = new LibravDBClient({ endpoint: `tcp:127.0.0.1:${address.port}`, secret: "secret", timeoutMs: 1000 });
  try {
    // Both calls need the nonce. The first performs Health inside the mutex;
    // the second must never create a replacement connection after close.
    const first = client.status();
    const firstRejected = assert.rejects(first, /connection aborted|client is closed/);
    await requestSeen;
    const second = client.status();
    const secondRejected = assert.rejects(second, /client is closed/);
    client.close();
    await Promise.all([firstRejected, secondRejected]);
    assert.equal(connections, 1);
  } finally {
    client.close();
    for (const session of sessions) session.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("bootstrapHandshake wraps transport errors", async () => {
  const endpoint = process.platform === "win32"
    ? "tcp:127.0.0.1:9"
    : `unix:${path.join(tmpdir(), `libravdb-missing-${process.pid}-${Date.now()}.sock`)}`;
  const client = new LibravDBClient({ endpoint, secret: "test", timeoutMs: 250 });
  await assert.rejects(client.bootstrapHandshake(), /LibraVDB: failed to handshake/);
});

test("bootstrapHandshake reports legacy JSON-RPC daemon compatibility", { skip: process.platform === "win32" }, async () => {
  await withLegacyJsonRpcSocket(async (endpoint) => {
    const client = new LibravDBClient({ endpoint, timeoutMs: 500 });
    await assert.rejects(
      client.bootstrapHandshake(),
      /legacy JSON-RPC health; this plugin requires a gRPC-compatible libravdbd daemon/,
    );
    client.close();
  });
});

// ---------------------------------------------------------------------------
// Auth interceptor nonce lifecycle
// ---------------------------------------------------------------------------

function state(overrides: Partial<AuthInterceptorState> = {}): AuthInterceptorState {
  return {
    secret: "test-key",
    nonceHex: undefined,
    bootstrap: async () => {},
    rpcMutex: {
      current: Promise.resolve(),
      async lock() {
        let release!: () => void;
        const p = new Promise<void>((r) => (release = r));
        const prev = this.current;
        this.current = prev.then(() => p);
        await prev;
        return release;
      },
    },
    ...overrides,
  };
}

function headerSink() {
  const sent = new Map<string, string>();
  return {
    sent,
    header: { set(n: string, v: string) { sent.set(n, v); } },
  };
}

test("nonce sent in request, rotated from response header", async () => {
  const st = state({ nonceHex: "n1" });
  const int = createAuthInterceptor(st);
  const { sent, header } = headerSink();

  await (int as any)(async () => ({
    header: { get: (n: string) => n === "x-libravdb-nonce" ? "n2" : null },
    trailer: { get: () => null },
  }))({ method: { name: "Status" }, header } as any);

  assert.equal(sent.get("x-libravdb-nonce"), "n1");
  assert.equal(sent.get("x-libravdb-auth")?.length, 64);
  assert.equal(st.nonceHex, "n2");
});

test("nonce cleared when transport throws", async () => {
  const st = state({ nonceHex: "active" });
  const int = createAuthInterceptor(st);
  const { sent, header } = headerSink();

  await assert.rejects(
    (int as any)(async () => { throw new Error("boom"); })({ method: { name: "Status" }, header } as any),
    /boom/,
  );

  assert.equal(sent.get("x-libravdb-nonce"), "active");
  assert.equal(st.nonceHex, undefined);
});

test("auth mutex releases when an in-flight rpc is aborted", async () => {
  let st: AuthInterceptorState;
  st = state({
    nonceHex: "active",
    bootstrap: async () => {
      st.nonceHex = "recovered";
    },
  });
  const int = createAuthInterceptor(st);
  const controller = new AbortController();
  let firstStarted!: () => void;
  const firstEnteredTransport = new Promise<void>((resolve) => {
    firstStarted = resolve;
  });
  let secondStarted = false;
  const nextRes = {
    header: { get: (name: string) => name === "x-libravdb-nonce" ? "after" : null },
    trailer: { get: () => null },
  };

  const first = (int as any)(async (req: { signal?: AbortSignal }) => {
    firstStarted();
    return await new Promise((_resolve, reject) => {
      req.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    });
  })({
    method: { name: "BeforeTurnKernel" },
    header: { set: () => {} },
    signal: controller.signal,
  } as any);

  await firstEnteredTransport;
  const second = (int as any)(async () => {
    secondStarted = true;
    return nextRes;
  })({ method: { name: "Status" }, header: { set: () => {} } } as any);

  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(secondStarted, false, "second rpc must wait while first holds the auth mutex");

  controller.abort();
  await assert.rejects(first, /aborted/);
  await second;

  assert.equal(secondStarted, true);
  assert.equal(st.nonceHex, "after");
});

test("aborted auth requests reject while queued and release their abandoned lock slot", async () => {
  const st = state({ nonceHex: "active" });
  const int = createAuthInterceptor(st);
  const controller = new AbortController();
  let finishFirst!: () => void;
  let firstStarted!: () => void;
  const gate = new Promise<void>((resolve) => { finishFirst = resolve; });
  const started = new Promise<void>((resolve) => { firstStarted = resolve; });
  const response = {
    header: { get: (name: string) => name === "x-libravdb-nonce" ? "after" : null },
    trailer: { get: () => null },
  };
  const request = { method: { name: "Status" }, header: { set: () => {} } };
  const first = (int as any)(async () => {
    firstStarted();
    await gate;
    return response;
  })(request);
  await started;
  let canceledEnteredTransport = false;
  const canceled = (int as any)(async () => {
    canceledEnteredTransport = true;
    return response;
  })({ ...request, signal: controller.signal });
  const reason = new Error("canceled while waiting");
  let rejected = false;
  const canceledRejected = assert.rejects(canceled, (error) => error === reason).then(() => { rejected = true; });
  controller.abort(reason);
  try {
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(rejected, true, "cancellation must not wait for an unrelated in-flight RPC");
  } finally {
    finishFirst();
    await Promise.all([first, canceledRejected]);
  }
  assert.equal(canceledEnteredTransport, false);
  await (int as any)(async () => response)(request);
  assert.equal(st.nonceHex, "after");
});

test("auth recovery receives the canceled request's signal", async () => {
  const controller = new AbortController();
  let bootstrapStarted!: () => void;
  const started = new Promise<void>((resolve) => { bootstrapStarted = resolve; });
  const st = state({
    bootstrap: async (signal) => {
      bootstrapStarted();
      assert.equal(signal, controller.signal);
      await new Promise<void>((_resolve, reject) => {
        signal!.addEventListener("abort", () => reject(signal!.reason), { once: true });
      });
    },
  });
  const reason = new Error("canceled during recovery");
  const request = (createAuthInterceptor(st) as any)(async () => {
    throw new Error("transport must not run after canceled recovery");
  })({ method: { name: "Status" }, header: { set: () => {} }, signal: controller.signal });
  const rejected = assert.rejects(request, (error) => error === reason);
  await started;
  controller.abort(reason);
  await rejected;
});

test("auth skipped for Health", async () => {
  const st = state({ nonceHex: "keep" });
  const int = createAuthInterceptor(st);
  const { sent, header } = headerSink();

  await (int as any)(async () => ({
    header: { get: () => null },
    trailer: { get: () => null },
  }))({ method: { name: "Health" }, header } as any);

  assert.equal(sent.has("x-libravdb-auth"), false);
  assert.equal(st.nonceHex, "keep");
});

test("nonce read from trailer fallback", async () => {
  const st = state({ nonceHex: "pre" });
  const int = createAuthInterceptor(st);

  await (int as any)(async () => ({
    header: { get: () => null },
    trailer: { get: (n: string) => n === "x-libravdb-nonce" ? "trailer" : null },
  }))({ method: { name: "Status" }, header: { set: () => {} } } as any);

  assert.equal(st.nonceHex, "trailer");
});

test("recovery serializes inside mutex — single bootstrap", async () => {
  let count = 0;
  let resolveBootstrap!: () => void;
  let markBootstrapStarted!: () => void;
  const bootstrapGate = new Promise<void>((r) => (resolveBootstrap = r));
  const bootstrapStarted = new Promise<void>((r) => (markBootstrapStarted = r));
  const st = state({
    nonceHex: undefined,
    bootstrap: async () => {
      count++;
      markBootstrapStarted();
      await bootstrapGate;
      st.nonceHex = "recovered";
    },
  });
  const int = createAuthInterceptor(st);

  // Fire two concurrent requests while nonce is undefined.
  // p1 acquires the lock and triggers bootstrap (blocked on gate).
  // p2 queues behind the lock — it does NOT call bootstrap again.
  const nextRes = {
    header: { get: (n: string) => n === "x-libravdb-nonce" ? "after" : null },
    trailer: { get: () => null },
  };
  const p1 = (int as any)(async () => nextRes)({ method: { name: "Status" }, header: { set: () => {} } } as any);

  const p2 = (int as any)(async () => nextRes)({ method: { name: "SearchText" }, header: { set: () => {} } } as any);

  // Wait until p1 has entered bootstrap and is blocked on the gate
  await bootstrapStarted;

  resolveBootstrap();
  await p1;
  await p2;

  assert.equal(count, 1);
});

test("no auth headers without secret", async () => {
  const st = state({ secret: undefined });
  const int = createAuthInterceptor(st);
  const { sent, header } = headerSink();

  await (int as any)(async () => ({
    header: { get: () => null },
    trailer: { get: () => null },
  }))({ method: { name: "Status" }, header } as any);

  assert.equal(sent.has("x-libravdb-auth"), false);
});

test("unauthenticated RPCs proceed independently while another RPC is pending", async () => {
  const st = state({ secret: undefined });
  const int = createAuthInterceptor(st);
  let finishFirst!: () => void;
  let firstStarted!: () => void;
  const started = new Promise<void>((resolve) => { firstStarted = resolve; });
  const gate = new Promise<void>((resolve) => { finishFirst = resolve; });
  const response = { header: { get: () => null }, trailer: { get: () => null } };
  const first = (int as any)(async () => {
    firstStarted();
    await gate;
    return response;
  })({ method: { name: "AfterTurnKernel" }, header: { set: () => {} } });
  await started;
  let secondStarted = false;
  const second = (int as any)(async () => {
    secondStarted = true;
    return response;
  })({ method: { name: "BeforeTurnKernel" }, header: { set: () => {} } });

  try {
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(secondStarted, true, "unauthenticated calls have no shared nonce chain to serialize");
  } finally {
    finishFirst();
    await Promise.all([first, second]);
  }
});

test("loadSecretFromEnv returns undefined when no env vars are set", () => {
  const result = loadSecretFromEnv();
  assert.equal(result, undefined);
});

test("loadSecretFromEnv returns secret from LIBRAVDB_AUTH_SECRET", () => {
  process.env.LIBRAVDB_AUTH_SECRET = "test-secret-123";
  try {
    const result = loadSecretFromEnv();
    assert.equal(result, "test-secret-123");
  } finally {
    delete process.env.LIBRAVDB_AUTH_SECRET;
  }
});

test("loadSecretFromEnv warns and returns undefined for unreadable file", () => {
  const warnings: string[] = [];
  const logger = { error: () => {}, warn: (msg: string) => warnings.push(msg), info: () => {}, debug: () => {} };
  process.env.LIBRAVDB_AUTH_SECRET_FILE = "/nonexistent/path/secret";
  try {
    const result = loadSecretFromEnv(logger);
    assert.equal(result, undefined);
    assert.ok(warnings.length > 0, "should have logged at least one warning");
    assert.match(warnings[0], /failed to read auth secret file/);
  } finally {
    delete process.env.LIBRAVDB_AUTH_SECRET_FILE;
  }
});

test("cross-tenant search keeps same record ids from different tenants", async () => {
  const client = new LibravDBClient({ endpoint: "tcp:127.0.0.1:9" });
  (client as any).client = {
    searchTextCollections: async (_req: unknown, options?: CallOptions) => ({
      results: [
        {
          id: "shared-id",
          score: 0.9,
          text: `hit from ${new Headers(options?.headers).get("libravdb-tenant-key")}`,
        },
      ],
    }),
  };

  client.setTenantKey("primary");
  client.setReadTenants(["tenant-a", "tenant-b"]);

  const result = await client.searchTextCollections({
    collections: ["global"],
    text: "shared memory",
    k: 5,
  });

  assert.deepEqual(
    result.results.map((item) => item.text),
    ["hit from tenant-a", "hit from tenant-b"],
  );
  assert.equal((client as any).tenantKey, "primary");
});

test("cross-tenant search rejects when every tenant read fails", async () => {
  const client = new LibravDBClient({ endpoint: "tcp:127.0.0.1:9" });
  const unavailable = new Error("daemon unavailable");
  (client as any).client = {
    searchTextCollections: async () => { throw unavailable; },
  };
  client.setTenantKey("primary");
  client.setReadTenants(["tenant-a", "tenant-b"]);
  await assert.rejects(client.searchTextCollections({ text: "memory", k: 5 }),
    (error) => error === unavailable);
  assert.equal((client as any).tenantKey, "primary");
});

test("cross-tenant search preserves successful reads when another tenant fails", async () => {
  const client = new LibravDBClient({ endpoint: "tcp:127.0.0.1:9" });
  (client as any).client = {
    searchTextCollections: async (_req: unknown, options?: CallOptions) => {
      if (new Headers(options?.headers).get("libravdb-tenant-key") === "failed") throw new Error("permission denied");
      return { results: [{ id: "hit", text: "available", score: 0.9 }] };
    },
  };
  client.setTenantKey("primary");
  client.setReadTenants(["failed", "available"]);
  const result = await client.searchTextCollections({ text: "memory", k: 5 });
  assert.deepEqual(result.results.map((item) => item.id), ["hit"]);
  assert.equal((client as any).tenantKey, "primary");
});

test("cross-tenant search treats a successful empty read as an empty search", async () => {
  const client = new LibravDBClient({ endpoint: "tcp:127.0.0.1:9" });
  (client as any).client = {
    searchTextCollections: async (_req: unknown, options?: CallOptions) => {
      if (new Headers(options?.headers).get("libravdb-tenant-key") === "failed") throw new Error("permission denied");
      return { results: [] };
    },
  };
  client.setReadTenants(["failed", "empty"]);
  assert.deepEqual((await client.searchTextCollections({ text: "memory", k: 5 })).results, []);
});

test("cross-tenant search ranks globally and applies k after merging", async () => {
  const client = new LibravDBClient({ endpoint: "tcp:127.0.0.1:9" });
  (client as any).client = {
    searchTextCollections: async (_req: unknown, options?: CallOptions) => ({
      results: new Headers(options?.headers).get("libravdb-tenant-key") === "tenant-a"
        ? [{ id: "a1", score: 0.6 }, { id: "a2", score: 0.5 }]
        : [{ id: "b1", score: 0.9 }, { id: "b2", score: 0.8 }],
    }),
  };
  client.setTenantKey("primary");
  client.setReadTenants(["tenant-a", "tenant-b"]);
  const result = await client.searchTextCollections({ text: "memory", k: 2 });
  assert.deepEqual(result.results.map((item) => item.id), ["b1", "b2"]);
  assert.equal((client as any).tenantKey, "primary");
});
