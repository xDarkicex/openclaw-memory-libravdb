import type { KernelCompatibleMessage, TurnEntry } from "./manifest.js";

interface Key {
  role: string;
  content: string;
  id?: string;
  host?: string;
}

function equal(a: Key, b: Key, strict: boolean) {
  return a.role === b.role && a.content === b.content && (!strict || a.host === b.host);
}

// KMP failure links enumerate only lengths whose full content matches.
// Missing host IDs act as wildcards, which are not transitive. Include IDs
// in the prefix table only if every ID on both sides is authoritative.
function failureLinks(pattern: Key[], strict: boolean) {
  const links = new Uint32Array(pattern.length);
  let matched = 0;
  for (let i = 1; i < pattern.length; i++) {
    while (matched && !equal(pattern[i]!, pattern[matched]!, strict)) matched = links[matched - 1]!;
    if (equal(pattern[i]!, pattern[matched]!, strict)) matched++;
    links[i] = matched;
  }
  return links;
}

function longestSuffix(tail: Key[], pattern: Key[], strict: boolean, links: Uint32Array) {
  let matched = 0;
  for (const row of tail) {
    while (matched && !equal(row, pattern[matched]!, strict)) matched = links[matched - 1]!;
    if (equal(row, pattern[matched]!, strict)) matched++;
  }
  return matched;
}

// For unusually repetitive mixed-ID histories, compute all conflict counts
// together by exact polynomial convolution (Kronecker substitution). Each
// coefficient sums (a-b)^2 where both IDs exist. Zero means compatible.
// Fixed-width hex digits prevent carries between adjacent coefficients.
function conflictTable(tail: Key[], pattern: Key[]) {
  const ids = new Map<string, bigint>();
  function rank(row: Key) {
    if (!row.host) return 0n;
    if (!ids.has(row.host)) ids.set(row.host, BigInt(ids.size + 1));
    return ids.get(row.host)!;
  }
  const a = tail.map(rank);
  const b = pattern.map(rank).reverse();
  const width = (2n * BigInt(a.length) * BigInt(ids.size) ** 2n).toString(16).length;
  function pack(rows: bigint[], power: bigint) {
    const digits = rows.map(x => (x ? x ** power : 0n).toString(16).padStart(width, "0"));
    return BigInt("0x" + digits.join(""));
  }
  const sums = pack(a, 2n) * pack(b, 0n) + pack(a, 0n) * pack(b, 2n)
    - 2n * pack(a, 1n) * pack(b, 1n);
  const digits = sums.toString(16).padStart(width * a.length, "0");
  const zero = "0".repeat(width);
  return (length: number) => digits.endsWith(zero, digits.length - (length - 1) * width);
}

function compatibleLengths(tail: Key[], pattern: Key[]) {
  const positions: number[] = [];
  pattern.forEach((row, i) => { if (row.host) positions.push(i); });
  let remaining = 4 * pattern.length;
  let table: ReturnType<typeof conflictTable> | undefined;
  return (length: number): boolean => {
    if (table) return table(length);
    for (const i of positions) {
      if (i >= length) break;
      if (--remaining === 0) {
        table = conflictTable(tail, pattern);
        return table(length);
      }
      const host = tail[tail.length - length + i]!.host;
      if (host && host !== pattern[i]!.host) return false;
    }
    return true;
  };
}

function incomingKey(msg: KernelCompatibleMessage, hash: (s: string) => string, hostIds?: ReadonlySet<string>): Key {
  const id = msg.id ? hash(msg.id) : undefined;
  return {
    role: msg.role, content: hash(msg.content), id,
    host: msg.id && hostIds?.has(msg.id) ? id : undefined,
  };
}

function singleMatch(pattern: Key[], tail: Key[]) {
  const id = pattern[0]!.id;
  return id && id === tail[tail.length - 1]!.id ? 1 : 0;
}

export function manifestOverlap(
  turns: TurnEntry[], messages: KernelCompatibleMessage[],
  hash: (s: string) => string, hostIds?: ReadonlySet<string>,
) {
  const size = Math.min(turns.length, messages.length);
  if (!size) return 0;
  const pattern = messages.slice(0, size).map(msg => incomingKey(msg, hash, hostIds));
  const tail = turns.slice(-size).map(row => ({
    role: row.role, content: row.sourceContentHash ?? row.contentHash,
    id: row.idHash, host: row.idSource === "host" ? row.idHash : undefined,
  }));
  const strict = tail.every(row => row.host) && pattern.every(row => row.host);
  const links = failureLinks(pattern, strict);
  let length = longestSuffix(tail, pattern, strict, links);
  if (length > 1 && !strict && tail.some(row => row.host)) {
    const compatible = compatibleLengths(tail, pattern);
    while (length > 1 && !compatible(length)) length = links[length - 1]!;
  }
  if (length !== 1) return length;
  // A single repeated message needs positive identity even for generated IDs.
  return singleMatch(pattern, tail);
}
