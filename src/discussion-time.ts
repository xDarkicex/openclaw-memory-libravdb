import { homedir } from "node:os";
import { join } from "node:path";
interface DatabaseSync {
  prepare(sql: string): { all(...args: string[]): Record<string, unknown>[] };
  close(): void;
}
const sqliteModule = "node:sqlite";
import type { QueryOptions } from "./libravdb-client.js";

export const firstDiscussion = /^when did we first (?:discuss|mention|talk about|speak about) (?:the )?([\p{L}\p{N}][\p{L}\p{N} '-]{0,119})\??$/iu;

export function discussionPair(query: string) {
  const match = /^which came first,? our discussion of ([^?]+)\??$/i.exec(query.trim());
  if (!match) return;
  const topics = match[1].split(/\s+or\s+/i).map(t => t.replace(/^our discussion of /i, "").trim());
  if (topics.length > 2 || topics.some(t => !t || t.length > 120)) return;
  return topics;
}

// An utterance timestamp establishes when a topic came up, not when the
// underlying event occurred. Never use this for general event-date queries.
export function findDiscussion(db: DatabaseSync, sessionKey: string, topic: string, zone?: string) {
  const phrase = '"' + topic.replaceAll('"', '""') + '"';
  const number = /^(?:prop\.?|proposition)\s+(\d{1,3})$/i.exec(topic)?.[1];
  const expression = number
    ? `"prop ${number}" OR "proposition ${number}" OR "${number} NO" OR "${number} YES"`
    : phrase;
  const change = /^(?:changing|improving|updating|replacing|redesigning) (?:our |the )?(.+?) (?:because of|due to|to address) (.+)$/i.exec(topic);
  const issue = /^(.+?) (?:polluting|contaminating|drowning|crowding out) (?:our |the )?(?:search )?results?$/i.exec(change?.[2] ?? topic);
  const issueTerms = issue && subjectTerms(issue[1].replace(/\bentries\b/ig,""));
  const proposals = change && issueTerms
    ? decisionEvidence(db,sessionKey,change[1],"when")?.evidence
    : undefined;
  const rows = db.prepare(`
    SELECT f.message_id, f.timestamp, f.role, f.text, snippet(session_transcript_fts,0,'','','…',16) AS excerpt
    FROM session_transcript_fts f JOIN session_windows w ON w.session_id=f.session_id
    WHERE session_transcript_fts MATCH ? AND w.session_key=? AND w.chat_type='direct'
      AND f.role IN ('user','assistant') AND CAST(f.timestamp AS INTEGER)>0
    ORDER BY CAST(f.timestamp AS INTEGER), f.message_id LIMIT 32
  `).all(issueTerms ? `(${issueTerms}) AND ${pollutionTerms} AND ${retrievalTerms}` : expression, sessionKey);
  for (const row of rows) {
    const text = String(row.text);
    if (/write a dream diary entry from these memory fragments|which came first|when did we first (?:discuss|mention|talk|speak)|^\s*\[tool:/i.test(text)) continue;
    if (issueTerms && row.role !== "user") continue;
    if (change && issueTerms && !proposals?.some(item => item.recordId === row.message_id)) continue;
    let offset = -1;
    if (number) {
      const named = new RegExp(`\\b(?:prop\\.?|proposition)\\s+${number}\\b`, "i");
      const vote = new RegExp(`\\b${number}\\s+(?:yes|no)\\b`, "i");
      offset = text.search(named);
      if (/\b(?:props?|propositions?|ballot)\b/i.test(text)) {
        const index = text.search(vote);
        if (index >= 0 && (offset < 0 || index < offset)) offset = index;
      }
      if (offset < 0) continue;
    }
    const date = new Date(Number(row.timestamp));
    if (!Number.isFinite(date.getTime()) || date.getTime() > Date.now()) continue;
    const format = new Intl.DateTimeFormat("sv-SE", {timeZone: zone, dateStyle: "short"});
    const instant = date.toISOString();
    return {
      schemaVersion: 1, operation: "when", status: "STATUS_RESOLVED",
      time: format.format(date), zone: format.resolvedOptions().timeZone,
      coverage: "retained_session_index", stop: issueTerms ? "earliest_matching_user_report" : "earliest_recorded_phrase",
      scope: {effective: "current_conversation", sessionsIncluded: true},
      evidence: [{kind: "first_recorded_mention", role: row.role, recordId: row.message_id,
        eventTime: instant, precision: "instant", topic, mentionOffset: offset,
        quote: offset < 0 ? String(row.excerpt).slice(0, 400) : text.slice(Math.max(0,offset-50),offset+80)}],
    };
  }
}

export function compareDiscussions(db: DatabaseSync, key: string, topics: string[], zone?: string) {
  const left = findDiscussion(db,key,topics[0],zone)?.evidence[0];
  const right = findDiscussion(db,key,topics[1],zone)?.evidence[0];
  if (!left || !right) return;
  const same = left.recordId === right.recordId && left.eventTime === right.eventTime;
  const mentionOrder = same && left.mentionOffset >= 0 && right.mentionOffset >= 0 &&
    left.mentionOffset !== right.mentionOffset
    ? (left.mentionOffset < right.mentionOffset ? topics : [...topics].reverse()) : undefined;
  return {
    schemaVersion: 1, operation: "order", status: "STATUS_RESOLVED",
    order: left.eventTime === right.eventTime ? "equal" : left.eventTime < right.eventTime ? "before" : "after",
    sameMessage: same, mentionOrder, coverage: "retained_session_index",
    scope: {effective:"current_conversation",sessionsIncluded:true},
    evidence: [{...left,operand:"left"},{...right,operand:"right"}],
  };
}

// Match the subject of a decision, not words like "why" or "decide".
// Require a user-described problem and a related user proposal in one window.
const decision = /^(why|when) did we (?:decide to )?(?:change|replace|update|improve|redesign|modify|switch) (?:our |the )?([\p{L}\p{N} -]{2,100})\??$/iu;
const retrievalTerms = "(retriev* OR search* OR result* OR recall)";
const pollutionTerms = "(pollut* OR contaminat* OR drown* OR crowd*)";
const problemTerms = `(${pollutionTerms} OR fail* OR broken OR unreliable OR slow OR incorrect OR noise)`;
const problem = /\b(?:pollut|contaminat|drown|crowd|fail|broken|unreliable|slow|incorrect|noise)/i;

function subjectTerms(subject: string) {
  const words = subject.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const retrieval = words.some(w => /^(retrieval|search|recall|results?)$/.test(w));
  const terms = words.filter(w => !/^(system|the|our|for|of)$/.test(w) &&
    !(retrieval && /^(retrieval|search|recall|results?|memory)$/.test(w))).map(w => '"'+w+'"');
  if (retrieval) terms.push(retrievalTerms);
  return terms.join(" AND ");
}

export function decisionEvidence(db: DatabaseSync, key: string, subject: string, operation: string, limit = 6) {
  const terms = subjectTerms(subject);
  if (!terms) return;
  const read = (match: string) => db.prepare(`
    SELECT f.session_id, f.message_id, f.timestamp, f.text
    FROM session_transcript_fts f JOIN session_windows w ON w.session_id=f.session_id
    WHERE session_transcript_fts MATCH ? AND w.session_key=? AND w.chat_type='direct'
      AND f.role='user' AND CAST(f.timestamp AS INTEGER)>0 AND length(f.text)<=1000
    ORDER BY CAST(f.timestamp AS INTEGER) LIMIT 64
  `).all(match,key).filter(r => !/write a dream diary entry|^(why|when|which)\b|^\s*\[tool:/i.test(String(r.text)));
  const proposals = read("filter* OR demot* OR penaliz* OR replac* OR switch* OR decid* OR chang* OR remov*");
  const evidence = new Map<unknown, Record<string,unknown>>();
  for (const issue of read(`(${terms}) AND ${problemTerms}`)) {
    const words = (String(issue.text).toLowerCase().match(/[a-z]{4,}/g) ?? [])
      .filter(w => !problem.test(w) && !/^(this|that|have|with|from|they|their|these|what|would|should|could|about|were|which|search|results?|memory|like|some|there|where)$/.test(w));
    for (const proposal of proposals) {
      if (issue.session_id !== proposal.session_id ||
          Math.abs(Number(issue.timestamp)-Number(proposal.timestamp)) > 10*60_000 ||
          !problem.test(String(proposal.text)) ||
          !words.some(w => String(proposal.text).toLowerCase().split(/\W+/).includes(w))) continue;
      for (const row of [issue,proposal]) {
        evidence.set(row.message_id,{kind:"decision_context",role:"user",recordId:row.message_id,
          eventTime:new Date(Number(row.timestamp)).toISOString(),quote:row.text});
      }
    }
  }
  if (!evidence.size) return;
  return {schemaVersion:1,operation,status:"STATUS_PARTIAL",stop:"related_user_statements",
    coverage:"retained_session_index", scope:{effective:"current_conversation",sessionsIncluded:true},
    missing:[operation==="when" ? "decision_time" : "explicit_causal_link"],
    guidance:"Summarize the cited user concerns and proposals as context. Do not claim a formal decision date or a proven causal link.",
    evidence:[...evidence.values()].sort((a,b) => String(a.eventTime).localeCompare(String(b.eventTime))).slice(0,Math.min(limit || 6,6))};
}

export async function discussionTime(ctx: {agentId?:string;sessionKey?:string}, query:string,
  options: QueryOptions, zone?:string) {
  const topic = firstDiscussion.exec(query.trim())?.[1]?.trim();
  const pair = discussionPair(query);
  const target = decision.exec(query.trim());
  const operation = target?.[1].toLowerCase() === "why" ? "explain" : "when";
  const comparing = pair?.length === 2;
  if ((!topic && !comparing && !target) || !ctx.sessionKey || ctx.sessionKey !== process.env.LIBRAVDB_DISCUSSION_SESSION_KEY ||
      ctx.sessionKey !== "agent:main:main" || (ctx.agentId && ctx.agentId !== "main") ||
      !["auto",comparing ? "order" : operation].includes(options.operation ?? "auto") ||
      Object.keys(options).some(k => !["operation","maxRounds","maxEvidence"].includes(k))) return;
  try {
    const { DatabaseSync } = await import(sqliteModule);
    const root = process.env.OPENCLAW_STATE_DIR || join(homedir(), ".openclaw");
    const db = new DatabaseSync(join(root,"agents","main","agent","openclaw-agent.sqlite"), {readOnly:true});
    try {
      if (target) return decisionEvidence(db,ctx.sessionKey,target[2],operation,options.maxEvidence);
      if (comparing && (options.maxEvidence ?? 2) >= 2) return compareDiscussions(db, ctx.sessionKey, pair, zone);
      if (topic) return findDiscussion(db, ctx.sessionKey, topic, zone);
    }
    finally { db.close(); }
  } catch {
    // Older OpenClaw installations may not have a transcript index.
    return;
  }
}
