import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"

/**
 * Why a sub-agent run was paused.
 *
 * `user-esc` and `user-keybinding` are user-initiated stops, `reaper` is the
 * hang watchdog, and the remaining values describe a pool-initiated abort
 * (failover on a rate limit/context overflow, a terminal provider error, or an
 * empty response). `unknown` is reserved for a cancellation where no cause was
 * ever recorded.
 */
export type PauseCause =
  | "user-esc"
  | "user-keybinding"
  | "reaper"
  | "rate-limit"
  | "no-answer"
  | "context-overflow"
  | "empty-response"
  | "permission"
  | "provider-error"
  | "upstream-transient"
  | "model-missing"
  | "invalid-request"
  | "cross-protocol"
  | "protocol-incompatible"
  | "unknown"

/** One row of the append-only pause ledger. */
export type PauseRecord = {
  taskID?: string
  childSessionID?: string
  parentSessionID: string
  callID: string
  agent?: string
  model?: string
  prompt?: string
  cause: PauseCause
  interruptedAt: number
  resumedAt?: number
  handoffPath?: string
  handoffSummary?: string
  slotCooling?: boolean
}

/** Max ledger rows kept; oldest are dropped when trimming. */
const LEDGER_KEEP = 200

/** Base dir of the pause ledger (overridable via LACODE_PAUSE_DIR). */
export function pauseDir(): string {
  return process.env.LACODE_PAUSE_DIR ?? join(homedir(), ".local", "share", "opencode", "agent-pool")
}

/** Where the pause ledger lives: the same state dir as the agent pool. */
export function pauseLedgerPath(): string {
  return join(pauseDir(), "pauses.jsonl")
}

/** Directory holding handoff files: <pause dir>/handoffs. */
export function handoffsDir(): string {
  return join(pauseDir(), "handoffs")
}

/** Append one pause record as a single JSON line, creating the dir if needed.
 *
 * Throws on filesystem errors; callers that want to degrade safely should catch.
 * Never throws for malformed input: the record is serialized as-is.
 */
export function appendPause(record: PauseRecord): void {
  const path = pauseLedgerPath()
  const dir = dirname(path)
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })

  // Read existing records so we can trim when the ledger grows past the keep limit.
  // Malformed lines are skipped (same as listPauses/markResumed).
  let records: PauseRecord[] = []
  try {
    const text = readFileSync(path, "utf8")
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue
      try {
        const parsed = JSON.parse(line)
        if (parsed && typeof parsed === "object") records.push(parsed as PauseRecord)
      } catch {
        // skip malformed line
      }
    }
  } catch {
    // missing/unreadable ledger: start fresh
    records = []
  }

  records.push(record)
  if (records.length <= LEDGER_KEEP) {
    appendFileSync(path, JSON.stringify(record) + "\n", { encoding: "utf8" })
    return
  }

  // Trim to newest LEDGER_KEEP and rewrite atomically.
  records.sort((a, b) => (b.interruptedAt ?? 0) - (a.interruptedAt ?? 0))
  const kept = records.slice(0, LEDGER_KEEP)
  const tmp = join(dir, `.pauses-tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`)
  try {
    writeFileSync(tmp, kept.map((r) => JSON.stringify(r)).join("\n") + (kept.length ? "\n" : ""), {
      encoding: "utf8",
    })
    renameSync(tmp, path)
  } catch (err) {
    try {
      if (existsSync(tmp)) unlinkSync(tmp)
    } catch {
      // best-effort cleanup
    }
    throw err
  }
}

/** Read and parse the ledger, skipping malformed lines.
 *
 * Returns records newest-first (most recent first). `limit`, when given, caps the
 * number returned. A missing or unreadable ledger yields `[]` (never throws).
 */
export function listPauses(limit?: number): PauseRecord[] {
  const path = pauseLedgerPath()
  let text: string
  try {
    text = readFileSync(path, "utf8")
  } catch {
    return []
  }
  const records: PauseRecord[] = []
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue
    let record: unknown
    try {
      record = JSON.parse(line)
    } catch {
      continue // malformed line: skip, keep the rest
    }
    if (record && typeof record === "object" && typeof (record as PauseRecord).cause === "string") {
      records.push(record as PauseRecord)
    }
  }
  records.sort((a, b) => (b.interruptedAt ?? 0) - (a.interruptedAt ?? 0))
  if (typeof limit === "number" && limit >= 0) return records.slice(0, limit)
  return records
}

