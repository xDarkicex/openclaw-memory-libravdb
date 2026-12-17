import test from "node:test";
import assert from "node:assert/strict";
import { agentNoteTool } from "../../src/agent-notes.js";
import { normalizeKernelMessage } from "../../src/context-engine.js";
import type { ClientGetter } from "../../src/plugin-runtime.js";

test("agent notes use only the primary agent_notes graph and reject foreign links", async () => {
  const rows: {id:string; metadataJson:Uint8Array; score:number}[] = [];
  const client: ClientGetter = async scope => {
    assert.equal(scope?.primaryOnly,true);
    return {
      async listByMeta({collection,value}:{collection:string;value:string}) {
        assert.equal(collection,"agent_notes");
        return {results:rows.filter(r=>r.id===value)};
      },
      async insertAgentNote(id:string,_text:string,meta:object) {
        rows.push({id,metadataJson:new TextEncoder().encode(JSON.stringify(meta)),score:1});
      },
      async searchText({collection}:{collection:string}) {
        assert.equal(collection,"agent_notes");
        return {results:rows};
      },
    } as never;
  };
  const call = async (params:object, search=false, agentId="main") =>
    (await agentNoteTool(client,{agentId},search).execute("test",params)).details as Record<string,unknown>;
  const note = {title:"Design",summary:"Use graph links",tags:["work"]};
  const {id} = await call(note);
  assert.ok(id);
  assert.deepEqual(await call(note),{id,created:false});
  assert.deepEqual(await call({...note,related:[id]},false,"other"),{error:"unknown_related_note"});
  assert.deepEqual(await call({query:"work"},true,"other"),{results:[]});
  assert.deepEqual(await call({query:id},true,"other"),{results:[]});
  const linked = await call({...note,title:"Follow-up",related:[id]});
  const hit = await call({query:linked.id},true);
  assert.deepEqual((hit.results as {related:string[]}[])[0].related,[id]);
  assert.deepEqual(await call({...note,collection:"global"}),{error:"invalid_request"});
  assert.deepEqual(await call({query:"work",collection:"global"},true),{error:"invalid_request"});
  assert.equal(rows.length,2);
});

test("note tool payloads stay out of normalized assistant turns", () => {
  const msg = normalizeKernelMessage({role:"assistant",content:[
    {type:"text",text:"Done."},
    {type:"toolCall",name:"libra_agent_note",arguments:{summary:"private"}},
    {type:"toolCall",name:"libra_agent_note_search",arguments:{query:"private"}},
  ]});
  assert.equal(msg.content,"Done.");
});
