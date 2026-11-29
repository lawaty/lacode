import { spawn } from "node:child_process"
import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { isLimitText, limitReason } from "./pool.ts"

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

function fail(combined: string, fallback: string): OpenCodeRunResult {
  const detail = combined.trim() || fallback
  const limit = isLimitText(detail)
  const reason = limit ? limitReason(detail) : undefined
  return { ok: false, limit, error: reason ? `${reason}: ${detail}` : detail }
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
    if (result.code === 0 && parsed.text && !parsed.error) {
      return { ok: true, text: parsed.text }
    }
    return fail(combined, parsed.error || "opencode run produced no output")
  } catch (error) {
    return fail("", `opencode run failed: ${String(error)}`)
  }
}
