import { createHash } from "node:crypto";

type Message = {role: string; id?: unknown; content: unknown};
type Snapshot = {role: string; id?: string; text: string};

function emptyPrefix() {
  return {hash: createHash("sha256"), rows: [] as Snapshot[], size: 0};
}
type Prefix = ReturnType<typeof emptyPrefix>;

function messageId(message: Message) {
  return typeof message.id === "string" ? message.id : undefined;
}

// Hosts may edit, rewind or replace messages without changing a revision.
// Keep immutable strings rather than trusting object identity or message IDs.
export class TurnSignatures {
  private readonly prefixes = new Map<string, Prefix>();
  private size = 0;

  constructor(
    private readonly render: (value: unknown) => string,
    private readonly normalize: (text: string) => string,
    private readonly limit = 16 * 1024 * 1024,
  ) {}

  delete(session: string) {
    const old = this.prefixes.get(session);
    if (old) this.size -= old.size;
    this.prefixes.delete(session);
  }

  private matches(prefix: Prefix, messages: Message[], end: number) {
    if (prefix.rows.length > end) return false;
    for (let i = 0; i < prefix.rows.length; i++) {
      const row = prefix.rows[i]!;
      const msg = messages[i]!;
      if (msg.role !== row.role || messageId(msg) !== row.id) return false;
      if (this.render(msg.content) !== row.text) return false;
    }
    return true;
  }

  private remember(session: string, prefix: Prefix) {
    if (prefix.size > this.limit) return;
    while (this.size + prefix.size > this.limit || this.prefixes.size >= 64) {
      this.delete(this.prefixes.keys().next().value!);
    }
    this.prefixes.set(session, prefix);
    this.size += prefix.size;
  }

  signature(session: string, messages: Message[]): string | null {
    let end = messages.length;
    while (end && messages[end - 1]!.role !== "user") end--;
    const old = this.prefixes.get(session);
    this.delete(session);
    if (!end) return null;
    const prefix = old && this.matches(old, messages, end) ? old : emptyPrefix();
    this.extend(prefix, messages, end);
    this.remember(session, prefix);
    return prefix.hash.copy().digest("hex");
  }

  private extend(prefix: Prefix, messages: Message[], end: number) {
    for (let i = prefix.rows.length; i < end; i++) {
      const msg = messages[i]!;
      const text = this.render(msg.content);
      const id = messageId(msg);
      prefix.size += text.length + msg.role.length + (id?.length ?? 0) + 64;
      if (prefix.size <= this.limit) prefix.rows.push({role: msg.role, id, text});
      const content = this.normalize(text);
      if (msg.role === "user" || content.trim()) {
        // A JSON array per record preserves boundaries across incremental writes.
        prefix.hash.update(JSON.stringify([msg.role, content, id]));
      }
    }
  }
}
