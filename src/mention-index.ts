import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import type { LibravDBClient, QueryOptions } from "./libravdb-client.js";
import type { ClientScope } from "./plugin-runtime.js";
import { ordinaryTurnMessages } from "./dream-routing.js";
import { discussionPair, firstDiscussion } from "./discussion-time.js";

export function mentionTopics(question: string) {
  const pair = discussionPair(question);
  if (pair?.length === 2) return pair;
  const topic = firstDiscussion.exec(question)?.[1]?.trim();
  return topic ? [topic] : undefined;
}

export function discussionScope(scope: ClientScope) {
  const source = process.env.LIBRAVDB_DISCUSSION_SESSION_KEY;
  return source === "agent:main:main" && (!scope.agentId || scope.agentId === "main") &&
    !!scope.sessionKey && (scope.sessionKey === source || scope.sessionKey === process.env.LIBRAVDB_DISCUSSION_REPLAY_KEY);
}

// Expand the existing transcript vocabulary before sending structured operands.
// Numeric identifiers remain whole tokens. No dates or sequence inferred here.
function aliases(topic: string) {
  const parts = topic.trim().split(" ");
  const label = parts[0].toLowerCase();
  if (parts.length === 2 && ["prop","prop.","proposition"].includes(label) &&
      parts[1] && [...parts[1]].every(c => c >= "0" && c <= "9")) {
    return ["prop " + parts[1], "proposition " + parts[1]];
  }
  return [topic];
}

type Row = { ID:string; role:string; content:string; MS:number };
type Evidence = {kind?:string;operand?:string;recordId?:string;version?:string;localTime?:string;role:string;identity:string; startByte?:number; eventTime:string; snapshot:string; quote:string};
type Answer = {sameMessage?:boolean;mentionOrder?:string[];status:string; order?:string; evidence?:Evidence[]; time?:string; coverage?:string};
export function describeOrder(answer:Answer,topics:string[]) {
  const [a,b] = answer.evidence ?? [];
  if (answer.status !== "STATUS_RESOLVED" || !a?.identity || !b?.identity ||
      !a.snapshot || a.snapshot !== b.snapshot || answer.coverage !== "retained_direct_messages") return answer;
  const sameMessage = a.identity === b.identity && a.eventTime === b.eventTime;
  const left = a.startByte ?? 0, right = b.startByte ?? 0;
  const mentionOrder = sameMessage && left !== right ? (left < right ? topics : [...topics].reverse()) : undefined;
  return {...answer,sameMessage,mentionOrder,...(sameMessage ? {elapsedSeconds:0} : {})};
}

export async function queryMentions(client:LibravDBClient,collection:string,query:string,topics:string[],zone:string|undefined,options:QueryOptions) {
  const pages = await indexDiscussion(client,collection);
  if (!pages) return;
  return readMentions(client,collection,query,topics,zone,options,pages);
}

export async function indexDiscussion(client:LibravDBClient,collection:string) {
  const sqlite = "node:sqlite";
  const { DatabaseSync } = await import(sqlite);
  const root = process.env.OPENCLAW_STATE_DIR || join(homedir(), ".openclaw");
  const db = new DatabaseSync(join(root,"agents","main","agent","openclaw-agent.sqlite"), {readOnly:true});
  let rows:Row[];
  try {
    rows = db.prepare(`SELECT f.message_id AS ID,f.role AS role,f.text AS content,CAST(f.timestamp AS INTEGER) AS MS
      FROM session_transcript_fts f JOIN session_windows w ON w.session_id=f.session_id
      WHERE w.session_key=? AND w.chat_type='direct' AND f.role IN ('user','assistant')
      ORDER BY MS,ID LIMIT 8193`).all(process.env.LIBRAVDB_DISCUSSION_SESSION_KEY);
  } finally { db.close(); }
  if (!rows.length || rows.length>8192) return;
  const turns = ordinaryTurnMessages(rows).filter(r => !r.content.trimStart().startsWith("[tool:") &&
    !mentionTopics(r.content.trim().split("?")[0]+"?"));
  const pages:string[]=[];
  for(let n=0;n<turns.length;n+=64){
    const data=JSON.stringify(turns.slice(n,n+64).map(({ID,role,content,MS})=>({ID,Role:role,Text:content,MS})));
    if(Buffer.byteLength(data)>512*1024) return;
    const id=createHash("sha256").update(data).digest("hex");
    await client.insertMentionPage(collection,id,data);
    pages.push(id);
  }
  if (!pages.length) return;
  return pages;
}

