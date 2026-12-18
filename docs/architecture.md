# System Architecture

This document describes the current implemented architecture at a public,
operational level. It intentionally avoids implementation anchors and detailed
internal sequencing.

## Overview

LibraVDB Memory is split into two cooperating pieces:

- a TypeScript OpenClaw plugin that owns the `memory` slot and registers
  context-engine capability at runtime
- a Go vector service that owns storage, retrieval, and compaction

The plugin keeps the host integration light and stable. The vector service keeps the
data path local-first and handles the expensive memory operations outside the
main chat process.

## Component Map

```mermaid
flowchart LR
  Host["OpenClaw host"]
  Plugin["TypeScript plugin\nregistration + context engine"]
  Runtime["Plugin runtime\nlazy vector service connect + RPC"]
  MPS["memoryPromptSection\ncapability header"]
  Sidecar["Go vector service"]
  Store["LibraVDB store"]
  Embed["Embedding engine"]
  Summarizer["Summarizer(s)"]

  Host --> Plugin
  Plugin --> MPS
  Plugin --> Runtime
  Runtime --> Sidecar
  Sidecar --> Embed
  Sidecar --> Summarizer
  Sidecar --> Store
```

## Runtime Flow

### `memoryPromptSection`

The memory prompt hook returns a small static capability header. It is not the
main retrieval path.

### Native memory search

The registered memory manager accepts OpenClaw's `search(query, options)` call
and returns an array of memory hits with snippets, citations, and paths for
follow-up reads. The plugin's object-form search uses the same result format.
Only paths returned by that manager can be read; raw vector-service records
are not exposed through this interface.

### Background service shutdown

Terminal runtime cleanup stops Markdown and dream watchers and waits for active
scans before flushing and closing the shared client. This also applies when a
Gateway stop or plugin deletion arrives before the host's service-stop callbacks.
Concurrent shutdown callers wait for the same drain, flush, and close operation.

### `ingest`

Session messages are written into the vector service-backed store. User turns may also
be promoted into durable user memory after gating.

Durable turn commits checkpoint only the message prefix acknowledged by the
daemon. Partial acknowledgements and explicit rejections leave the turn
retryable, including after engine replacement. Cursor-gap recovery keeps its
pending state until the full recovery batch is confirmed. Protobuf cursor
integers are checked before conversion to local indices; an invalid cursor
cannot fall back to optimistic success. Successful responses from older
daemons without cursors retain their compatibility behavior.

Messages without host IDs use stable advancement IDs and source positions in
both normal ingestion and recovery, so an exact commit replay after restart
still matches the persisted checkpoint.

Ingestion checkpoints remember whether message IDs came from the host. When
both sides of an overlap have host IDs, the IDs must agree: a new exchange with
the same wording is still stored, while an exact replay is skipped. Legacy
checkpoints and messages without host IDs retain the content-based overlap
fallback for compatibility with regenerated IDs.

After-turn ingestion caps large payloads to protect the embedding service. When
it truncates a single message, the local checkpoint also retains a hash of the
original normalized content so an exact replay with the same message identity
is recognized after restart. The daemon's hash chain still describes only the
bounded content actually sent. This does not restore content omitted by the cap
or change how whole messages are selected from an oversized batch.

### `assemble`

The context engine queries the relevant memory scopes, ranks the results, fits
them to the current token budget, and injects the selected items as synthetic
system messages.

Recall reuse is limited to the same user-turn boundary and daemon client.
Replacing a client does not reuse its cached recall or inherit its retrieval
failure state. Predictions produced after ingestion are also discarded if a
different client handles the next assembly.

For conversation continuity, the plugin also keeps a best-effort local copy of
the last user and assistant messages per session key. Each entry is replaced
atomically and read when needed, so separate engine instances preserve one
another's entries and observe current saved context. The vector service remains
the source of truth; failure to update this cache does not reject an acknowledged
turn.

Continuity, the user card, and the bot persona are fetched for the bootstrap
turn where they are injected. Established conversations do not wait for these
bootstrap-only reads when assembling later turns.

After waiting for pending session ingestion, the engine starts prediction and
assembly together. Bootstrap reads run concurrently and the prompt keeps the
persona, user card, continuity and rules in that order. The RPCs share the
`assembleTimeoutMs` deadline (30 seconds by default). Prediction also has
its shorter `beforeTurnTimeoutMs` limit. Optional reads can expire without
discarding the assembled conversation. Client startup, compaction and the
five-second ingestion drain have separate timing.

The engine validates the supplied transcript through the last user message
before extending a cached SHA-256 digest. The host can mutate old messages,
so validation still visits the prefix and renders structured content. An edit,
rewind or cache eviction causes a rebuild. Cached strings stay in memory only.

### Prompt budgets and tenant reads

Predictive and exact-recall sections charge every wrapper and separator against
the same character budget. The estimator uses four UTF-16 code units per token.
Truncation stops at a complete Unicode code point, reserves the marker, and
never splits an escape sequence. A section is omitted if no item fits.

