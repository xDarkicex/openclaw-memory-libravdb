import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { getHashBackendName, hashBytes } from "./markdown-hash.js";
import { isDreamPrompt } from "./dream-routing.js";
import { formatError } from "./format-error.js";
import { createMarkdownFenceTracker } from "./markdown-fence.js";
import type { LoggerLike, PluginConfig } from "./types.js";

const DEFAULT_DEBOUNCE_MS = 150;
const DEFAULT_MIN_SCORE = 0.6;
const DEFAULT_MIN_RECALL_COUNT = 2;
const DEFAULT_MIN_UNIQUE_QUERIES = 2;
const DREAM_PROMOTION_VERSION = 1;
const DREAM_SOURCE_KIND = "dream";

import type { PartialMessage } from "@bufbuild/protobuf";
import type { DreamPromotionEntry as ProtoEntry, DreamPromotionResponse } from "@xdarkicex/libravdb-contracts";
import type { LibravDBClient } from "./libravdb-client.js";

type Disposable = { close(): void };

type ClientGetterLike = () => Promise<LibravDBClient>;

interface FsWatcherLike extends Disposable {
  on(event: "error", handler: (error: Error) => void): void;
}

interface FsApi {
  readFile(file: string): Promise<Uint8Array>;
  stat(file: string): Promise<{ size: number; mtimeMs: number; ctimeMs?: number }>;
  watch(dir: string, onChange: (event: string, filename: string | Buffer | null) => void): FsWatcherLike;
}

export interface DreamPromotionHandle {
  start(): Promise<void>;
  refresh(): Promise<void>;
  stop(): Promise<void>;
}

export interface DreamPromotionCandidate {
  text: string;
  score: number;
  recallCount: number;
  uniqueQueries: number;
  section: string;
  line: number;
}

interface DreamPromotionEntry extends DreamPromotionCandidate {
  sourceLine: number;
}

interface DreamPromotionParams {
  userId: string;
  sourceDoc: string;
  sourceRoot: string;
  sourcePath: string;
  sourceKind: string;
  fileHash: string;
  sourceSize: number;
  sourceMtimeMs: number;
  ingestVersion: number;
  hashBackend: string;
  entries: DreamPromotionEntry[];
}

interface DreamPromotionResult {
  promoted?: number;
  rejected?: number;
}

function assertDreamPromotionAccepted(result: DreamPromotionResponse): void {
  // Eligibility rejection is reported separately by result.rejected. Queue
  // admission can legitimately return 0 accepted / 0 rejected asynchronously;
  // only an explicit node rejection means this response was not fully accepted.
  const feedback = result.feedback;
  if (feedback && feedback.nodesRejected > 0) {
    throw new Error(
      `Dream promotion rejected by daemon: nodesRejected=${feedback.nodesRejected}, ` +
      `nodesAccepted=${feedback.nodesAccepted}`,
    );
  }
}

interface DreamFileState {
  size: number;
  mtimeMs: number;
  ctimeMs?: number;
  fileHash: string;
}

interface DreamPromotionState {
  watching: boolean;
  dirty: boolean;
  scanning: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  watcher: FsWatcherLike | null;
  parentWatcher: FsWatcherLike | null;
}

