import { spawn } from "node:child_process"
import { existsSync, mkdirSync, readdirSync, unlinkSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { isLimitText, limitReason } from "./pool.ts"
import { reportDebug } from "./reporter.ts"

export type OpenCodeRunResult =
  | { ok: true; text: string }
  | { ok: false; limit: boolean; error: string }

export type OpenCodeRunOptions = {
  prompt: string
  model?: string
  dir: string
  timeoutMs: number
  runCommand?: (
    args: string[],
    opts: { input: string; timeoutMs: number; cwd?: string },
  ) => Promise<{ code: number; stdout: string; stderr: string }>
  /** Override for tests: directory to persist the run transcript in. */
  transcriptDir?: string
  /** Override for tests: delete a session row, returning its exit code. */
  deleteSession?: (sessionID: string) => Promise<number>
}

type CommandResult = { code: number; stdout: string; stderr: string }

const MAX_OUTPUT_BYTES = 8 * 1024 * 1024
const KILL_GRACE_MS = 1000
const TIMEOUT_MARKER = "timeout"

/**
 * The opencode binary: an explicit override, then the one in the home directory
 * (a non-interactive shell has no PATH entry for it), then whatever PATH offers.
 */
function resolveBinary(): string {
  const explicit = process.env.LACODE_OPENCODE_BIN
  if (explicit) return explicit
  const home = join(homedir(), ".opencode", "bin", "opencode")
  if (existsSync(home)) return home
  return "opencode"
}

/**
 * One bounded `opencode run` through a real child process.
 *
 * The prompt travels on stdin, never in argv: a prompt is data and may contain
 * anything, including flags. Output is capped at 8 MiB across both streams, and
 * a deadline escalates SIGTERM to SIGKILL so a wedged child cannot hold the run
 * open. Every failure is returned as a result -- a spawn error is a result with
 * code -1, never a rejection.
 */
const defaultRunCommand = (
  args: string[],
  opts: { input: string; timeoutMs: number; cwd?: string },
): Promise<CommandResult> =>
  new Promise((resolve) => {
    const out: Buffer[] = []
    const err: Buffer[] = []
    let bytes = 0
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let killTimer: ReturnType<typeof setTimeout> | undefined

    const output = (chunks: Buffer[]) => Buffer.concat(chunks).toString("utf8")
    const finish = (result: CommandResult) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      if (killTimer) clearTimeout(killTimer)
      resolve(result)
    }
    const collect = (chunks: Buffer[], chunk: Buffer | string) => {
      const room = MAX_OUTPUT_BYTES - bytes
      if (room <= 0) return
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8")
      const kept = buf.subarray(0, room)
      bytes += kept.length
      chunks.push(kept)
    }

    let child: ReturnType<typeof spawn>
    try {
      child = spawn(resolveBinary(), args, { cwd: opts.cwd, stdio: ["pipe", "pipe", "pipe"] })
    } catch (error) {
      finish({ code: -1, stdout: "", stderr: String(error) })
      return
    }

    child.stdout?.on("data", (chunk: Buffer) => collect(out, chunk))
    child.stderr?.on("data", (chunk: Buffer) => collect(err, chunk))
    child.stdin?.on("error", () => {
      // A child that closes stdin early is not a reason to throw.
    })
    child.on("error", (error: Error) => {
      finish({ code: -1, stdout: output(out), stderr: `${output(err)}\n${String(error)}`.trim() })
    })
    child.on("close", (code: number | null) => {
      finish({ code: typeof code === "number" ? code : -1, stdout: output(out), stderr: output(err) })
    })

    timer = setTimeout(() => {
      try {
        child.kill("SIGTERM")
      } catch {
        // already gone
      }
      killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL")
        } catch {
          // already gone
        }
        finish({
          code: -1,
          stdout: output(out),
          stderr: `${output(err)}\n${TIMEOUT_MARKER} after ${opts.timeoutMs}ms`.trim(),
        })
      }, KILL_GRACE_MS)
    }, opts.timeoutMs)

    try {
      child.stdin?.write(opts.input)
      child.stdin?.end()
    } catch {
      // A closed stdin is handled by the stream's error listener above.
    }
  })

function asErrorText(value: unknown): string | undefined {
  if (typeof value === "string") return value.trim() || undefined
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const obj = value as Record<string, unknown>
  for (const key of ["message", "error", "name"]) {
    const candidate = obj[key]
    if (typeof candidate === "string" && candidate.trim()) return candidate.trim()
  }
  const data = obj.data
  if (data && typeof data === "object" && !Array.isArray(data)) {
    const candidate = (data as Record<string, unknown>).message
    if (typeof candidate === "string" && candidate.trim()) return candidate.trim()
  }
  return undefined
}

/**
 * Read the NDJSON event stream from `opencode run --format json`.
 *
 * The last text event wins -- a rewrite is the final answer, not the first
 * draft. Error events are captured separately. Malformed lines are ignored: a
 * partial line at the end of a capped stream says nothing about the events that
 * did parse.
 */
