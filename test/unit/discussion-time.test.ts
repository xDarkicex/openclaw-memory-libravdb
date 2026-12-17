import test from "node:test";
import assert from "node:assert/strict";
import { findDiscussion, discussionTime, compareDiscussions, discussionPair } from "../../src/discussion-time.js";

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