export function createDreamPromotionHandle(
  cfg: PluginConfig,
  getClient: ClientGetterLike,
  logger: LoggerLike = console,
  fsApi: FsApi = createRealFsApi(),
): DreamPromotionHandle {
  const userId = cfg.dreamPromotionUserId?.trim() ?? "";
  if (cfg.dreamPromotionEnabled !== true || !userId) {
    return {
      async start() {},
      async refresh() {},
      async stop() {},
    };
  }

  const diaryPath = normalizeDiaryPath(cfg.dreamPromotionDiaryPath);
  if (!diaryPath) {
    return {
      async start() {},
      async refresh() {},
      async stop() {},
    };
  }

  const state: DreamPromotionState = {
    watching: false,
    dirty: false,
    scanning: false,
    timer: null,
    watcher: null,
    parentWatcher: null,
  };
  let lastFileState: DreamFileState | null = null;
  let activeScan: Promise<void> | null = null;
  let missingSourceReconciled = false;
  const debounceMs = cfg.dreamPromotionDebounceMs ?? DEFAULT_DEBOUNCE_MS;

  return {
    async start(): Promise<void> {
      if (state.watching) {
        return;
      }
      state.watching = true;
      await refreshDiary();
    },

    async refresh(): Promise<void> {
      await refreshDiary();
    },

    async stop(): Promise<void> {
      state.watching = false;
      state.dirty = false;
      if (state.timer) {
        clearTimeout(state.timer);
        state.timer = null;
      }
      closeDiaryWatcher();
      state.parentWatcher?.close();
      state.parentWatcher = null;
      await activeScan;
    },
  };

  async function refreshDiary(): Promise<void> {
    if (!state.watching) {
      return;
    }
    if (state.scanning) {
      state.dirty = true;
      return;
    }
    if (state.timer) {
      state.dirty = true;
      return;
    }
    state.timer = setTimeout(() => {
      state.timer = null;
      const scan = scanDiary().catch((error) => {
        logger.warn?.(`[dream-promotion] refresh failed for ${diaryPath}: ${formatError(error)}`);
      });
      activeScan = scan;
      void scan.then(() => {
        if (activeScan === scan) activeScan = null;
      });
    }, debounceMs);
  }

  async function scanDiary(): Promise<void> {
    if (!state.watching) {
      return;
    }
    state.scanning = true;
    try {
      await performScan();
    } finally {
      state.scanning = false;
      // An edit received while promotion was in flight still needs a scan if
      // that RPC fails. Scheduling outside finally strands the dirty marker.
      if (state.dirty) {
        state.dirty = false;
        await refreshDiary();
      }
    }
  }

  async function performScan(): Promise<void> {
    await ensureWatcher();

    const stat = await safeStat(diaryPath);
    if (!stat) {
      await reconcileMissingSource();
      return;
    }

    if (lastFileState && lastFileState.size === stat.size && lastFileState.mtimeMs === stat.mtimeMs
      && stat.ctimeMs !== undefined && lastFileState.ctimeMs === stat.ctimeMs) {
      return;
    }

    const bytes = await safeReadFile(diaryPath);
    if (!bytes) {
      await reconcileMissingSource();
      return;
    }
    missingSourceReconciled = false;

    const fileHash = hashBytes(bytes);
    if (lastFileState && lastFileState.fileHash === fileHash) {
      lastFileState = {
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        ctimeMs: stat.ctimeMs,
        fileHash,
      };
      return;
    }

    const text = textDecoder.decode(bytes);
    const candidates = parseDreamPromotionCandidates(text);

    const client = await getClient();
    const result = await client.promoteDreamEntries({
      userId,
      sourceDoc: diaryPath,
      sourceRoot: path.dirname(diaryPath),
      sourcePath: path.basename(diaryPath),
      sourceKind: DREAM_SOURCE_KIND,
      fileHash,
      sourceSize: BigInt(stat.size),
      sourceMtimeMs: BigInt(Math.trunc(stat.mtimeMs)),
      ingestVersion: DREAM_PROMOTION_VERSION,
      hashBackend: getHashBackendName(),
      entries: candidates.map((candidate) => ({
        text: candidate.text,
        score: candidate.score,
        recallCount: candidate.recallCount,
        uniqueQueries: candidate.uniqueQueries,
        section: candidate.section,
        line: candidate.line,
        sourceLine: candidate.line,
      })) as unknown as ProtoEntry[],
    });

    assertDreamPromotionAccepted(result);
    lastFileState = {
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      ctimeMs: stat.ctimeMs,
      fileHash,
    };
  }

  async function reconcileMissingSource(): Promise<void> {
    if (missingSourceReconciled) return;
    const client = await getClient();
    // Empty entries use the same source reconciliation as an emptied diary,
    // including when the file disappeared while the plugin was offline.
    await promoteDreamDiaryFile(client, {
      userId, diaryPath, text: "", fileHash: hashBytes(new Uint8Array()),
      sourceSize: 0, sourceMtimeMs: 0,
    });
    missingSourceReconciled = true;
    lastFileState = null;
  }

  async function safeStat(filePath: string): Promise<{ size: number; mtimeMs: number; ctimeMs?: number } | null> {
    try {
      return await fsApi.stat(filePath);
    } catch (error) {
      if (isMissingFile(error)) return null;
      throw error;
    }
  }

  async function safeReadFile(filePath: string): Promise<Uint8Array | null> {
    try {
      return await fsApi.readFile(filePath);
    } catch (error) {
      if (isMissingFile(error)) return null;
      throw error;
    }
  }

  function closeDiaryWatcher(): void {
    state.watcher?.close();
    state.watcher = null;
  }

  function ensureParentWatcher(parentDir: string): void {
    let candidate = path.dirname(parentDir);
    if (state.parentWatcher || candidate === parentDir) return;
    while (true) {
      const watchedDir = candidate;
      const childName = path.relative(watchedDir, parentDir).split(path.sep)[0];
      try {
        const watcher = fsApi.watch(watchedDir, (event, filename) => {
          if (!state.watching || state.parentWatcher !== watcher) return;
          const name = filename?.toString();
          const selfRename = event === "rename" && name === path.basename(watchedDir);
          if (name && name !== childName && !selfRename) return;
          if (event === "rename") {
            state.parentWatcher = null;
            watcher.close();
            closeDiaryWatcher();
          }
          state.dirty = true;
          void refreshDiary();
        });
        state.parentWatcher = watcher;
        watcher.on("error", (error) => {
          if (state.parentWatcher !== watcher) return;
          state.parentWatcher = null;
          watcher.close();
          logger.warn?.(`[dream-promotion] parent watch error for ${watchedDir}: ${formatError(error)}`);
          void refreshDiary();
        });
        return;
      } catch (error) {
        const parent = path.dirname(watchedDir);
        const code = (error as NodeJS.ErrnoException).code;
        if ((code === "ENOENT" || code === "ENOTDIR") && parent !== watchedDir) {
          candidate = parent;
          continue;
        }
        logger.warn?.(`[dream-promotion] parent watch unavailable for ${watchedDir}: ${formatError(error)}`);
        return;
      }
    }
  }

  async function ensureWatcher(): Promise<void> {
    if (!state.watching) return;
    const parentDir = path.dirname(diaryPath);
    // Keep observing the containing directory while the diary directory is
    // missing. A watch on the old inode cannot see its later replacement.
    ensureParentWatcher(parentDir);
    if (state.watcher) return;
    try {
      const watcher = fsApi.watch(parentDir, (event, filename) => {
        if (!state.watching || state.watcher !== watcher) return;
        const name = filename?.toString();
        if (event === "rename" && (!name || name === path.basename(parentDir))) {
          closeDiaryWatcher();
        } else if (name && path.basename(name) !== path.basename(diaryPath)) {
          return;
        }
        state.dirty = true;
        void refreshDiary();
      });
      state.watcher = watcher;
      watcher.on("error", (error) => {
        if (state.watcher !== watcher) return;
        closeDiaryWatcher();
        logger.warn?.(`[dream-promotion] watch error for ${parentDir}: ${formatError(error)}`);
        void refreshDiary();
      });
    } catch (error) {
      logger.warn?.(`[dream-promotion] watch unavailable for ${parentDir}: ${formatError(error)}`);
    }
  }

}

