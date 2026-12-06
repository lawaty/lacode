import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { resolveWindow } from "./workspace-map.ts"

export type RewriteLogEntry = {
  ts: string // ISO string
  title: string
  workspace?: {
    key: string
    transport: "local" | "ssh"
    host?: string
    root: string
    vocab: string
  }
  vocab?: {
    terms: number
    source?: string
    path?: string
    stale: boolean
  }
  attempts: Array<{
    model?: string
    ok: boolean
    limit: boolean
    error?: string
    ms: number
  }>
  outcome: "rewritten" | "unknown-workspace" | "ambiguous-workspace" | "no-model" | "timeout" | "error"
  error?: string
  durationMs?: number
  transcriptChars?: number
  outputChars?: number
  rewritten: boolean
  context?: {
    application?: string
    browserHost?: string
    browserUrl?: string
    source?: string
  }
  reason?: string
  content?: {
    transcript: string
    output: string
  }
}

export function rewriteLogDir(): string {
  const base = process.env.XDG_STATE_HOME ?? join(homedir(), ".local", "state")
  return join(base, "lacode", "rewrite-logs")
}

export function workspaceLogKey(entry: { transport: string; host?: string; title: string } | string): string {
  if (typeof entry === "string") {
    // Sanitize a map key like "ssh:remote.example.com:myproject" to a stable filename.
    return entry.replace(/[\u0000-\u001f\u007f-\u009f]/g, "_").replace(/[^a-zA-Z0-9._-]+/g, "_")
  }
  const sanitized = entry.title.replace(/[\u0000-\u001f\u007f-\u009f]/g, "_")
  const hostPart = entry.host ? `__${String(entry.host).replace(/[\u0000-\u001f\u007f-\u009f]/g, "_")}` : ""
  return `${entry.transport}__${sanitized}${hostPart}`
}

export function rewriteLogPath(): string {
  return rewriteLogDir()
}

export function appendRewriteLog(entry: RewriteLogEntry, opts?: { now?: () => number }): void {
  const dir = rewriteLogPath()
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true })
  }

  const now = opts?.now ? opts.now() : Date.now()
  const line = JSON.stringify({
    ...entry,
    ts: new Date(now).toISOString(),
  })

  const key = entry.workspace ? workspaceLogKey(entry.workspace) : "_unresolved"
  const path = join(dir, `${key}.jsonl`)

  try {
    writeFileSync(path, line + "\n", { flag: "a" })
  } catch {
    // Never throw out
  }
}

export function listRewriteLogs(): Array<{
  key: string
  lastOutcome: string
  lastTs: string
  runs: number
  rewritten: number
  errors: number
  vocabTerms?: number
  lastReason?: string
  reasonCounts?: Record<string, number>
}> {
  const dir = rewriteLogPath()
  if (!existsSync(dir)) {
    return []
  }

  const summaries = new Map<string, {
    lastOutcome: string
    lastTs: string
    runs: number
    rewritten: number
    errors: number
    vocabTerms?: number
    lastReason?: string
    reasonCounts?: Record<string, number>
  }>()

  try {
    const files = readdirSync(dir)
    for (const file of files) {
      if (!file.endsWith(".jsonl") || file === "_unresolved.jsonl") continue

      const key = file.replace(".jsonl", "")
      const path = join(dir, file)

      try {
        const stats = statSync(path)
        if (!stats.isFile()) continue

        const content = readFileSync(path, "utf8")
        const lines = content.split("\n").filter((l) => l.trim().length > 0)

        let lastOutcome = "unknown"
        let lastTs = ""
        let runs = 0
        let rewritten = 0
        let errors = 0
        let vocabTerms: number | undefined

        let lastReason: string | undefined
        const reasonCounts: Record<string, number> = {}

        for (const line of lines) {
          try {
            const parsed = JSON.parse(line) as RewriteLogEntry
            runs++
            if (parsed.outcome === "rewritten") rewritten++
            if (parsed.outcome === "error") errors++
            if (parsed.vocab?.terms !== undefined) vocabTerms = parsed.vocab.terms
            if (typeof parsed.reason === "string" && parsed.reason.length > 0) {
              reasonCounts[parsed.reason] = (reasonCounts[parsed.reason] ?? 0) + 1
            }

            if (!lastTs || parsed.ts > lastTs) {
              lastTs = parsed.ts
              lastOutcome = parsed.outcome
              lastReason = typeof parsed.reason === "string" ? parsed.reason : undefined
            }
          } catch {
            // Skip malformed lines
          }
        }

        summaries.set(key, {
          lastOutcome,
          lastTs,
          runs,
          rewritten,
          errors,
          vocabTerms,
          lastReason,
          reasonCounts: Object.keys(reasonCounts).length > 0 ? reasonCounts : undefined,
        })
      } catch {
        // Skip unreadable files
      }
    }
  } catch {
    // Skip unreadable directory
  }

  return Array.from(summaries.entries())
    .map(([key, data]) => ({ key, ...data }))
    .sort((a, b) => b.lastTs.localeCompare(a.lastTs))
}

export function tailRewriteLog(
  selector: string,
  opts?: { lines?: number; includeContent?: boolean },
): RewriteLogEntry[] {
  const dir = rewriteLogPath()
  if (!existsSync(dir)) {
    return []
  }

  const lines = opts?.lines ?? 20
  if (lines <= 0) return []
  const includeContent = opts?.includeContent ?? false

  let key: string | null = null

  // Try to resolve via workspace map
  try {
    const mapPath = process.env.XDG_CONFIG_HOME
      ? join(process.env.XDG_CONFIG_HOME, "lacode", "workspaces.json")
      : join(homedir(), ".config", "lacode", "workspaces.json")

    if (existsSync(mapPath)) {
      const map = JSON.parse(readFileSync(mapPath, "utf8"))
      const resolved = resolveWindow(map, selector)
      if (resolved.entry) {
        key = workspaceLogKey(resolved.entry)
      }
    }
  } catch {
    // Skip resolution errors
  }

  // Fallback to raw key or title
  if (!key) {
    key = selector === "_unresolved" ? "_unresolved" : selector
  }

  let path = join(dir, `${key}.jsonl`)
  if (!existsSync(path)) {
    // Try sanitized key form (e.g. map key like "ssh:remote.example.com:myproject").
    const sanitized = workspaceLogKey(selector)
    const alt = join(dir, `${sanitized}.jsonl`)
    if (sanitized !== key && existsSync(alt)) {
      path = alt
    } else {
      return []
    }
  }

  try {
    const content = readFileSync(path, "utf8")
    const entries: RewriteLogEntry[] = []

    for (const line of content.split("\n").reverse()) {
      if (line.trim().length === 0) continue

      try {
        const parsed = JSON.parse(line) as RewriteLogEntry
        if (includeContent) {
          entries.push(parsed)
        } else {
          const { content: _content, ...rest } = parsed
          entries.push(rest)
        }

        if (entries.length >= lines) break
      } catch {
        // Skip malformed lines
      }
    }

    return entries
  } catch {
    return []
  }
}
