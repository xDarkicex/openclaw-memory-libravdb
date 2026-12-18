import { userInfo, hostname, homedir } from "node:os";
import { createHash } from "node:crypto";
import {
  existsSync,
  readFileSync,
  writeFileSync,
  renameSync,
  mkdirSync,
} from "node:fs";
import { join, dirname, isAbsolute } from "node:path";
import { execSync } from "node:child_process";
import type { LoggerLike, PluginConfig } from "./types.js";

/**
 * Resolves the identity file path, respecting OpenClaw's state directory conventions.
 *
 * Resolution order:
 *   1. Plugin config `identityPath` override
 *   2. `OPENCLAW_STATE_DIR` env var + `/libravdb-identity.json`
 *   3. `~/.openclaw/libravdb-identity.json` (default)
 */
function resolveIdentityPath(configuredPath?: string): string | undefined {
  if (configuredPath) return configuredPath;

  const stateDir = process.env.OPENCLAW_STATE_DIR?.trim();
  if (stateDir) return join(stateDir, "libravdb-identity.json");

  let home: string;
  try {
    // Keep the existing account-derived location when it is available.
    home = userInfo().homedir;
  } catch {
    try {
      // homedir() can still resolve the environment-provided home when the
      // current UID has no account entry. Persistence remains best-effort.
      home = homedir();
    } catch {
      return undefined;
    }
  }
  return home && isAbsolute(home) ? join(home, ".openclaw", "libravdb-identity.json") : undefined;
}

export type IdentitySource = "config" | "file" | "auto" | "session-key" | "default";

export type ResolvedIdentity = {
  userId: string;
  source: IdentitySource;
};

type IdentityFile = {
  userId: string;
  derivedFrom?: {
    username: string;
    hostname: string;
    homeHash: string;
    platform: string;
  };
  createdAt: string;
};

type DerivedParts = {
  username: string;
  host: string;
  home: string;
  homeHash: string;
};

function deriveIdentityParts(): DerivedParts {
  let username: string;
  let home: string;

  try {
    const info = userInfo();
    username = info.username;
    home = info.homedir;
  } catch {
    username =
      process.env.USER || process.env.USERNAME || process.env.LOGNAME || "anon";
    home = process.env.HOME || process.env.USERPROFILE || "unknown";
  }

  const host = hostname();
  const homeHash = createHash("sha256")
    .update(home.replace(/\\/g, "/").toLowerCase())
    .digest("hex")
    .slice(0, 8);

  return { username, host, home, homeHash };
}

function deriveAutoId(parts: DerivedParts): string {
  return `${parts.username}@${parts.host}#${parts.homeHash}`;
}

function writeIdentityFile(path: string, userId: string, parts: DerivedParts): void {
  const identity: IdentityFile = {
    userId,
    derivedFrom: {
      username: parts.username,
      hostname: parts.host,
      homeHash: parts.homeHash,
      platform: process.platform,
    },
    createdAt: new Date().toISOString(),
  };

  const dir = dirname(path);
  mkdirSync(dir, { recursive: true });

  const tmp = `${path}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  writeFileSync(tmp, JSON.stringify(identity, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, path);

  // POSIX mode bits are advisory on Windows — enforce owner-only access via ACLs.
  if (process.platform === "win32") {
    try {
      execSync(
        `icacls "${path}" /inheritance:r /grant:r "%USERNAME%:(R,W)"`,
        { stdio: "ignore", timeout: 5000 },
      );
    } catch {
      // best-effort; the file is already written with 0o600
    }
  }
}

export function resolveIdentity(params: {
  configUserId?: string;
  identityPath?: string;
  sessionKey?: string;
  logger?: LoggerLike;
  /** When true, skip writing the auto-derived identity file. Useful for
   *  read-only commands (e.g. status --deep) that should not mutate disk. */
  noAutoPersist?: boolean;
}): ResolvedIdentity {
  // 1. Plugin config override (highest priority)
  const configUserId = params.configUserId?.trim();
  if (configUserId) {
    return { userId: configUserId, source: "config" };
  }

  const filePath = resolveIdentityPath(params.identityPath);

  // 2. Identity JSON file (portable, user-editable)
  if (filePath && existsSync(filePath)) {
    try {
      const raw = readFileSync(filePath, "utf8");
      const parsed = JSON.parse(raw) as IdentityFile;
      if (parsed.userId && typeof parsed.userId === "string") {
        const trimmed = parsed.userId.trim();
        if (trimmed.length > 0) {
          return { userId: trimmed, source: "file" };
        }
      }
    } catch (error) {
      params.logger?.warn?.(
        `LibraVDB: failed to read identity file at ${filePath}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  // 3. Auto-derive; persist is best-effort — do not discard a valid derivation
  //    just because the identity file can't be written.
  let parts: DerivedParts;
  try {
    parts = deriveIdentityParts();
  } catch {
    const fallback = params.sessionKey?.trim();
    if (fallback) {
      return { userId: `session-key:${fallback}`, source: "session-key" };
    }
    return { userId: "default", source: "default" };
  }

  const autoId = deriveAutoId(parts);
  if (params.noAutoPersist || !filePath) {
    return { userId: autoId, source: "auto" };
  }
  try {
    writeIdentityFile(filePath, autoId, parts);
    params.logger?.info?.(
      `LibraVDB: auto-derived identity "${autoId}" written to ${filePath}`,
    );
  } catch (error) {
    params.logger?.warn?.(
      `LibraVDB: failed to persist identity file at ${filePath}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  return { userId: autoId, source: "auto" };
}

/**
 * Resolves a stable tenant key for multi-agent DB routing.
 *
 * Explicit agent mappings win. Main and unscoped calls retain the legacy
 * database. Other agents get a stable registry-safe key under that identity.
 */
export function resolveTenantKey(cfg: PluginConfig, agentId?: string): string {
  // Per-agent override (highest priority).
  if (agentId && cfg.tenantIdByAgent) {
    const entry = cfg.tenantIdByAgent[agentId];
    if (typeof entry === "string") return entry.trim();
    if (entry && typeof entry === "object") return entry.primary.trim();
  }

  const base = cfg.tenantId?.trim() || process.env.LIBRAVDB_AGENT_ID?.trim() ||
    resolveIdentity({ configUserId: cfg.userId, identityPath: cfg.identityPath }).userId;
  if (!agentId || agentId === "main") return base;
  // Hash both components before registry filename normalization can collapse them.
  return "agent-" + createHash("sha256").update(JSON.stringify([base, agentId])).digest("hex");
}

// resolveReadTenants returns all tenant keys an agent can read from
// (primary + readAccess). Empty if single-tenant. Used for search fan-out.
export function resolveReadTenants(cfg: PluginConfig, agentId?: string): string[] | null {
  if (!agentId || !cfg.tenantIdByAgent) return null;
  const entry = cfg.tenantIdByAgent[agentId];
  if (!entry || typeof entry === "string") return null; // string = primary only, no fan-out
  if (entry.readAccess && entry.readAccess.length > 0) {
    return [entry.primary.trim(), ...entry.readAccess.map((t) => t.trim())];
  }
  return null;
}
