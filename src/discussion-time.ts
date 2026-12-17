import { homedir } from "node:os";
import { join } from "node:path";
interface DatabaseSync {
  prepare(sql: string): { all(...args: string[]): Record<string, unknown>[] };
  close(): void;
}
const sqliteModule = "node:sqlite";
import type { QueryOptions } from "./libravdb-client.js";

const firstDiscussion = /^when did we first (?:discuss|mention|talk about|speak about) (?:the )?([\p{L}\p{N}][\p{L}\p{N} '-]{0,119})\??$/iu;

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
  const rows = db.prepare(`
    SELECT f.message_id, f.timestamp, f.role, f.text, snippet(session_transcript_fts,0,'','','…',16) AS excerpt
    FROM session_transcript_fts f JOIN session_windows w ON w.session_id=f.session_id
    WHERE session_transcript_fts MATCH ? AND w.session_key=? AND w.chat_type='direct'
      AND f.role IN ('user','assistant') AND CAST(f.timestamp AS INTEGER)>0
    ORDER BY CAST(f.timestamp AS INTEGER), f.message_id LIMIT 32
  `).all(expression, sessionKey);
  for (const row of rows) {
    const text = String(row.text);
    if (/write a dream diary entry from these memory fragments|which came first|when did we first (?:discuss|mention|talk|speak)|^\s*\[tool:/i.test(text)) continue;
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
      coverage: "retained_session_index", stop: "earliest_recorded_phrase",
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

export async function discussionTime(ctx: {agentId?:string;sessionKey?:string}, query:string,
  options: QueryOptions, zone?:string) {
  const topic = firstDiscussion.exec(query.trim())?.[1]?.trim();
  const pair = discussionPair(query);
  const comparing = pair?.length === 2;
  if ((!topic && !comparing) || !ctx.sessionKey || ctx.sessionKey !== process.env.LIBRAVDB_DISCUSSION_SESSION_KEY ||
      ctx.sessionKey !== "agent:main:main" || (ctx.agentId && ctx.agentId !== "main") ||
      !["auto",comparing ? "order" : "when"].includes(options.operation ?? "auto") ||
      Object.keys(options).some(k => !["operation","maxRounds","maxEvidence"].includes(k))) return;
  try {
    const { DatabaseSync } = await import(sqliteModule);
    const root = process.env.OPENCLAW_STATE_DIR || join(homedir(), ".openclaw");
    const db = new DatabaseSync(join(root,"agents","main","agent","openclaw-agent.sqlite"), {readOnly:true});
    try {
      if (comparing && (options.maxEvidence ?? 2) >= 2) return compareDiscussions(db, ctx.sessionKey, pair, zone);
      if (topic) return findDiscussion(db, ctx.sessionKey, topic, zone);
    }
    finally { db.close(); }
  } catch {
    // Older OpenClaw installations may not have a transcript index.
    return;
  }
}
