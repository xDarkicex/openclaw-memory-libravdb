import test from "node:test";
import assert from "node:assert/strict";
import { agentNoteTool, loggedDecisions } from "../../src/agent-notes.js";
import { normalizeKernelMessage } from "../../src/context-engine.js";
import type { ClientGetter } from "../../src/plugin-runtime.js";

test("agent notes use only the primary agent_notes graph and reject foreign links", async () => {
  const rows: {id:string; metadataJson:Uint8Array; score:number}[] = [];
  const client: ClientGetter = async scope => {
    assert.equal(scope?.primaryOnly,true);
    return {
      async listByMeta({collection,key,value}:{collection:string;key:string;value:string}) {
        assert.equal(collection,"agent_notes");
        return {results:rows.filter(r=>JSON.parse(new TextDecoder().decode(r.metadataJson))[key]===value)};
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
  const decision = {...note,kind:"decision",rationale:"Links preserve references."};
  assert.deepEqual(await call(decision),{error:"invalid_request"});
  const sourced = {...decision,sources:["record-1"]};
  assert.deepEqual(await call({...sourced,decidedOn:"2026-02-30"}),{error:"invalid_request"});
  await call(sourced);
  const when = "When did we decide to build Libra Skill?";
  const dated = {...sourced,title:"Decision to build Libra Skill — Friday, November 27, 2026, 8:41 PM PST"};
  await call(dated);
  assert.equal(await loggedDecisions(client,{},when),undefined);
  await call({...dated,decidedOn:"2026-11-27"});
  const match = await loggedDecisions(client,{},when,"when");
  assert.equal(match?.status,"STATUS_RESOLVED");
  assert.equal(match && "time" in match && match.time,"2026-11-27");
  assert.equal(await loggedDecisions(client,{agentId:"other"},when),undefined);
  assert.equal(await loggedDecisions(client,{},when,"order"),undefined);
  assert.equal(await loggedDecisions(client,{},when.replace("Skill","Skills")),undefined);
  assert.equal(await loggedDecisions(client,{},when.replace("decide to build","first discuss")),undefined);
  await call({...dated,decidedOn:"2026-11-28"});
  assert.equal((await loggedDecisions(client,{},when))?.stop,"conflicting_decision_dates");
  const why = "Why did we decide to change our design?";
  const log = await loggedDecisions(client,{agentId:"main"},why);
  assert.equal(log?.evidence[0].quote,decision.rationale);
  assert.equal(log?.evidence[0].decidedOn,undefined);
  assert.ok(log?.evidence[0].loggedAt);
  assert.equal(await loggedDecisions(client,{agentId:"other"},why),undefined);
});

test("note tool payloads stay out of normalized assistant turns", () => {
  const msg = normalizeKernelMessage({role:"assistant",content:[
    {type:"text",text:"Done."},
    {type:"toolCall",name:"libra_agent_note",arguments:{summary:"private"}},
    {type:"toolCall",name:"libra_agent_note_search",arguments:{query:"private"}},
  ]});
  assert.equal(msg.content,"Done.");
});
