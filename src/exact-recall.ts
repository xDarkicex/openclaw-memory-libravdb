type Candidate = { text: string; score: number };

function subjectEnd(text: string, verb: number) {
  let end = verb;
  while (end > 0 && /[ \t]/.test(text[end - 1]!)) end--;
  return end;
}

function subjectStart(text: string, token: string, verb: number) {
  let end = subjectEnd(text, verb);
  if (end === verb || !end) return -1;
  const close = text[end - 1];
  const quote = /["'\x60]/.test(close!);
  if (quote) end--;
  if (!text.endsWith(token, end)) return -1;
  const start = end - token.length;
  if (quote) return text[start - 1] === close ? start - 1 : -1;
  return /[\p{L}\p{N}_-]/u.test(text[start - 1] ?? "") ? -1 : start;
}

function question(text: string) {
  return text.includes("?") || /\bwhat\s+does\b/i.test(text) ||
    /^\s*(?:who|what|when|where|why|how)\b/i.test(text);
}

// Match a literal subject immediately before "means". Preserve multiline
// definitions through the first sentence terminator, as in existing cards.
export function definition(text: string, token: string): string | undefined {
  if (!text.includes(token)) return;
  const verbs = /\bmeans[ \t]+(?=\S)/gi;
  const stop = /[.!?](?=\s|$)/g;
  let checked = 0;
  let match: RegExpExecArray | null;
  while ((match = verbs.exec(text))) {
    const start = subjectStart(text, token, match.index);
    if (start < 0) continue;
    stop.lastIndex = verbs.lastIndex;
    const end = stop.exec(text)?.index;
    const limit = end === undefined ? text.length : end + 1;
    const prefix = text.slice(checked, start);
    const line = checked + prefix.lastIndexOf("\n") + 1;
    if (!question(text.slice(line, limit))) return text.slice(start, limit).trim();
    checked = limit;
    verbs.lastIndex = limit;
  }
  return;
}

// Keep the first hit on equal scores. Only qualifying definitions previously
// received the constant "means" bonus, so it cancels out across candidates.
export function bestDefinition(hits: readonly Candidate[], token: string) {
  let best: string | undefined;
  let score = -Infinity;
  for (const hit of hits) {
    if (typeof hit?.text !== "string") continue;
    const fact = definition(hit.text, token);
    if (!fact) continue;
    const rank = hit.score + (/\b(remember|durable|fact)\b/i.test(hit.text) ? 10 : 0);
    if (best !== undefined && rank <= score) continue;
    best = fact;
    score = rank;
  }
  return best;
}
