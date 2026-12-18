import type { LibravDBClient } from "./libravdb-client.js";
import { indexDiscussion } from "./mention-index.js";

const segmenter = new Intl.Segmenter("en", {granularity:"word"});
const digits = (word:string) => [...word].every(c => c >= "0" && c <= "9");

// Recognize a bounded request language. Numbers are complete identifier
// tokens, never similarity features or substrings of other identifiers.
export function sourcePlan(query:string) {
  if (!query || query.length > 4096) return;
  const words = [...segmenter.segment(query.split("?")[0])]
    .filter(t => t.isWordLike).map(t => t.segment);
  const tokens = new Set(words.map(w => w.toLowerCase()));
  const has = (...terms:string[]) => terms.some(t => tokens.has(t));
  if (!has("we","our","discussion","discuss","discussed","conversation")) return;
  const labels:string[] = [];
  for (let i=1;i<words.length;i++) {
    if (digits(words[i]) && !digits(words[i-1])) labels.push(words[i-1]+" "+words[i]);
  }
  const lower = words.map(w => w.toLowerCase());
  if (!["what","which","how","when","did","who"].includes(lower[0])) return;
  // A literal discussion topic can also be an ordinary noun phrase.
  // Only accept a complete complement; never guess where a phrase ends.
  const verb = lower.indexOf("discuss");
  const noun = lower.indexOf("discussion");
  const start = verb >= 0 ? verb+1 : noun >= 0 && lower[noun+1] === "of" ? noun+2 : -1;
  if (start > 0 && has("first","earliest") && (has("when") || has("which"))) {
    const split = lower.indexOf("or",start);
    if (has("which") && split > start && split+1 < words.length) {
      labels.splice(0, labels.length, words.slice(start,split).join(" "), words.slice(split+1).join(" "));
    } else if (has("when") && split < 0 && words.length > start) {
      labels.splice(0, labels.length, words.slice(start).join(" "));
    }
  }
  if (labels.length === 0 || labels.length > 2) return;
  const pair = labels.length === 2;
  const order = pair && has("first","earlier","before");
  const when = !pair && has("when","date") && has("first","earliest");
  if (!order && !when && !has("contrast","compare","compared","say","said","describe","discuss","discussed")) return;
  const [left,right] = labels.map(label => JSON.stringify([label]));
  const operands: Record<string,string> = pair ? {left,right} : {event:left};
  return {operation:pair?"order":"when", operands,
    domain:order?"source_order":when?"source_when":"source_claims"};
}

export const unknownSource = "I don’t have enough verified discussion evidence to answer that.";

export async function readSource(client:LibravDBClient,collection:string,query:string,
  plan:NonNullable<ReturnType<typeof sourcePlan>>) {
  const pages = await indexDiscussion(client,collection);
  if (!pages) return unknownSource;
  const result = await client.queryMemory(query,[collection],Intl.DateTimeFormat().resolvedOptions().timeZone,
    {...plan,predicate:pages.join(",")}) as {
      status:string;stop:string;coverage:string;truncated?:boolean;explanation?:{reasons?:string[]};
    };
  const lines = result.explanation?.reasons;
  if (result.status !== "STATUS_RESOLVED" || result.stop !== "source_proved" ||
      result.coverage !== "retained_direct_messages" || result.truncated || !lines?.length) return unknownSource;
  return lines.join("\n");
}

export interface DispatchEvent {
  ctx:{SessionKey?:string;ChatType?:string;RawBody?:string;BodyForAgent?:string};
  sessionKey?:string;sendPolicy:string;suppressUserDelivery?:boolean;isTailDispatch?:boolean;
}
export interface DispatchContext {
  dispatchKind:string;abortSignal?:AbortSignal;
  dispatcher:{sendFinalReply(payload:{text:string}):boolean;getQueuedCounts():unknown};
  recordProcessed(status:string):void;markIdle(reason:string):void;
}
