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