/** Latest ledger record for a given taskID, or undefined when none exists. */
export function findPause(taskID: string): PauseRecord | undefined {
  const records = listPauses()
  for (const record of records) if (record.taskID === taskID) return record
  return undefined
}

/** Mark matching records resumed, rewriting the ledger atomically (temp+rename).
 *
 * Returns true if any record was changed. The ledger is trimmed to at most
 * LEDGER_KEEP rows (oldest dropped). Returns false on any filesystem error
 * rather than throwing, so a caller can degrade gracefully.
 */
export function markResumed(taskID: string, at?: number): boolean {
  const path = pauseLedgerPath()
  let text: string
  try {
    text = readFileSync(path, "utf8")
  } catch {
    return false
  }
  const records: PauseRecord[] = []
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue
    try {
      const record = JSON.parse(line)
      if (record && typeof record === "object") records.push(record as PauseRecord)
    } catch {
      continue
    }
  }
  const now = at ?? Date.now()
  let changed = false
  for (const record of records) {
    if (record.taskID === taskID && record.resumedAt === undefined) {
      record.resumedAt = now
      changed = true
    }
  }
  if (!changed) return false
  // Newest-first, then trim to the most recent LEDGER_KEEP.
  records.sort((a, b) => (b.interruptedAt ?? 0) - (a.interruptedAt ?? 0))
  const kept = records.slice(0, LEDGER_KEEP)
  const dir = dirname(path)
  const tmp = join(dir, `.pauses-tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`)
  try {
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    writeFileSync(tmp, kept.map((r) => JSON.stringify(r)).join("\n") + (kept.length ? "\n" : ""), {
      encoding: "utf8",
    })
    renameSync(tmp, path)
  } catch {
    try {
      if (existsSync(tmp)) unlinkSync(tmp)
    } catch {
      // best-effort cleanup
    }
    return false
  }
  return true
}

/** Extract a task handle from a timeline part, never throwing on unknown shapes.
 *
 * Ladder:
 *  1. part.state.metadata.sessionId (non-empty string) -> childSessionID
 *  2. else if part.state.output is a string: parse `task id="..."` (taskID) and
 *     the first `ses_...` (childSessionID); also check part.state.input for
 *     task_id / sessionId.
 *  3. else if fallbackChildSessionID is non-empty -> childSessionID
 *  4. also detect taskID from part.state.input.task_id or part.state.metadata.taskId
 *
 * Returns an empty object when nothing is found.
 */
export function extractTaskHandle(
  part: unknown,
  fallbackChildSessionID?: string,
): { taskID?: string; childSessionID?: string } {
  const result: { taskID?: string; childSessionID?: string } = {}
  const state = (part as { state?: unknown } | undefined)?.state
  if (!state || typeof state !== "object") {
    if (fallbackChildSessionID) result.childSessionID = fallbackChildSessionID
    return result
  }
  const metadata = (state as Record<string, unknown>).metadata
  const input = (state as Record<string, unknown>).input
  const output = (state as Record<string, unknown>).output

  // ① metadata.sessionId -> childSessionID
  const metaSessionId = metadata && typeof metadata === "object" ? (metadata as Record<string, unknown>).sessionId : undefined
  if (typeof metaSessionId === "string" && metaSessionId.length > 0) {
    result.childSessionID = metaSessionId
  } else if (typeof output === "string") {
    // ② output parsing
    const taskMatch = output.match(/task id="([A-Za-z0-9_.-]+)"/)
    if (taskMatch) result.taskID = taskMatch[1]
    const sesMatch = output.match(/ses_[A-Za-z0-9]+/)
    if (sesMatch) result.childSessionID = sesMatch[0]
    if (input && typeof input === "object") {
      const inputSessionId = (input as Record<string, unknown>).sessionId
      if (typeof inputSessionId === "string" && inputSessionId.length > 0 && !result.childSessionID) {
        result.childSessionID = inputSessionId
      }
    }
  } else if (fallbackChildSessionID) {
    // ③ fallback child session id
    result.childSessionID = fallbackChildSessionID
  }

  // ④ also detect taskID from input.task_id or metadata.taskId when present
  if (!result.taskID) {
    const inputTaskId = input && typeof input === "object" ? (input as Record<string, unknown>).task_id : undefined
    if (typeof inputTaskId === "string" && inputTaskId.length > 0) result.taskID = inputTaskId
  }
  if (!result.taskID) {
    const metaTaskId = metadata && typeof metadata === "object" ? (metadata as Record<string, unknown>).taskId : undefined
    if (typeof metaTaskId === "string" && metaTaskId.length > 0) result.taskID = metaTaskId
  }

  return result
}

