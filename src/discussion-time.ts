import { homedir } from "node:os";
import { join } from "node:path";
interface DatabaseSync {
  prepare(sql: string): { all(...args: string[]): Record<string, unknown>[] };
  close(): void;
}
const sqliteModule = "node:sqlite";
import type { QueryOptions } from "./libravdb-client.js";

const firstDiscussion = /^when did we first (?:discuss|mention|talk about|speak about) (?:the )?([\p{L}\p{N}][\p{L}\p{N} '-]{0,119})\??$/iu;

// An utterance timestamp establishes when a topic came up, not when the
// underlying event occurred. Never use this for general event-date queries.
export function findDiscussion(db: DatabaseSync, sessionKey: string, topic: string, zone?: string) {
  const phrase = '"' + topic.replaceAll('"', '""') + '"';
  const rows = db.prepare(`
    SELECT f.message_id, f.timestamp, f.role, f.text, snippet(session_transcript_fts,0,'','','…',16) AS excerpt
    FROM session_transcript_fts f JOIN session_windows w ON w.session_id=f.session_id
    WHERE session_transcript_fts MATCH ? AND w.session_key=? AND w.chat_type='direct'
      AND f.role IN ('user','assistant') AND CAST(f.timestamp AS INTEGER)>0
    ORDER BY CAST(f.timestamp AS INTEGER), f.message_id LIMIT 32
  `).all(phrase, sessionKey);
  for (const row of rows) {
    const text = String(row.text);
    if (/write a dream diary entry from these memory fragments|when did we first (?:discuss|mention|talk|speak)|^\s*\[tool:/i.test(text)) continue;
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
        eventTime: instant, precision: "instant", quote: String(row.excerpt).slice(0, 400)}],
    };
  }
}

export async function discussionTime(ctx: {agentId?:string;sessionKey?:string}, query:string,
  options: QueryOptions, zone?:string) {
  const topic = firstDiscussion.exec(query.trim())?.[1]?.trim();
  if (!topic || !ctx.sessionKey || ctx.sessionKey !== process.env.LIBRAVDB_DISCUSSION_SESSION_KEY ||
      ctx.sessionKey !== "agent:main:main" || (ctx.agentId && ctx.agentId !== "main") ||
      !["auto","when"].includes(options.operation ?? "auto") ||
      Object.keys(options).some(k => !["operation","maxRounds","maxEvidence"].includes(k))) return;
  try {
    const { DatabaseSync } = await import(sqliteModule);
    const root = process.env.OPENCLAW_STATE_DIR || join(homedir(), ".openclaw");
    const db = new DatabaseSync(join(root,"agents","main","agent","openclaw-agent.sqlite"), {readOnly:true});
    try { return findDiscussion(db, ctx.sessionKey, topic, zone); }
    finally { db.close(); }
  } catch {
    // Older OpenClaw installations may not have a transcript index.
    return;
  }
}
