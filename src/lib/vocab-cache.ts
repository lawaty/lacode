// Load the workspace vocabulary for the rewrite. Local workspaces derive from
// .lacode/context/vocab.md (with the manifest fallback); remote workspaces
// read a local stale-while-revalidate cache and never block on ssh. Pure lib
// module: no plugin export, all I/O through injected seams.

import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import {
  mkdir as fsMkdir,
  readFile as fsReadFile,
  rename as fsRename,
  stat as fsStat,
  writeFile as fsWriteFile,
} from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import type { WorkspaceEntry } from "./workspace-map.ts"
import { deriveProjectVocabulary, parseVocabMd } from "./project-vocabulary.ts"
import { CONTEXT_DIR, LEGACY_CONTEXT_DIR } from "./context-dir.ts"

export type VocabCacheDeps = {
  readFile?: (path: string) => Promise<string | null>
  writeFile?: (path: string, data: string) => Promise<void>
  mkdir?: (path: string) => Promise<void>
  stat?: (path: string) => Promise<{ mtimeMs: number } | null>
  spawnRefresh?: (host: string, remoteVocabPath: string) => void
  now?: () => number
  cacheRoot?: string
  ttlMs?: number
}

export type VocabLoadResult = { terms: string[]; source: "local" | "remote-cache" | "none" }

const MAX_TERMS = 40
const DEFAULT_TTL_MS = 10 * 60 * 1000
const MAX_CACHE_BYTES = 1024 * 1024
const HOST_RE = /^[A-Za-z0-9_.-]+$/

const defaultReadFile = async (path: string): Promise<string | null> => {
  try {
    return await fsReadFile(path, "utf8")
  } catch {
    return null
  }
}

const defaultStat = async (path: string): Promise<{ mtimeMs: number } | null> => {
  try {
    const info = await fsStat(path)
    return { mtimeMs: info.mtimeMs }
  } catch {
    return null
  }
}

const defaultMkdir = async (path: string): Promise<void> => {
  try {
    await fsMkdir(path, { recursive: true })
  } catch {
    // Best effort; the refresh must never surface an error.
  }
}

const defaultWriteFile = async (path: string, data: string): Promise<void> => {
  await fsWriteFile(path, data, { mode: 0o600 })
}

function isValidHost(host: unknown): host is string {
  return typeof host === "string" && HOST_RE.test(host) && !host.startsWith("-")
}