/** Truncate text to a max length, appending a suffix when cut. */
function truncateText(s: string, max: number, suffix: string): string {
  if (s.length <= max) return s
  return s.slice(0, max) + suffix
}

/** Human/model-readable receipt for a pause record.
 *
 * The primary agent owns the next step. The receipt includes an inline
 * stop-point summary so it can act without asking the user for IDs/logs.
 * Fields that are absent are omitted; never emits "undefined"/"null".
 */
export function formatPauseReceipt(record: PauseRecord): string {
  const effectiveID = record.taskID || record.childSessionID
  const tail: string[] = []
  if (record.childSessionID) tail.push(`child session ${record.childSessionID}`)
  if (effectiveID) tail.push(`task ${effectiveID}`)

  const startLine = record.agent
    ? tail.length
      ? `Interrupted (${record.cause}) — sub-agent ${record.agent}. ${tail[0] === `child session ${record.childSessionID}` ? "Child session" : "Task"} ${tail.length === 2 ? `${record.childSessionID}, task ${effectiveID}` : tail.length === 1 && record.childSessionID ? record.childSessionID : effectiveID}.`
      : `Interrupted (${record.cause}) — sub-agent ${record.agent}.`
    : tail.length
      ? `Interrupted (${record.cause}). Context preserved — ${tail.join(", ")}.`
      : `Interrupted (${record.cause}). Context preserved.`

  // Build the agent line more explicitly to avoid awkward casing/omissions.
  const agentStartLine = (() => {
    if (!record.agent) return null
    const parts: string[] = []
    if (record.childSessionID) parts.push(`Child session ${record.childSessionID}`)
    if (effectiveID) parts.push(`task ${effectiveID}`)
    if (parts.length === 0) return `Interrupted (${record.cause}) — sub-agent ${record.agent}.`
    return `Interrupted (${record.cause}) — sub-agent ${record.agent}. ${parts.join(", ")}.`
  })()

  const lines: string[] = [agentStartLine ?? startLine]

  if (typeof record.prompt === "string" && record.prompt.trim() !== "") {
    const objective = truncateText(record.prompt.trim(), 240, "…")
    lines.push(`Objective: ${objective}`)
  }

  if (typeof record.handoffSummary === "string" && record.handoffSummary.trim() !== "") {
    let summary = record.handoffSummary.trim()
    summary = summary.replace(/^## Recent sub-agent activity\s*/i, "").trim()
    summary = truncateText(summary, 800, "… (truncated)")
    if (summary) lines.push(`Where it stopped:\n${summary}`)
  }

  const options: string[] = []
  if (record.handoffPath) {
    options.push(
      `(a) start a FRESH sub-agent from the handoff at ${record.handoffPath} so LaCode routes it to a healthy slot (preferred when the interrupted slot was rate-limited or unhealthy)`,
    )
  }
  if (effectiveID && !record.slotCooling) {
    const label = record.handoffPath ? "b" : "a"
    options.push(
      `(${label}) resume this child by calling the task tool with task_id="${effectiveID}" and a prompt containing the user's new instructions (only if its slot/provider is healthy again)`,
    )
  }

  if (record.slotCooling && !record.handoffPath && effectiveID) {
    lines.push(
      `You own the next step: wait for the interrupted slot's cooldown, then start a fresh sub-agent; do not resume task_id="${effectiveID}" while its slot is cooling.`,
    )
  } else if (options.length === 0) {
    lines.push("You own the next step.")
  } else if (record.handoffPath) {
    lines.push(
      `You own the next step: wait for the user's direction, then ${options.join(", or ")}. Prefer the fresh spawn so LaCode can pick a healthy slot; do not reuse the interrupted task_id while its slot is cooling.`,
    )
  } else {
    lines.push(`You own the next step: wait for the user's direction, then ${options.join(", or ")}.`)
  }

  return lines.join("\n\n")
}

/** Compose the handoff markdown a fresh sub-agent can start from. */
export function formatHandoffDocument(
  record: Pick<PauseRecord, "prompt" | "handoffSummary">,
  activity = "",
): string {
  const parts: string[] = []
  if (typeof record.prompt === "string" && record.prompt.trim() !== "") {
    parts.push(`## Objective\n\n${truncateText(record.prompt.trim(), 1000, "…")}`)
  }
  if (typeof record.handoffSummary === "string" && record.handoffSummary.trim() !== "") {
    const summary = record.handoffSummary
      .trim()
      .replace(/^## Recent sub-agent activity\s*/i, "")
      .trim()
    if (summary) parts.push(`## Where it stopped\n\n${truncateText(summary, 800, "… (truncated)")}`)
  }
  if (typeof activity === "string" && activity.trim() !== "") parts.push(activity.trim())
  return parts.join("\n\n")
}

// ---------------------------------------------------------------------------
// Handoff summarization and writing
// ---------------------------------------------------------------------------

/** Truncate a string to at most n chars, appending an ellipsis when cut. */
function truncText(s: string, n: number): string {
  if (s.length <= n) return s
  return s.slice(0, n) + "…"
}

/** Collapse whitespace in a string. */
function collapseWs(s: string): string {
  return s.replace(/\s+/g, " ").trim()
}

/** Best-effort short description of a tool part's input. */
function toolInputSummary(input: unknown): string {
  if (input === null || input === undefined) return ""
  if (typeof input === "string") return collapseWs(input)
  if (typeof input !== "object") return collapseWs(String(input))
  try {
    const rec = input as Record<string, unknown>
    for (const k of ["filePath", "path", "command", "description", "pattern", "query", "url", "name", "title"]) {
      if (Object.prototype.hasOwnProperty.call(rec, k) && rec[k] != null) {
        return collapseWs(typeof rec[k] === "string" ? (rec[k] as string) : JSON.stringify(rec[k]))
      }
    }
    return collapseWs(JSON.stringify(rec))
  } catch {
    return ""
  }
}

/** Extract a short description for a tool part: title, then input summary. */
function toolDescription(part: Record<string, unknown>): string {
  const state = part.state
  if (state && typeof state === "object") {
    const st = state as Record<string, unknown>
    if (typeof st.title === "string" && st.title.trim() !== "") return collapseWs(st.title)
    if (typeof st.description === "string" && st.description.trim() !== "") return collapseWs(st.description)
  }
  if (typeof part.description === "string" && part.description.trim() !== "") return collapseWs(part.description)
  const input = (state as Record<string, unknown> | undefined)?.input
  return toolInputSummary(input)
}

/** Extract role and parts from a message entry (SDK-like or plain). */
function extractMessage(entry: unknown): { role?: string; parts: unknown[] } | null {
  if (entry === null || entry === undefined) return null
  if (typeof entry !== "object") return null
  const rec = entry as Record<string, unknown>
  const info = rec.info
  if (info && typeof info === "object") {
    const i = info as Record<string, unknown>
    if (typeof i.role !== "string") return null
    const parts = Array.isArray(rec.parts) ? rec.parts : []
    return { role: i.role, parts }
  }
  // plain message object: { role?, parts? }
  if (typeof rec.role === "string") {
    return { role: rec.role, parts: Array.isArray(rec.parts) ? rec.parts : [] }
  }
  return null
}

/** Summarize message entries into a compact markdown handoff.
 *
 * Pure and defensive: never throws; malformed entries are ignored.
 */
export function summarizeMessages(
  messages: unknown[],
  options?: { maxMessages?: number; maxChars?: number },
): string {
  try {
    if (!Array.isArray(messages)) return "(no transcript activity captured)"
    const maxMessages = typeof options?.maxMessages === "number" && options.maxMessages >= 0 ? options.maxMessages : 20
    const maxChars = typeof options?.maxChars === "number" && options.maxChars >= 0 ? options.maxChars : 12000
    // Keep the most recent maxMessages (input order oldest -> newest).
    const recent = messages.slice(Math.max(0, messages.length - maxMessages))
    const lines: string[] = []
    for (const entry of recent) {
      const msg = extractMessage(entry)
      if (!msg) continue
      for (const part of msg.parts) {
        if (!part || typeof part !== "object") continue
        const p = part as Record<string, unknown>
        if (p.type === "text") {
          if (typeof p.text !== "string") continue
          const text = collapseWs(p.text)
          if (text === "") continue
          lines.push(`- ${msg.role ?? "assistant"}: ${truncText(text, 1500)}`)
        } else if (p.type === "tool") {
          const tool = typeof p.tool === "string" ? p.tool : "unknown"
          let line = `- tool ${tool}`
          const state = p.state
          if (state && typeof state === "object") {
            const st = state as Record<string, unknown>
            if (typeof st.status === "string" && st.status !== "") line += ` [${st.status}]`
          }
          const desc = toolDescription(p)
          if (desc) line += ` ${desc}`
          lines.push(line)
        }
        // reasoning/step/other parts are skipped
      }
    }
    if (lines.length === 0) return "(no transcript activity captured)"

    const header = "## Recent sub-agent activity"
    const body = lines.join("\n")
    const full = `${header}\n${body}`
    if (full.length <= maxChars) return full

    // Budget header separately; keep a head + marker + tail of the body.
    const marker = "\n… (truncated)\n"
    const headerBudget = header.length + 1 // header + newline before body
    const bodyBudget = maxChars - headerBudget

    // Tiny budgets: if we can't fit marker + any body content, degrade gracefully.
    if (bodyBudget <= 0) {
      // No room for body; return as much of the header as fits (or the marker).
      if (maxChars <= 0) return ""
      const tailOnly = `… (truncated)`
      if (maxChars <= tailOnly.length) return tailOnly.slice(0, maxChars)
      // Prefer showing the tail of the full text when header alone doesn't fit.
      return full.slice(full.length - maxChars)
    }

    if (body.length <= bodyBudget) return full

    if (bodyBudget <= marker.length + 2) {
      // Too small for a meaningful head+tail split; keep the tail of the body.
      const tail = body.slice(Math.max(0, body.length - bodyBudget))
      return `${header}\n${tail}`
    }

    const contentBudget = bodyBudget - marker.length
    const headLen = Math.ceil(contentBudget / 2)
    const tailLen = Math.floor(contentBudget / 2)
    const head = body.slice(0, headLen)
    const tail = body.slice(body.length - tailLen)
    const result = `${header}\n${head}${marker}${tail}`
    // Deterministic and never exceeds maxChars.
    return result.length <= maxChars ? result : result.slice(0, maxChars)
  } catch {
    return "(no transcript activity captured)"
  }
}

/** Sanitize a child session id for use in a file name. */
function sanitizeChildSessionID(id: string): string | undefined {
  if (typeof id !== "string" || id.length === 0) return undefined
  if (!/^[A-Za-z0-9_.-]+$/.test(id)) return undefined
  return id
}

/** Write a handoff file for a child session, atomically (temp+rename).
 *
 * Returns the absolute path, or undefined on any error (never throws).
 */
export function writeHandoff(childSessionID: string, content: string): string | undefined {
  let tmp: string | undefined
  try {
    const safe = sanitizeChildSessionID(childSessionID)
    if (!safe) return undefined
    const dir = handoffsDir()
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    const target = join(dir, `${safe}.md`)
    tmp = join(dir, `.handoff-tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`)
    writeFileSync(tmp, content, { encoding: "utf8" })
    renameSync(tmp, target)
    return resolve(target)
  } catch {
    try {
      if (tmp && existsSync(tmp)) unlinkSync(tmp)
    } catch {
      // best-effort cleanup
    }
    return undefined
  }
}
