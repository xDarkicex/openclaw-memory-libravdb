import type { SearchTextResponse } from "@xdarkicex/libravdb-contracts";
import { searchResultKey } from "./record-reference.js";

type Hit = SearchTextResponse["results"][number];
type Ranked = { hit: Hit; tenant: number; index: number };
type Read = (tenant: string) => Promise<SearchTextResponse>;
const concurrency = 4;

// Tie breaks follow the configured tenant order even when RPCs finish in reverse.
function compare(a: Ranked, b: Ranked) {
  return b.hit.score - a.hit.score || a.tenant - b.tenant || a.index - b.index;
}

// Worst hit at the root. Build the heap once, only when an eviction is needed.
class BestHits {
  private readonly items: Ranked[] = [];
  private heap = false;

  constructor(private readonly limit: number) {}

  private sink(i: number) {
    const rows = this.items;
    while (2 * i + 1 < rows.length) {
      let child = 2 * i + 1;
      if (child + 1 < rows.length && compare(rows[child]!, rows[child + 1]!) < 0) child++;
      if (compare(rows[i]!, rows[child]!) >= 0) break;
      [rows[i], rows[child]] = [rows[child]!, rows[i]!];
      i = child;
    }
  }

  private offer(row: Ranked) {
    if (this.items.length < this.limit) {
      this.items.push(row);
      return;
    }
    if (!this.heap) {
      for (let i = Math.floor(this.limit / 2) - 1; i >= 0; i--) this.sink(i);
      this.heap = true;
    }
    if (compare(row, this.items[0]!) >= 0) return;
    this.items[0] = row;
    this.sink(0);
  }

  add(tenant: number, key: string, hits: Hit[]) {
    const seen = new Set<string>();
    for (const [index, hit] of hits.entries()) {
      const id = searchResultKey(hit, key);
      if (seen.has(id)) continue;
      seen.add(id);
      this.offer({hit, tenant, index});
    }
  }

  result() {
    return this.items.sort(compare).map(row => row.hit);
  }
}

// Share a FIFO bound across simultaneous searches on this client, including
// the independent probes issued by exact recall. Never change the write tenant.
export class TenantSearch {
  private active = 0;
  private readonly waiters = new Set<() => void>();

  private acquire(signal?: AbortSignal) {
    if (this.active < concurrency) {
      this.active++;
      return;
    }
    return new Promise<void>((resolve, reject) => {
      const ready = () => {
        signal?.removeEventListener("abort", cancel);
        resolve();
      };
      const cancel = () => {
        this.waiters.delete(ready);
        reject(signal?.reason);
      };
      this.waiters.add(ready);
      signal?.addEventListener("abort", cancel, {once: true});
    });
  }

  private release() {
    const next = this.waiters.values().next().value;
    if (!next) {
      this.active--;
      return;
    }
    this.waiters.delete(next);
    next();
  }

  private async request(tenant: string, read: Read, signal?: AbortSignal) {
    signal?.throwIfAborted();
    await this.acquire(signal);
    try {
      signal?.throwIfAborted();
      return await read(tenant);
    } finally {
      this.release();
    }
  }

  async search(keys: string[], k: number | undefined, read: Read, signal?: AbortSignal) {
    const tenants = [...new Set(keys)];
    const best = new BestHits(k && k > 0 ? k : Infinity);
    let cursor = 0;
    let succeeded = false;
    const errors: unknown[] = [];
    const worker = async () => {
      while (cursor < tenants.length && !signal?.aborted) {
        const index = cursor++;
        const tenant = tenants[index]!;
        try {
          const response = await this.request(tenant, read, signal);
          best.add(index, tenant, response.results ?? []);
          succeeded = true;
        } catch (error) {
          errors[index] = error;
        }
      }
    };
    await Promise.all(Array.from({length: Math.min(concurrency, tenants.length)}, worker));
    if (!succeeded) throw errors.find(error => error != null) ?? signal?.reason;
    return {results: best.result()} as SearchTextResponse;
  }
}
