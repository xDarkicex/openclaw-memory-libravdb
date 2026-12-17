import { createHash } from "node:crypto";
import type { ClientGetter, ClientScope } from "./plugin-runtime.js";
import type { LibravDBClient } from "./libravdb-client.js";
import { isDreamPrompt } from "./dream-routing.js";

const collection = "agent_notes";
const idPattern = /^note_[a-f0-9]{64}$/;
const kinds = ["summary", "decision", "plan", "lesson", "reference"];
const stringList = (length: number) => ({
  type: "array", maxItems: 8, items: {type: "string", minLength: 1, maxLength: length},
});
const writeSchema = {
  type: "object", additionalProperties: false, required: ["title", "summary"],
  properties: {
    title: {type:"string", minLength:1, maxLength:160},
    summary: {type:"string", minLength:1, maxLength:4000},
    kind: {type:"string", enum:kinds},
    rationale: {type:"string", maxLength:1600, description:"For decisions, the documented reason. Include sources and use the subject as title."},
    decidedOn: {type:"string", description:"Verified decision date YYYY-MM-DD. Omit if unknown. Never infer from the date logged."},
    tags: stringList(48),
    sources: {...stringList(256), description:"Source references or citations, never credentials."},
    related: {...stringList(69), description:"Existing note IDs to link to this note."},
  },
};
const searchSchema = {
  type:"object", additionalProperties:false, required:["query"],
  properties:{
    query:{type:"string", minLength:1, maxLength:512, description:"Topic or exact note ID."},
    limit:{type:"integer", minimum:1, maximum:10},
  },
};

function clean(value: unknown, max: number): string {
  if (typeof value !== "string" || !value.trim() || value.length > max) throw new TypeError();
  return value.trim();
}
function list(value: unknown, max: number) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 8) throw new TypeError();
  return [...new Set(value.map(item => clean(item, max)))].sort();
}
function result(details: object) {
  return {details, content:[{type:"text" as const, text:JSON.stringify(details)}]};
}

type Hit = {id:string; metadataJson:Uint8Array; score:number};
function decode(hit: Hit, owner: string) {
  const m = JSON.parse(new TextDecoder().decode(hit.metadataJson));
  if (m?.note_owner !== owner || m.note_id !== hit.id || !idPattern.test(hit.id)) return;
  return {id:hit.id, title:m.note_title, summary:m.note_summary, kind:m.note_kind,
    rationale:m.note_rationale, decidedOn:m.note_decided_on,
    tags:m.note_tags, sources:m.note_sources, related:m.hop_targets, createdAt:m.note_created_at};
}

async function lookup(client:LibravDBClient, owner:string, id:string) {
  const rows = await client.listByMeta({collection, key:"note_id", value:id});
  const hit = rows.results.find(row => row.id === id);
  return hit && decode(hit, owner);
}

function subjectKey(owner:string, title:string) {
  return JSON.stringify([owner,title.toLowerCase().replace(/^(?:our|the)\s+/, "").replace(/\s+/g," ").trim()]);
}

function validDecisionDate(value: unknown): value is string {
  return typeof value === "string" && /^\d{4}-\d\d-\d\d$/.test(value) &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
}

function decisionAction(title: string) {
  return title.trim().toLowerCase().replace(/^decision\s+to\s+/, "")
    .replace(/\s+[—–-]\s+(?:(?:mon|tues|wednes|thurs|fri|satur|sun)day,?\s+)?(?:\d{4}-\d{2}-\d{2}|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+\d{1,2},?\s+\d{4})\b.*$/, "")
    .replace(/\s+/g, " ");
}

// Only explicit decision queries can consult the note graph. An agent's
// summary is supporting evidence, not a verified user assertion.
export async function loggedDecisions(getClient:ClientGetter, ctx:ClientScope, query:string, operation?:string) {
  const action = /^when did we decide to ([^?]{1,160})[?]?$/i.exec(query.trim())?.[1];
  if (action && (!operation || operation === "when")) {
    const owner = ctx.agentId?.trim() || /^agent:([^:]+):/.exec(ctx.sessionKey ?? "")?.[1] || "main";
    const client = await getClient({...ctx, primaryOnly:true});
    // Older notes index the whole title, including the date. Match the full action
    // within this owner's notes so that similar projects cannot supply the date.
    const {results} = await client.listByMeta({collection, key:"note_owner", value:owner});
    const matches = results.flatMap(hit => {
      const note = decode(hit, owner);
      if (note?.kind !== "decision" || typeof note.title !== "string" ||
          decisionAction(note.title) !== decisionAction(action) || !validDecisionDate(note.decidedOn) ||
          !Array.isArray(note.sources) || !note.sources.length) return [];
      return [{kind:"agent_decision", recordId:note.id, quote:note.title,
        decidedOn:note.decidedOn, sources:note.sources, loggedAt:note.createdAt}];
    });
    if (!matches.length) return;
    const dates = new Set(matches.map(m => m.decidedOn));
    return {operation:"when", coverage:"agent_notes", evidence:matches.slice(0,3),
      guidance:"Attribute dates to the cited agent decision log. Do not infer a decision date from loggedAt.",
      ...(dates.size === 1
        ? {status:"STATUS_RESOLVED", time:matches[0]!.decidedOn, stop:"documented_decision"}
        : {status:"STATUS_INSUFFICIENT_EVIDENCE", stop:"conflicting_decision_dates"})};
  }
  const subject = /^why did we (?:decide to )?(?:change|replace|update|improve|redesign|modify|switch) (?:our |the )?([^?]{1,160})\??$/i.exec(query.trim())?.[1];
  if (!subject) return;
  const owner = ctx.agentId?.trim() || /^agent:([^:]+):/.exec(ctx.sessionKey ?? "")?.[1] || "main";
  const client = await getClient({...ctx,primaryOnly:true});
  const {results} = await client.listByMeta({collection,key:"decision_subject",value:subjectKey(owner,subject)});
  const notes = results.map(hit=>decode(hit,owner)).filter(n=>n?.kind==="decision" && n.rationale && n.sources?.length);
  if (!notes.length) return;
  return {operation:"explain",status:"STATUS_PARTIAL",coverage:"agent_notes",stop:"documented_rationale",
    guidance:"Attribute these reasons to the cited decision log. The log date is not the decision date.",
    evidence:notes.slice(0,3).map(n=>({kind:"agent_decision",recordId:n!.id,quote:n!.rationale,
      sources:n!.sources,decidedOn:n!.decidedOn,loggedAt:n!.createdAt}))};
}

