import type { QueryOptions, QueryCut } from "./libravdb-client.js";

const cutSchema = {
  type: "object", additionalProperties: false,
  properties: {
    knownLsn: { type: "string", pattern: "^[1-9][0-9]{0,19}$" },
    knownAt: { type: "string", description: "Knowledge cutoff as an RFC3339 timestamp" },
    validAt: { type: "string", description: "Independent fact validity time as an RFC3339 timestamp" },
  },
};
export const querySchema = {
  type: "object", additionalProperties: false, required: ["query"],
  properties: {
    query: {type: "string", maxLength: 4096, description: "Preserve the full question. For first mentions use 'When did we first discuss <topic>?' with corpus=all. Keep the original topic without adding search keywords."},
    operation: {type: "string", enum: ["auto","when","duration","order","explain","as_of","revision","compare","count"]},
    operands: {type: "object", additionalProperties: {type:"string"}, description: "Named descriptions. Use event, start/end, left/right, or target and optional release."},
    zone: {type: "string", description: "IANA time zone for calendar conversions"},
    unit: {type:"string", enum:["calendar_day","elapsed_second"]},
    corpus: {type:"string", enum:["all","memory","sessions"]},
    maxRounds: {type:"integer", minimum:1, maximum:2},
    maxEvidence: {type:"integer", minimum:1, maximum:12},
    referenceTime: {type:"string",description:"RFC3339 anchor for relative question constraints"},
    constraints: {type:"array",maxItems:4,items:{
      type:"object",additionalProperties:false,required:["op","left","right"],
      properties:{op:{type:"string",enum:["before","after","between"]},left:{type:"string"},right:{type:"string",description:"Operand, ISO date, today/yesterday/tomorrow, or comma-separated start and exclusive end dates for between"}},
    }},
    kind: {type:"string"},
    signals: {type:"array", items:{type:"string"}},
    domain: {type:"string", enum:["projects"]},
    predicate: {type:"string", enum:["lead"]},
    history: {
      type:"object", additionalProperties:false, required:["keys"],
      properties:{
        keys:{type:"array",items:{type:"string"},minItems:1,maxItems:8,description:"Stable record IDs in the user's durable collection or the selected session"},
        left:cutSchema,right:cutSchema,from:{type:"string"},until:{type:"string"},
      },
    },
  },
};

function parseCut(raw: unknown): QueryCut {
  const value = raw as Record<string,string>;
  if (!value || typeof value !== "object" || (value.knownLsn !== undefined && value.knownAt !== undefined)) throw new TypeError("Invalid cut");
  const cut: QueryCut = {};
  if (value.validAt) cut.validAt = value.validAt;
  if (value.knownAt) cut.knowledge = {case:"knownAt", value:value.knownAt};
  if (value.knownLsn !== undefined) {
    if (typeof value.knownLsn !== "string" || !/^[1-9][0-9]{0,19}$/.test(value.knownLsn) || BigInt(value.knownLsn) > 0xffffffffffffffffn) throw new TypeError("Invalid LSN");
    cut.knowledge = {case:"knownLsn",value:BigInt(value.knownLsn)};
  }
  return cut;
}

// Pick the public fields explicitly. Scope and transport headers come from the host.
export function parseQueryOptions(params: Record<string,unknown>): QueryOptions {
  const options: QueryOptions = {};
  for (const key of ["operation","unit","domain","predicate","kind","operands","signals","maxRounds","maxEvidence","referenceTime","constraints"] as const) {
    if (params[key] !== undefined) Object.assign(options, {[key]: params[key]});
  }
  if (params.history !== undefined) {
    const h = params.history as Record<string,unknown>;
    if (!Array.isArray(h.keys) || !h.keys.every(k=>typeof k==="string")) throw new TypeError("Invalid record keys");
    options.history = {keys:h.keys};
    if (h.left) options.history.left = parseCut(h.left);
    if (h.right) options.history.right = parseCut(h.right);
    if (typeof h.from==="string") options.history.from=h.from;
    if (typeof h.until==="string") options.history.until=h.until;
  }
  return options;
}