Multi-tenant collection searches share four concurrent reads per client.
Each search snapshots its tenant list, keeps the first hit per tenant,
collection and record, and breaks score ties by tenant order then response
position. A bounded heap retains the global top K. An unlimited request sorts
all hits. An empty successful read counts as a success. If all reads fail, the
first configured failure wins. Single-tenant calls bypass this scheduler.

Compacted context always keeps the live turn. A backward scan counts message
costs and records a suffix boundary only when a complete turn fits. The scan
stops when the next message exceeds the remaining budget.

Exact recall checks the system prompt first, then messages from newest to
oldest, stopping once all requested definitions are present. The same matcher
checks stored hits and prompt text. The case-sensitive token must appear
immediately before `means`, optionally in quotes. Questions do not qualify.
For example, “BETA means blue. ALPHA is pending review.” leaves ALPHA
unresolved. Up to four missing definitions are fetched concurrently and
inserted in query order. Each lookup selects its best match in one pass.

### Multi-speaker prompts

For supported chat providers the prompt hook discovers participants in user
messages, skips the main user and bots, and keeps the first display spelling
and encounter order. It checks cached user text before parsing appended lines.
Edits and rewinds rebuild the index. Without a session ID it scans the supplied
messages directly. Session end and reset discard the corresponding index.

Each daemon client runs up to eight speaker-card reads concurrently across
overlapping prompts. All eligible speakers are considered. Only in-flight
lookups for the same client and normalized name are shared. A later prompt
fetches fresh cards. An unavailable card does not block inclusion of the
others. Display names and card text are escaped when constructing the prompt,
and the hook labels the content as untrusted background data.

### Turn checkpoints and recovery

Overlap matching examines at most the shorter of the incoming batch and
acknowledged history. KMP failure links enumerate matching suffixes using
role and source-content hashes. Fully authoritative host IDs can participate
directly in this comparison. For mixed histories the matcher checks only
positions where both IDs are authoritative. After four comparisons per
message on average it switches to exact integer convolution to evaluate
remaining alignments together. A single-message overlap always requires
matching nonempty IDs.

One queue serializes writes for a session in the gateway process. Independent
sessions can make progress concurrently. Each destination and session has a
JSON checkpoint and a generation-specific JSONL journal in the same directory.
The checkpoint selects the journal by UUID. Acknowledged batches append to
the journal. At 64 entries or twice the prior checkpoint size, whichever is
larger, the writer atomically replaces the checkpoint and rotates the journal.

On a cold read or file change the engine replays complete batches, verifies the
hash chain and removes an incomplete final line before appending. Verification
failures on active checkpoints stop ingestion so the caller can retry. Existing
standalone checkpoints remain readable and migrate on the next acknowledged
write. Keep the checkpoint and journal together when backing up a stopped
gateway. Older plugin versions only see the checkpoint and can miss later
acknowledgements. Avoid simultaneous writers from multiple processes.

### `compact`

Compaction is explicit rather than background-only. The host can request a
compaction pass, and the system then decides whether the current session is
eligible. When it does compact, it preserves the newest working context, turns
older content into smaller summaries, and keeps the raw recent tail intact.

If the input is too small or the compactable portion does not clear local
thresholds, compaction declines instead of forcing a rewrite.

The daemon hashes every wire message into the manifest chain before selecting
messages for semantic storage. Tool results advance the cursor without putting
tool payloads in semantic memory. A batch ending in a filtered message saves
its final index and hash separately for restart recovery.

When the assembled response carries `covered_source_keys`, the plugin checks
the original user turns against those keys. Each key binds a message ID or
wire index to its role and content. A historical turn drops out only when
every message matches. Partial turns and the newest user/tool exchange stay
together. The cached projection uses the same keys. Responses without keys
use the legacy turn-aligned suffix. The daemon's savings estimate covers
compaction work only. The plugin recomputes the prompt estimate after
selecting source messages and assembling the system context.

## Current Boundaries

- `memoryPromptSection` stays lightweight
- retrieval happens in `assemble`
- compaction is separate from prompt construction
- lifecycle hints such as `before_reset` and `session_end` are advisory
- the vector service is the source of truth for stored memory state
- engine disposal drains only ingestion submitted by that engine, with a bounded
  deadline; other engines retain their queues and shared session caches

## Failure Handling

The plugin is designed to degrade gracefully:

- if the vector service is unavailable, prompt assembly continues without recall
- consecutive recall failures accumulate across turns until their failure-class
  threshold opens a cooldown; successful recall resets the count
- if compaction fails, the active session is not blocked
- if summarization is unavailable, the system falls back to the safer path

That keeps the chat usable even when the memory backend is temporarily down.

## Why This Shape

This architecture keeps the host integration simple while still supporting:

- separate session, durable-user, and global scopes
- bounded prompt assembly
- explicit compaction
- local-first storage and retrieval

In short, the plugin owns the lifecycle contract, and the vector service owns the
heavy lifting.