export function parseOpenCodeJson(stdout: string): { text?: string; error?: string } {
  let text: string | undefined
  let error: string | undefined
  for (const line of String(stdout ?? "").split(/\r?\n/)) {
    if (!line.trim()) continue
    let event: unknown
    try {
      event = JSON.parse(line)
    } catch {
      continue
    }
    if (!event || typeof event !== "object" || Array.isArray(event)) continue
    const record = event as Record<string, unknown>
    const rawPart = record.part
    const part =
      rawPart && typeof rawPart === "object" && !Array.isArray(rawPart)
        ? (rawPart as Record<string, unknown>)
        : undefined

    if (record.type === "text" && typeof part?.text === "string") {
      text = part.text.trim()
    }
    if (record.type === "error" || part?.type === "error") {
      error =
        asErrorText(record.error) ??
        asErrorText(part?.error) ??
        asErrorText(record.message) ??
        asErrorText(part?.message) ??
        asErrorText(part?.text) ??
        "opencode error"
    }
  }
  const parsed: { text?: string; error?: string } = {}
  if (text !== undefined) parsed.text = text
  if (error !== undefined) parsed.error = error
  return parsed
}

/**
 * Pull the session id out of an `opencode run --format json` NDJSON stream.
 *
 * opencode emits a top-level `sessionID` on every event (and `part.sessionID`
 * on part events). The first non-empty string wins; malformed lines are ignored.
 */
export function extractSessionID(stdout: string): string | undefined {
  for (const line of String(stdout ?? "").split(/\r?\n/)) {
    if (!line.trim()) continue
    let record: unknown
    try {
      record = JSON.parse(line)
    } catch {
      continue
    }
    if (!record || typeof record !== "object" || Array.isArray(record)) continue
    const obj = record as Record<string, unknown>
    if (typeof obj.sessionID === "string" && obj.sessionID.trim()) return obj.sessionID
    const rawPart = obj.part
    if (rawPart && typeof rawPart === "object" && !Array.isArray(rawPart)) {
      const part = rawPart as Record<string, unknown>
      if (typeof part.sessionID === "string" && part.sessionID.trim()) return part.sessionID
    }
  }
  return undefined
}

function fail(combined: string, fallback: string): OpenCodeRunResult {
  const detail = combined.trim() || fallback
  const limit = isLimitText(detail)
  const reason = limit ? limitReason(detail) : undefined
  return { ok: false, limit, error: reason ? `${reason}: ${detail}` : detail }
}

const RETAIN_TRANSCRIPTS = 50

const transcriptRoot = (): string =>
  process.env.LACODE_REWRITE_TRANSCRIPT_DIR ?? join(homedir(), ".local", "share", "opencode", "lacode", "rewrite")

function pruneTranscripts(dir: string): void {
  try {
    const entries = readdirSync(dir)
      .filter((name) => name.endsWith(".ndjson"))
      .sort()
    for (const name of entries.slice(0, Math.max(0, entries.length - RETAIN_TRANSCRIPTS))) {
      try {
        unlinkSync(join(dir, name))
      } catch {
        // ignore
      }
    }
  } catch {
    // no transcripts yet
  }
}

function defaultDeleteSession(sessionID: string): Promise<number> {
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const finish = (code: number) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      resolve(code)
    }
    try {
      child = spawn(resolveBinary(), ["session", "delete", sessionID, "--pure"], { stdio: "ignore" })
    } catch {
      finish(-1)
      return
    }
    child.on("error", () => finish(-1))
    child.on("close", (code: number | null) => finish(typeof code === "number" ? code : -1))
    timer = setTimeout(() => {
      try {
        child.kill("SIGKILL")
      } catch {
        // already gone
      }
      finish(-1)
    }, 10000)
  })
}

async function retireSession(rawStdout: string, sessionID: string | undefined, opts: OpenCodeRunOptions): Promise<void> {
  if (!sessionID) return
  try {
    const dir = opts.transcriptDir ?? transcriptRoot()
    try {
      mkdirSync(dir, { recursive: true })
      const filename = `${new Date().toISOString().replace(/[:.]/g, "-")}-${sessionID}.ndjson`
      writeFileSync(join(dir, filename), rawStdout)
      pruneTranscripts(dir)
    } catch {
      // persist failure is non-fatal
    }
    const del = opts.deleteSession ?? defaultDeleteSession
    let code = await del(sessionID).catch(() => -1)
    if (code !== 0) {
      await new Promise((resolve) => setTimeout(resolve, 500))
      code = await del(sessionID).catch(() => -1)
    }
    if (code !== 0) {
      reportDebug("opencode-run.retire-session", "could not retire rewrite session; leaving it for manual cleanup", { sessionID, code })
    }
  } catch {
    // never throw
  }
}

/**
 * One bounded text rewrite. Never throws: every outcome is a result.
 */
export async function runOpenCode(opts: OpenCodeRunOptions): Promise<OpenCodeRunResult> {
  try {
    const args = ["run", "--pure", "--format", "json", "--dir", opts.dir]
    if (opts.model) args.push("--model", opts.model)
    const run = opts.runCommand ?? defaultRunCommand
    const result = await run(args, {
      input: opts.prompt,
      timeoutMs: opts.timeoutMs,
      cwd: opts.dir,
    })
    const parsed = parseOpenCodeJson(result.stdout)
    const combined = `${result.stdout}\n${result.stderr}`.trim()
    try {
      await retireSession(result.stdout, extractSessionID(result.stdout), opts)
    } catch {
      // retiring is housekeeping; never change the run result
    }
    if (result.code === 0 && parsed.text && !parsed.error) {
      return { ok: true, text: parsed.text }
    }
    return fail(combined, parsed.error || "opencode run produced no output")
  } catch (error) {
    return fail("", `opencode run failed: ${String(error)}`)
  }
}
