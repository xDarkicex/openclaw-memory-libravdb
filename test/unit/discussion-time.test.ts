import test from "node:test";
import assert from "node:assert/strict";
import { decisionEvidence, findDiscussion, discussionTime, compareDiscussions, discussionPair } from "../../src/discussion-time.js";

test("first discussion uses retained direct messages, local date and original evidence", async () => {
  const sqlite = "node:sqlite";
  const {DatabaseSync} = await import(sqlite);
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`CREATE TABLE session_windows(session_id, session_key, chat_type);
      INSERT INTO session_windows VALUES (1,'main','direct'), (2,'other','direct'), (3,'main','group');
      CREATE VIRTUAL TABLE session_transcript_fts USING fts5(text,session_id UNINDEXED,message_id UNINDEXED,role UNINDEXED,timestamp UNINDEXED);`);
    const add = db.prepare("INSERT INTO session_transcript_fts VALUES(?,?,?,?,?)");
    for (const id of [2,3]) add.run("Parking tax",id,"unrelated","user",1000);
    add.run("Write a dream diary entry from these memory fragments: parking tax",1,"dream","user",2000);
    add.run("When did we first discuss the parking tax?",1,"question","user",3000);
    add.run("The parking-tax measure failed.",1,"answer","assistant",Date.parse("2025-11-03T01:23:55Z"));
    const hit = findDiscussion(db,"main","parking tax","America/Los_Angeles");
    assert.equal(hit?.time,"2025-11-02");
    assert.equal(hit?.evidence[0].recordId,"answer");
    assert.match(hit!.evidence[0].quote,/parking-tax/);
    assert.equal(await discussionTime({sessionKey:"other"},"When did we first discuss parking tax?",{}),undefined);
  } finally { db.close(); }
});

test("discussion order separates ballot wording order from chronology", async () => {
  const sqlite = "node:sqlite";
  const { DatabaseSync } = await import(sqlite);
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`CREATE TABLE session_windows(session_id,session_key,chat_type);
      INSERT INTO session_windows VALUES(1,'main','direct');
      CREATE VIRTUAL TABLE session_transcript_fts USING fts5(text,session_id UNINDEXED,message_id UNINDEXED,role UNINDEXED,timestamp UNINDEXED);`);
    const add = db.prepare("INSERT INTO session_transcript_fts VALUES(?,1,?,'assistant',?)");
    add.run("40 no thanks", "unrelated", 1000);
    add.run("Which came first, our discussion of Prop 41 or Prop 40?", "question", 2000);
    add.run("Ballot: 40 NO and Prop 41.", "first", 3000);
    add.run("Proposition 42", "second", 4000);
    const pair = discussionPair("Which came first, our discussion of Proposition 41 or Proposition 40?")!;
    const hit = compareDiscussions(db,"main",pair);
    assert.equal(hit?.order,"equal");
    assert.equal(hit?.sameMessage,true);
    assert.deepEqual(hit?.mentionOrder,["Proposition 40","Proposition 41"]);
    assert.equal(compareDiscussions(db,"main",["Prop 40","Prop 42"])?.order,"before");
    assert.equal(compareDiscussions(db,"main",["Prop 42","Prop 40"])?.order,"after");
    assert.equal(compareDiscussions(db,"main",["Prop 42","Prop 99"]),undefined);
  } finally { db.close(); }
});

test("decision evidence links local user concerns without inventing a decision time", async () => {
  const sqlite = "node:sqlite";
  const {DatabaseSync} = await import(sqlite);
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`CREATE TABLE session_windows(session_id,session_key,chat_type);
      INSERT INTO session_windows VALUES(1,'main','direct'),(2,'other','direct');
      CREATE VIRTUAL TABLE session_transcript_fts USING fts5(text,session_id UNINDEXED,message_id UNINDEXED,role UNINDEXED,timestamp UNINDEXED);`);
    const add = db.prepare("INSERT INTO session_transcript_fts VALUES(?,?,?,?,?)");
    add.run("Archive entries are drowning our results",1,"issue","user",1000);
    add.run("Filter archive pollution",2,"other","user",2000);
    add.run("Filter archive pollution",1,"assistant","assistant",2000);
    add.run("Filter archive pollution",1,"late","user",900000);
    assert.equal(decisionEvidence(db,"main","memory retrieval system","explain"),undefined);
    const compound = "changing the memory retrieval system because of archive entries polluting the search results";
    assert.equal(findDiscussion(db,"main",compound),undefined);
    add.run("Filter archive pollution",1,"proposal","user",3000);
    assert.equal(findDiscussion(db,"main",compound)?.evidence[0].recordId,"issue");
    assert.equal(findDiscussion(db,"main",compound.replace("memory retrieval","calendar")),undefined);
    const hit = decisionEvidence(db,"main","memory retrieval system","explain");
    assert.equal(hit?.status,"STATUS_PARTIAL");
    assert.deepEqual(hit?.evidence.map(e=>e.recordId),["issue","proposal"]);
    assert.equal(decisionEvidence(db,"main","calendar","explain"),undefined);
    assert.equal(findDiscussion(db,"main","archive entries polluting search results")?.evidence[0].recordId,"issue");
  } finally { db.close(); }
});

test("snapshot identity, timestamps and byte offsets are independent", async () => {
  const {describeOrder}=await import("../../src/mention-index.js");
  const a={role:"user",identity:"a",startByte:8,eventTime:"2026-01-01T01:02:03Z",snapshot:"45",quote:""};
  const result=(b:typeof a)=>describeOrder({status:"STATUS_RESOLVED",order:"equal",coverage:"retained_direct_messages",evidence:[a,b]},["A","B"]);
  assert.deepEqual(result({...a,startByte:0}),{...result({...a,startByte:0}),sameMessage:true,mentionOrder:["B","A"],elapsedSeconds:0});
  assert.equal(Reflect.get(result({...a,identity:"b"}),"sameMessage"),false);
  assert.equal(Reflect.get(result({...a,snapshot:"46"}),"sameMessage"),undefined);
});

test("evidence stays bound to one read cut and source identity",async()=>{
  const {evidenceRows}=await import("../../src/mention-index.js");
  const source={identity:"a",role:"assistant",eventTime:"2026-01-01",snapshot:"12",quote:"π",recordId:"page",version:"9",
    operand:"Ticket 87",endByte:2,collection:"_internal:mentions:user:test",kind:"entity_claim"};
  const read=(other:Partial<typeof source>)=>evidenceRows({status:"STATUS_RESOLVED",coverage:"retained_direct_messages",
    stop:"evidence_projection",evidence:[source,{...source,...other}]},["page"],"user:test");
  assert.equal(read({})?.[0].claims[0].text,"π");
  for(const change of [{snapshot:"13"},{version:"10"},{role:"user"},{endByte:1},{recordId:"elsewhere"},{collection:"other"}])
    assert.equal(read(change),undefined);
});

test("temporal operand boundaries are independent of the reply format and subject vocabulary",async()=>{
  const {discussionOperands,numberedTerm}=await import("../../src/discussion-terms.js");
  assert.deepEqual(discussionOperands("Earliest mention of Reactor 81? Format as a list."),["Reactor 81"]);
  assert.deepEqual(discussionOperands("Our first conversation about café fees or library hours?"),["café fees","library hours"]);
  assert.equal(discussionOperands("Did Reactor 81 enter service first?"),undefined);
  assert.equal(numberedTerm("Ticket 5")?.offset("Ticket 50"),-1);
});