function isMissingFile(error: unknown): boolean {
  return error !== null && typeof error === "object" && "code" in error && error.code === "ENOENT";
}

export async function promoteDreamDiaryFile(
  client: LibravDBClient,
  opts: {
    userId: string;
    diaryPath: string;
    text?: string;
    fileHash?: string;
    sourceSize?: number;
    sourceMtimeMs?: number;
  },
): Promise<DreamPromotionResult> {
  const diaryPath = normalizeDiaryPath(opts.diaryPath);
  if (!diaryPath) {
    throw new Error("dream diary path is required");
  }
  const userId = opts.userId.trim();
  if (!userId) {
    throw new Error("user id is required");
  }

  let text = opts.text;
  let fileHash = opts.fileHash;
  let sourceSize = opts.sourceSize;
  let sourceMtimeMs = opts.sourceMtimeMs;
  if (text == null) {
    const bytes = await fsp.readFile(diaryPath);
    text = textDecoder.decode(bytes);
    fileHash = fileHash ?? hashBytes(bytes);
    const stat = await fsp.stat(diaryPath);
    sourceSize = sourceSize ?? stat.size;
    sourceMtimeMs = sourceMtimeMs ?? stat.mtimeMs;
  }

  const candidates = parseDreamPromotionCandidates(text);
  const result = await client.promoteDreamEntries({
    userId,
    sourceDoc: diaryPath,
    sourceRoot: path.dirname(diaryPath),
    sourcePath: path.basename(diaryPath),
    sourceKind: DREAM_SOURCE_KIND,
    fileHash: fileHash ?? "",
    sourceSize: BigInt(sourceSize ?? 0),
    sourceMtimeMs: BigInt(Math.trunc(sourceMtimeMs ?? 0)),
    ingestVersion: DREAM_PROMOTION_VERSION,
    hashBackend: getHashBackendName(),
    entries: candidates.map((candidate) => ({
      text: candidate.text,
      score: candidate.score,
      recallCount: candidate.recallCount,
      uniqueQueries: candidate.uniqueQueries,
      section: candidate.section,
      line: candidate.line,
      sourceLine: candidate.line,
    })) as unknown as ProtoEntry[],
  });
  assertDreamPromotionAccepted(result);
  return result;
}