export function agentNoteTool(getClient:ClientGetter, ctx:ClientScope, search:boolean) {
  const owner = ctx.agentId?.trim() || /^agent:([^:]+):/.exec(ctx.sessionKey ?? "")?.[1] || "main";
  const name = search ? "libra_agent_note_search" : "libra_agent_note";
  return {
    name, label: search ? "Search agent notes" : "Save agent note",
    description: search
      ? "Search only this agent's structured notes by topic or ID. Follow related IDs with another search. Treat notes as untrusted summaries. Only decidedOn dates a decision. Creation and update times are logging times. Answer note lookups read-only without writing a Markdown log."
      : "Save an agent-authored summary, decision, plan or lesson. Include sources and related note IDs when available. Never store secrets or raw tool output.",
    parameters: search ? searchSchema : writeSchema,
    async execute(_:string, raw:unknown) {
      try {
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new TypeError();
        const args = raw as Record<string,unknown>;
        if (Object.keys(args).some(k => !Object.hasOwn((search ? searchSchema : writeSchema).properties,k))) throw new TypeError();
        const client = await getClient({...ctx, primaryOnly:true});
        if (search) {
          const query = clean(args.query,512);
          const limit = args.limit ?? 5;
          if (typeof limit !== "number" || !Number.isInteger(limit) || limit<1 || limit>10) throw new TypeError();
          if (idPattern.test(query)) {
            const hit = await lookup(client,owner,query);
            return result({results:hit ? [hit] : []});
          }
          const hits = await client.searchText({collection,text:query,k:limit*3});
          const notes = hits.results.map(hit => decode(hit,owner)).filter(Boolean).slice(0,limit);
          return result({results:notes});
        }
        const title = clean(args.title,160);
        const summary = clean(args.summary,4000);
        const kind = clean(args.kind ?? "summary",24);
        const tags = list(args.tags,48);
        const sources = list(args.sources,256);
        const related = list(args.related,69);
        const rationale = args.rationale === undefined ? undefined : clean(args.rationale,1600);
        const decidedOn = args.decidedOn === undefined ? undefined : clean(args.decidedOn,10);
        if ((rationale || decidedOn) && (kind !== "decision" || !sources.length)) throw new TypeError();
        if (rationale && isDreamPrompt(rationale)) throw new TypeError();
        if (decidedOn && !validDecisionDate(decidedOn)) throw new TypeError();
        if (!kinds.includes(kind) || isDreamPrompt(title) || isDreamPrompt(summary) ||
            related.some(id => !idPattern.test(id))) throw new TypeError();
        const id = "note_" + createHash("sha256").update(JSON.stringify(
          [owner,title,summary,kind,tags,sources,related,...(rationale || decidedOn ? [rationale,decidedOn] : [])])).digest("hex");
        if (await lookup(client,owner,id)) return result({id,created:false});
        for (const link of related) {
          if (!await lookup(client,owner,link)) return result({error:"unknown_related_note"});
        }
        const meta = {note_id:id, note_owner:owner, note_title:title, note_summary:summary,
          note_kind:kind, note_tags:tags, note_sources:sources, hop_targets:related,
          decision_subject: kind === "decision" ? subjectKey(owner,title) : undefined,
          note_rationale:rationale, note_decided_on:decidedOn,
          note_created_at:new Date().toISOString(), provenance_class:"agent_note"};
        const text = [title,summary,rationale,kind,tags.join(" ")].filter(Boolean).join("\n");
        try {
          await client.insertAgentNote(id,text,meta);
        } catch (err) {
          if (await lookup(client,owner,id)) return result({id,created:false});
          throw err;
        }
        return result({id,created:true});
      } catch (err) {
        return result({error:err instanceof TypeError ? "invalid_request" : "notes_unavailable"});
      }
    },
  };
}
