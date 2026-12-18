import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import type { LibravDBClient, QueryOptions } from "./libravdb-client.js";
import type { ClientScope } from "./plugin-runtime.js";
import { ordinaryTurnMessages } from "./dream-routing.js";
import { aliases } from "./discussion-terms.js";
export { discussionOperands as mentionTopics } from "./discussion-terms.js";

export function discussionScope(scope: ClientScope) {
  const source = process.env.LIBRAVDB_DISCUSSION_SESSION_KEY;
  return source === "agent:main:main" && (!scope.agentId || scope.agentId === "main") &&
    !!scope.sessionKey && (scope.sessionKey === source || scope.sessionKey === process.env.LIBRAVDB_DISCUSSION_REPLAY_KEY);
}

type Row = { ID:string; role:string; content:string; MS:number };
type Evidence = {kind?:string;operand?:string;recordId?:string;version?:string;localTime?:string;role:string;identity:string; startByte?:number;endByte?:number;collection?:string; eventTime:string; snapshot:string; quote:string};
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
  const pages=await indexDiscussion(client,collection);
  if (!pages) return;
  return readMentions(client,collection,query,topics,zone,options,pages);
}

async function indexDiscussion(client:LibravDBClient,collection:string) {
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
  // Preserve the original timeline. A question may establish a mention
  // but is never itself a declarative claim.
  const turns = ordinaryTurnMessages(rows).filter(r => !r.content.trimStart().startsWith("[tool:"));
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

// The same token join is used for every turn. No intent classification,
// question templates or history-dependent subject vocabulary.
const segmenter = new Intl.Segmenter(undefined,{granularity:"word"});
export function identifiers(text:string) {
  const words = [...segmenter.segment(text)].filter(t=>t.isWordLike).map(t=>t.segment);
  const result = new Map<string,string[]>();
  const digits=(word:string)=>[...word].every(c=>c>="0"&&c<="9");
  for(let i=1;i<words.length;i++){
    if(!digits(words[i]) || digits(words[i-1]))continue;
    const key=words[i-1]+" "+words[i];
    const forms=aliases(key);
    const id=forms[0].toLowerCase();
    if(!result.has(id))result.set(id,[key,...forms.filter(x=>x.toLowerCase()!==key.toLowerCase())]);
  }
  return [...result.values()];
}

export function evidenceRows(answer:Answer & {stop?:string;truncated?:boolean},pages:string[],collection:string){
  const rows=answer.evidence;
  if(answer.status!=="STATUS_RESOLVED"||answer.stop!=="evidence_projection"||answer.truncated||
      answer.coverage!=="retained_direct_messages"||!rows?.length)return;
  const groups=new Map<string,{message:number;speaker:string;time:string;claims:{relation:string;subject:string;text:string;startByte:number}[]}>();
  const versions=new Map<string,string>();
  const clock=new Intl.DateTimeFormat("en-US",{timeZoneName:"short",year:"numeric",month:"long",
    day:"numeric",hour:"numeric",minute:"2-digit",second:"2-digit",fractionalSecondDigits:3});
  for(const w of rows){
    if(!w.identity||!w.snapshot||w.snapshot!==rows[0].snapshot||!w.version||!w.recordId||!pages.includes(w.recordId)||
       w.collection!=="_internal:mentions:"+collection||!w.operand||!w.quote||!["assistant","user"].includes(w.role)||
       !w.kind||!["first_recorded_mention","entity_claim","context_claim","recorded_statement"].includes(w.kind)||
       w.endByte!==(w.startByte??0)+Buffer.byteLength(w.quote))return;
    const source=JSON.stringify([w.recordId,w.version,w.role,w.eventTime]);
    if(versions.has(w.identity)&&versions.get(w.identity)!==source)return;
    versions.set(w.identity,source);
    let group=groups.get(w.identity);
    if(!group){
      group={message:groups.size+1,speaker:w.role,time:clock.format(new Date(w.eventTime)),claims:[]};
      groups.set(w.identity,group);
    }
    group.claims.push({relation:w.kind,subject:w.operand,text:w.quote,startByte:w.startByte??0});
  }
  return Array.from(groups.values());
}

export async function readEvidence(client:LibravDBClient,collection:string,query:string){
  if(!query||Buffer.byteLength(query)>4096)return;
  const keys=identifiers(query);
  if(keys.length>4)return;
  const pages=await indexDiscussion(client,collection);
  if(!pages)return;
  const operands=Object.fromEntries(keys.map((forms,i)=>[String(i),JSON.stringify(forms)]));
  const answer=await client.queryMemory(query,[collection],undefined,{
    domain:"evidence_projection",operation:"when",predicate:pages.join(","),operands,
  }) as Answer;
  return evidenceRows(answer,pages,collection);
}