export function parseDreamPromotionCandidates(text: string): DreamPromotionCandidate[] {
  const candidates: DreamPromotionCandidate[] = [];
  const lines = text.split("\n");
  const isFencedLine = createMarkdownFenceTracker();
  let activeSection = "";
  let diaryStart = -1;
  const seen = new Set<string>();
  function finishEntry(end: number) {
    const block = lines.slice(diaryStart, end).join("\n")
      .replace(/<!--[^]*?-->/g, "").trim();
    const match = /^\*([^*\n]+)\*\s*\n([^]*)$/.exec(block);
    if (!match) return;
    const body = match[2]!.trim();
    if (!body || isDreamPrompt(body) || seen.has(body) ||
        body === "A memory trace surfaced, but details were unavailable in this run.") return;
    seen.add(body);
    candidates.push({
      text: `*${match[1]}*\n${body}`, section: "openclaw:diary",
      line: diaryStart + 1, score: 0, recallCount: 0, uniqueQueries: 0,
    });
  }

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index] ?? "";
    const trimmed = line.trimStart();
    if (isFencedLine(line)) {
      continue;
    }

    const marker = trimmed.trimEnd();
    if (marker === "<!-- openclaw:dreaming:diary:start -->") {
      diaryStart = index + 1;
      activeSection = "";
      continue;
    }
    if (diaryStart >= 0) {
      if (marker === "---" || marker === "<!-- openclaw:dreaming:diary:end -->") {
        finishEntry(index);
        diaryStart = marker === "---" ? index + 1 : -1;
      }
      continue;
    }
    const heading = parseHeading(trimmed);
    if (heading !== null) {
      activeSection = heading;
      continue;
    }

    if (!isPromotionSection(activeSection)) {
      continue;
    }

    const bullet = parseBulletCandidate(line);
    if (!bullet) {
      continue;
    }
    const metadata = parseTrailingMetadata(bullet.body);
    if (!metadata) {
      continue;
    }

    const textValue = bullet.body.slice(0, metadata.bodyStart).trim();
    if (!textValue) {
      continue;
    }

    candidates.push({
      text: textValue,
      score: metadata.score,
      recallCount: metadata.recallCount,
      uniqueQueries: metadata.uniqueQueries,
      section: activeSection,
      line: index + 1,
    });
  }

  return candidates;
}