// Single-quote a path for the remote shell: ' -> '\'' (close, escaped quote, reopen).
function shellQuote(value: string): string {
  return "'" + value.replace(/'/g, "'\\''") + "'"
}

function legacyRemoteVocabPath(vocabPath: string): string | null {
  const nextSuffix = `/${CONTEXT_DIR}/vocab.md`
  const legacySuffix = `/${LEGACY_CONTEXT_DIR}/vocab.md`
  if (!vocabPath.endsWith(nextSuffix)) return null
  return vocabPath.slice(0, -nextSuffix.length) + legacySuffix
}

export function cacheKey(entry: Pick<WorkspaceEntry, "host" | "vocab">): string {
  const host = typeof entry?.host === "string" ? entry.host : ""
  const vocab = typeof entry?.vocab === "string" ? entry.vocab : ""
  return createHash("sha256").update(host + "\0" + vocab).digest("hex")
}

export function cachePath(cacheRoot: string, entry: Pick<WorkspaceEntry, "host" | "vocab">): string {
  return join(cacheRoot, cacheKey(entry), "vocab.md")
}

function defaultCacheRoot(): string {
  const base = process.env.XDG_STATE_HOME ?? join(homedir(), ".local", "state")
  return join(base, "lacode", "vocab-cache")
}

// Fire-and-forget refresh. Validates the host, spawns ssh detached with stdout
// piped, accumulates at most 1 MiB, and atomically installs the cache on a
// clean exit. Every error is swallowed; the caller is never blocked.
function makeDefaultRefresh(cacheFile: string, deps: VocabCacheDeps): (host: string, remoteVocabPath: string) => void {
  return (host, remoteVocabPath) => {
    if (!isValidHost(host)) return
    try {
      const legacy = legacyRemoteVocabPath(remoteVocabPath)
      const cmd = legacy
        // Try the current path first; on a legacy-only project fall back to
        // the pre-rename legacy context vocab without new SSH plumbing.
        ? `cat ${shellQuote(remoteVocabPath)} 2>/dev/null || cat ${shellQuote(legacy)}`
        : `cat ${shellQuote(remoteVocabPath)}`
      const child = spawn("ssh", [
        "-o", "BatchMode=yes",
        "-o", "ConnectTimeout=3",
        "--", host,
        cmd,
      ], { detached: true, stdio: ["ignore", "pipe", "ignore"] })
      try {
        child.unref()
      } catch {
        // A child without unref is still detached; nothing to do.
      }

      const chunks: Buffer[] = []
      let size = 0
      child.stdout?.on("data", (chunk: Buffer | string) => {
        if (size >= MAX_CACHE_BYTES) return
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        const room = MAX_CACHE_BYTES - size
        const piece = buf.length > room ? buf.subarray(0, room) : buf
        chunks.push(piece)
        size += piece.length
      })
      child.on("error", () => {})
      child.on("close", (code: number | null) => {
        if (code !== 0) return
        const data = Buffer.concat(chunks, size).toString("utf8")
        void (async () => {
          try {
            const mkdir = deps.mkdir ?? defaultMkdir
            const writeFile = deps.writeFile ?? defaultWriteFile
            await mkdir(dirname(cacheFile))
            const tmp = cacheFile + ".tmp"
            await writeFile(tmp, data)
            await fsRename(tmp, cacheFile)
          } catch {
            // A failed cache write is invisible to the caller by design.
          }
        })()
      })
    } catch {
      // ssh missing, spawn refused, etc. — degrade silently.
    }
  }
}

export async function loadWorkspaceVocabulary(entry: WorkspaceEntry, deps: VocabCacheDeps = {}): Promise<VocabLoadResult> {
  try {
    if (entry?.transport === "local") {
      let terms: string[] = []
      try {
        terms = await deriveProjectVocabulary({
          root: entry.root,
          maxTerms: MAX_TERMS,
          readFile: deps.readFile,
        })
      } catch {
        terms = []
      }
      return { terms, source: terms.length ? "local" : "none" }
    }

    // Remote: read the local cache; refresh in the background when stale.
    const cacheRoot = deps.cacheRoot ?? defaultCacheRoot()
    const ttlMs = typeof deps.ttlMs === "number" && Number.isFinite(deps.ttlMs) ? deps.ttlMs : DEFAULT_TTL_MS
    const now = deps.now ?? Date.now
    const readFile = deps.readFile ?? defaultReadFile
    const stat = deps.stat ?? defaultStat
    const cacheFile = cachePath(cacheRoot, entry)

    let terms: string[] = []
    let fresh = false
    try {
      const info = await stat(cacheFile)
      if (info && typeof info.mtimeMs === "number" && Number.isFinite(info.mtimeMs)) {
        const text = await readFile(cacheFile)
        if (typeof text === "string") {
          terms = parseVocabMd(text, MAX_TERMS)
        }
        fresh = now() - info.mtimeMs < ttlMs
      }
    } catch {
      terms = []
      fresh = false
    }

    if (fresh && terms.length > 0) {
      return { terms, source: "remote-cache" }
    }

    // Stale, missing or corrupt: kick off exactly one background refresh.
    const host = entry?.host
    if (isValidHost(host)) {
      const refresh = deps.spawnRefresh ?? makeDefaultRefresh(cacheFile, deps)
      try {
        const maybePromise: unknown = refresh(host, entry.vocab)
        if (maybePromise instanceof Promise) maybePromise.catch(() => {})
      } catch {
        // An injected refresh that throws is still a fire-and-forget failure.
      }
    }

    return { terms, source: terms.length ? "remote-cache" : "none" }
  } catch {
    return { terms: [], source: "none" }
  }
}