async function readMentions(client:LibravDBClient,collection:string,query:string,topics:string[],zone:string|undefined,options:QueryOptions,pages:string[]) {
  const [left,right]=topics.map(t=>JSON.stringify(aliases(t)));
  const timeZone=zone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const response=await client.queryMemory(query,[collection],timeZone,{
    ...options,domain:"first_mention",predicate:pages.join(","),operation:right?"order":"when",
    operands:right?{left,right}:{event:left}
  }) as Answer;
  const clock = new Intl.DateTimeFormat("en-US", {timeZone,year:"numeric",month:"long",day:"numeric",
    hour:"numeric",minute:"2-digit",second:"2-digit",timeZoneName:"short"});
  for (const e of response.evidence ?? []) e.localTime=clock.format(new Date(e.eventTime));

  return topics.length===2 ? describeOrder(response,topics) : response;
}

// Carry only the label vocabulary from recent user questions. A new question
// must name its own identifiers. No transcript contents are cached here.
export function referencedTopics(query:string, history:string[]) {
  const families = new Map<string,string>();
  const digits = (s:string) => !!s && [...s].every(c=>c>="0" && c<="9");
  for (const text of history.slice(-8)) {
    for (const topic of mentionTopics(text.trim().split("?")[0]+"?") ?? []) {
      const [name,id,extra] = topic.split(" ");
      if (!extra && digits(id)) {
        for (const alias of aliases(topic)) families.set(alias.split(" ")[0].toLowerCase(),name);
      }
    }
  }
  if (!families.size) return [];
  const tokens = [...new Intl.Segmenter("en",{granularity:"word"}).segment(query)]
    .filter(t=>t.isWordLike).map(t=>t.segment);
  const result = new Set<string>();
  for (let i=1;i<tokens.length;i++) {
    const name = families.get(tokens[i-1].toLowerCase());
    if (name && digits(tokens[i])) result.add(name+" "+tokens[i]);
  }
  return result.size<=2 ? [...result] : [];
}

export function projectMention(answer:Answer,topics:string[]) {
  const [source,...rest] = answer.evidence ?? [];
  if (!source?.identity || !source.snapshot || answer.status!=="STATUS_RESOLVED" ||
      answer.coverage!=="retained_direct_messages") return;
  if (topics.length===2) {
    if (!rest[0] || rest[0].snapshot!==source.snapshot) return;
    return {claims:undefined,topics,order:answer.order,sameMessage:answer.sameMessage,mentionOrder:answer.mentionOrder,
      times:[source.localTime,rest[0].localTime]};
  }
  const allowed = new Set(aliases(topics[0]).map(label=>label.toLowerCase()));
  const claims = rest.filter(e=>e.kind==="entity_claim" && e.operand && allowed.has(e.operand.toLowerCase()) &&
    e.snapshot===source.snapshot && e.identity===source.identity && e.eventTime===source.eventTime &&
    e.role===source.role && e.recordId===source.recordId && e.version===source.version)
    .map(e=>({entity:topics[0],quote:e.quote}));
  return {topic:topics[0],time:source.localTime,role:source.role,mention:source.quote,
    ...(claims.length ? {claims} : {})};
}

// OpenClaw can deliver the new prompt before appending its user message.
// A forecast hint may be absent on both preflight and tool continuations.
export function discussionPlan(query: string, history: string[]) {
  const question = query.split("?")[0].trim() + "?";
  const temporal = mentionTopics(question);
  const groups = temporal ? [temporal] : referencedTopics(question, history).map(topic => [topic]);
  return { question, temporal, groups };
}
