import {test} from "node:test";
import assert from "node:assert/strict";
import {createLibraVdbMemoryTools} from "../../src/memory-tools.js";
import {parseQueryOptions} from "../../src/query-options.js";
import type {PluginConfig} from "../../src/types.js";

test("historical cut keeps unsigned 64-bit precision and rejects unsafe input", () => {
  const options = (knownLsn: unknown) => parseQueryOptions({history: {keys:["id"],left:{knownLsn}}});
  assert.deepEqual(options("18446744073709551615").history?.left?.knowledge,
    {case:"knownLsn",value:18446744073709551615n});
  assert.throws(()=>options("18446744073709551616"));
  assert.throws(()=>options(9007199254740992));
  assert.throws(()=>options("0"));
});

test("only concurrent, identical, scoped queries share an RPC and failures allow retry", async () => {
  let calls=0;
  const rpc={
    async status(){return {ok:true};},
    async queryMemory(){
      calls++;
      await new Promise(resolve=>setImmediate(resolve));
      if(calls===1) throw Object.assign(new Error("private data"),{code:7});
      return {status:"STATUS_RESOLVED",duration:"0"};
    },
  };
  const tools=createLibraVdbMemoryTools(async()=>rpc as never,{userId:"mq"} as PluginConfig,console);
  const ask=(id:string)=>tools.createQueryTool({sessionId:id}).execute("q",{query:"When did I move?"});
  const [a,b]=await Promise.all([ask("one"),ask("one")]);
  assert.deepEqual(a.details,{disabled:true,error:"access_denied"});
  assert.deepEqual(b.details,a.details);
  assert.equal(calls,1);
  await Promise.all([ask("one"),ask("two")]);
  assert.equal(calls,3);
});

test("query defaults to primary durable memory even with an active session", async t => {
  const before = process.env.LIBRAVDB_QUERY_DEFAULT_CORPUS;
  t.after(() => {
    if (before === undefined) delete process.env.LIBRAVDB_QUERY_DEFAULT_CORPUS;
    else process.env.LIBRAVDB_QUERY_DEFAULT_CORPUS = before;
  });
  process.env.LIBRAVDB_QUERY_DEFAULT_CORPUS = "memory";
  let observed: unknown;
  const tools = createLibraVdbMemoryTools(async scope => ({
    async status() { return {ok:true}; },
    async queryMemory(_: string, collections: string[]) {
      observed = [scope?.primaryOnly, collections];
      return {status:"STATUS_RESOLVED"};
    },
  }) as never, {userId:"mq"} as PluginConfig, console);
  await tools.createQueryTool({agentId:"main",sessionId:"s1"}).execute("q", {query:"When did I move?"});
  assert.deepEqual(observed, [true, ["user:mq", "global"]]);
});

test("memory-only gateway scopes explicit all and never substitutes memory for sessions", async t => {
  const previous = process.env.LIBRAVDB_QUERY_MEMORY_ONLY;
  t.after(() => {
    if (previous === undefined) delete process.env.LIBRAVDB_QUERY_MEMORY_ONLY;
    else process.env.LIBRAVDB_QUERY_MEMORY_ONLY = previous;
  });
  process.env.LIBRAVDB_QUERY_MEMORY_ONLY = "1";
  const calls: string[][] = [];
  const tools = createLibraVdbMemoryTools(async () => ({
    async status() { return {ok:true}; },
    async queryMemory(_: string, collections: string[]) {
      calls.push(collections);
      return {status:"STATUS_INSUFFICIENT_EVIDENCE"};
    },
  }) as never, {userId:"mq"} as PluginConfig, console);
  const tool = tools.createQueryTool({agentId:"main",sessionId:"s1"});
  const ask = (corpus: string) => tool.execute("q", {
    corpus, operation:"when", query:"When did we first discuss the wealth tax?",
  });
  assert.deepEqual((await ask("all")).details, {
    status:"STATUS_INSUFFICIENT_EVIDENCE",
    scope:{requested:"all",effective:"memory",sessionsIncluded:false},
  });
  assert.deepEqual((await ask("sessions")).details, {disabled:true,error:"access_denied"});
  assert.deepEqual(calls, [["user:mq","global"]]);
});

test("a keyword-only when request explains how to retry without disabling the tool", async () => {
  const tools = createLibraVdbMemoryTools(async () => ({
    async status() { return {ok:true}; },
    async queryMemory() { throw Object.assign(new Error("private"), {code:3}); },
  }) as never, {userId:"mq"} as PluginConfig, console);
  const result = await tools.createQueryTool().execute("q", {
    operation:"when", corpus:"all", query:"wealth tax Prop 40 California ballot",
  });
  const details = result.details as Record<string,unknown>;
  assert.equal(details.retryable, true);
  assert.match(String(details.hint), /When did we first discuss/);
  assert.equal(details.disabled, undefined);
});

test("decision lookup accepts round limits, honors evidence budgets and preserves event constraints", async () => {
  const tools = createLibraVdbMemoryTools(async scope => ({
    async status() { return {ok:true}; },
    async queryMemory() { return {status:"STATUS_INSUFFICIENT_EVIDENCE"}; },
    async listByMeta() {
      assert.equal(scope?.primaryOnly,true);
      return {results:["a","b"].map(letter => {
        const id = "note_"+letter.repeat(64);
        return {id, metadataJson:new TextEncoder().encode(JSON.stringify({
          note_owner:"main",note_id:id,note_kind:"decision",note_title:"Decision to build Libra Skill",
          note_decided_on:"2026-11-27",note_sources:["source-"+letter],
        }))};
      })};
    },
  }) as never, {userId:"mq"} as PluginConfig, console);
  const tool = tools.createQueryTool({agentId:"main"});
  const args = {corpus:"all",maxRounds:2,operation:"when",query:"When did we decide to build Libra Skill?"};
  const hit = (await tool.execute("ask", {...args,maxEvidence:1})).details as {time:string;evidence:unknown[]};
  assert.equal(hit.time,"2026-11-27");
  assert.equal(hit.evidence.length,1);
  const constrained = await tool.execute("ask", {...args,kind:"episode"});
  assert.deepEqual(constrained.details,{status:"STATUS_INSUFFICIENT_EVIDENCE"});
});

test("first mention drops a formatting suffix and retries a changed snapshot once", async () => {
  const calls: string[] = [];
  const rpc = {
    async status() { return {ok:true}; },
    async queryMemory(query: string) {
      calls.push(query);
      return {status:"STATUS_INSUFFICIENT_EVIDENCE", stop:"source_changed"};
    },
  };
  const tools = createLibraVdbMemoryTools(async () => rpc as never, {userId:"mq"} as PluginConfig, console);
  const topic = "When did we first discuss Proposition 40?";
  await tools.createQueryTool({sessionId:"changed"}).execute("q", {operation:"when",query:topic+" Give the date and a short quote from our discussion."});
  assert.deepEqual(calls, [topic, topic]);
});