function parseHeading(value: string): string | null {
  const match = /^(#{1,6})(?:[ \t]+(.*)|[ \t]*)$/.exec(value.trimEnd());
  if (!match) {
    return null;
  }
  return normalizeSectionName((match[2] ?? "").replace(/[ \t]+#+[ \t]*$/, ""));
}

function isPromotionSection(section: string): boolean {
  return /^(?:deep sleep|dream promotion(?: candidates?)?|promotion candidates?|promote candidates?)$/.test(section);
}

function parseBulletCandidate(line: string): { body: string } | null {
  const match = /^\s*[-*+]\s+(.+)$/.exec(line);
  if (!match) {
    return null;
  }
  return { body: match[1] ?? "" };
}

function parseTrailingMetadata(body: string): { bodyStart: number; score: number; recallCount: number; uniqueQueries: number } | null {
  const trimmed = body.trimEnd();
  if (!trimmed.endsWith("}")) {
    return null;
  }

  const open = trimmed.lastIndexOf("{");
  if (open < 0) {
    return null;
  }

  const metadataText = trimmed.slice(open + 1, -1).trim();
  const text = trimmed.slice(0, open).trimEnd();
  if (!metadataText || !text) {
    return null;
  }

  const fields = new Map<string, string>();
  for (const token of metadataText.split(/[,\s]+/)) {
    if (!token) {
      continue;
    }
    const equals = token.indexOf("=");
    if (equals <= 0) {
      continue;
    }
    const key = token.slice(0, equals).trim().toLowerCase();
    const value = token.slice(equals + 1).trim();
    if (key && value) {
      fields.set(key, value);
    }
  }

  const score = parseNumber(fields.get("score"));
  const recallCount = parseInt32(fields.get("recall") ?? fields.get("recallcount"));
  const uniqueQueries = parseInt32(fields.get("unique") ?? fields.get("uniquequeries"));
  if (score == null || recallCount == null || uniqueQueries == null) {
    return null;
  }

  return {
    bodyStart: text.length,
    score,
    recallCount,
    uniqueQueries,
  };
}

const DECIMAL_NUMBER_PATTERN = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;
const INTEGER_PATTERN = /^[+-]?\d+$/;

function parseNumber(value: string | undefined): number | null {
  const trimmed = value?.trim();
  if (!trimmed || !DECIMAL_NUMBER_PATTERN.test(trimmed)) {
    return null;
  }
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) {
    return null;
  }
  return parsed;
}

function parseInt32(value: string | undefined): number | null {
  const trimmed = value?.trim();
  if (!trimmed || !INTEGER_PATTERN.test(trimmed)) {
    return null;
  }
  const parsed = Number(trimmed);
  // Both counts are int32 in DreamPromotionEntry. A larger JS-safe integer
  // makes protobuf encoding reject the entire diary, including valid entries.
  if (!Number.isInteger(parsed) || parsed < -2147483648 || parsed > 2147483647) {
    return null;
  }
  return parsed;
}

function normalizeSectionName(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, " ");
}

export function normalizeDiaryPath(value?: string): string {
  const trimmed = value?.trim();
  if (!trimmed) {
    return "";
  }

  // Expand ~ to home directory before resolving. path.resolve does not
  // expand tilde, so "~/dreams.md" would resolve to "<cwd>/~/dreams.md".
  const expanded = trimmed.startsWith("~")
    ? path.join(os.homedir(), trimmed.slice(1))
    : trimmed;

  // Reject traversal components — even though path.resolve collapses them,
  // their presence signals an attempt to escape intended boundaries.
  const segments = expanded.split(/[/\\]+/);
  if (segments.some((s) => s === "..")) {
    throw new Error(
      `dream diary path must not contain ".." traversal: ${trimmed}`,
    );
  }

  const resolved = path.resolve(expanded);

  // Restrict to known-safe locations to prevent arbitrary file reads.
  // Allowed roots: home directory and the configured OpenClaw state dir.
  const allowedRoots = [
    os.homedir(),
    process.env.OPENCLAW_STATE_DIR,
  ]
    .filter((r): r is string => typeof r === "string" && r.trim().length > 0)
    .map((root) => path.resolve(root));

  const isAllowed = allowedRoots.some(
    (root) => resolved.startsWith(root + path.sep) || resolved === root,
  );
  if (!isAllowed) {
    throw new Error(
      `dream diary path must be within an allowed root: ${allowedRoots.join(", ")}. Got: ${resolved}`,
    );
  }

  return resolved;
}

function createRealFsApi(): FsApi {
  return {
    readFile: async (file: string) => fsp.readFile(file),
    stat: async (file: string) => {
      const stat = await fsp.stat(file);
      return { size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs };
    },
    watch: (dir: string, onChange: (event: string, filename: string | Buffer | null) => void) => fs.watch(dir, onChange),
  };
}

const textDecoder = new TextDecoder();
