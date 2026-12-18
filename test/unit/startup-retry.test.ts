import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http2";
import { mkdtempSync, rmSync } from "node:fs";
import { once } from "node:events";
import { createPluginRuntime } from "../../src/plugin-runtime.js";
import { LibravDBClient } from "../../src/libravdb-client.js";

test("concurrent callers recover when the Unix daemon starts late", { timeout: 5000 }, async t => {
  const dir = mkdtempSync("/tmp/libra-retry-");
  const socket = dir + "/daemon.sock";
  const server = createServer();
  let calls = 0;
  server.on("stream", (stream, headers) => {
    if (String(headers[":path"]).endsWith("/Health")) calls++;
    stream.resume();
    stream.on("end", () => {
      stream.respond({ ":status": 200, "content-type": "application/grpc" }, { waitForTrailers: true });
      stream.on("wantTrailers", () => stream.sendTrailers({ "grpc-status": "0" }));
      stream.end(Buffer.alloc(5));
    });
  });
  let ready!: () => void;
  const retry = new Promise<void>(resolve => { ready = resolve; });
  const runtime = createPluginRuntime({ grpcEndpoint: "unix:" + socket, rpcTimeoutMs: 2000 },
    { warn(msg) { if (msg.includes("retrying")) ready(); }, error() {} });
  t.after(async () => {
    await runtime.shutdown();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const clients = Promise.all([runtime.getClient(), runtime.getClient()]);
  await Promise.race([retry, clients.then(() => assert.fail("unexpected early connection"))]);
  server.listen(socket);
  await once(server, "listening");
  const [a, b] = await clients;
  assert.equal(a, b);
  assert.equal(calls, 1);
});

test("protocol errors fail immediately and evict failed startup", async t => {
  const handshake = t.mock.method(LibravDBClient.prototype, "bootstrapHandshake", async () => {
    throw new Error("Protocol error");
  });
  const runtime = createPluginRuntime({});
  await assert.rejects(runtime.getClient(), /Protocol error/);
  assert.equal(handshake.mock.callCount(), 1);
  await assert.rejects(runtime.getClient(), /Protocol error/);
  assert.equal(handshake.mock.callCount(), 2);
  await runtime.shutdown();
});

test("shutdown interrupts connection-refused backoff", async t => {
  const handshake = t.mock.method(LibravDBClient.prototype, "bootstrapHandshake", async () => {
    throw new Error("connect ECONNREFUSED");
  });
  const runtime = createPluginRuntime({});
  const failure = assert.rejects(runtime.getClient(), /abort/i);
  await new Promise(resolve => setImmediate(resolve));
  await runtime.shutdown();
  await failure;
  assert.equal(handshake.mock.callCount(), 1);
});

test("persistent absence exhausts the retry budget and preserves the cause", { timeout: 4000 }, async t => {
  const handshake = t.mock.method(LibravDBClient.prototype, "bootstrapHandshake", async () => {
    throw new Error("connect ENOENT /missing.sock");
  });
  const runtime = createPluginRuntime({ rpcTimeoutMs: 2000 });
  await assert.rejects(runtime.getClient(), /connect ENOENT/);
  assert.ok(handshake.mock.callCount() > 1 && handshake.mock.callCount() <= 4);
  await runtime.shutdown();
});
