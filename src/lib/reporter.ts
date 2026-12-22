// The one place a lacode failure becomes visible.
//
// Contract:
// - This module never throws. Every public function is wrapped so no
//   exception escapes, ever, whatever a sink, an error object, or the
//   environment does.
// - This module never writes to stdout. Stdout is protocol for CLI
//   subcommands, the tunnel, and the clipboard shim, so the only stream it
//   may write is stderr.
// - A failing sink is disabled and never retried. A synchronous throw, a
//   rejected returned promise, or a failed file write disables that sink
//   for the rest of the process (until resetReporterForTests).
// - Re-entrant reports made from inside a sink are buffered, never
//   re-dispatched into the sinks that are already running.
// - Secrets are redacted from everything a sink sees, and from the
//   in-memory buffer: messages, error messages/stacks/causes, and detail
//   payloads are scrubbed before they leave this module.
// - It works unconfigured (in-memory buffer only, nothing written
//   anywhere); each entry point — plugin, TUI, CLI — attaches its sinks
//   via `configureReporter`, which also enables the default diagnostics
//   file sink; a bare lib context (e.g. tests) stays silent and
//   side-effect free.
//
// Environment (read lazily at call time, never cached at module load):
// - LACODE_REPORT_LEVEL: case-insensitive level name. An invalid value
//   silently falls back to the default threshold ("warn").
// - LACODE_REPORT_DEDUPE_MS: dedupe window in milliseconds; "0" disables
//   dedupe. Invalid values fall back to the default (60_000).
// - LACODE_REPORT_FILE: "0", "off", "false", or empty disables the file
//   sink; any other value is the diagnostics file path.

import { appendFileSync, mkdirSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

export type ReportLevel = "debug" | "info" | "warn" | "error"

export interface ReportRecord {
  event: string
  level: ReportLevel
  message: string
  line: string
  error?: { name: string; message: string; stack?: string; cause?: unknown }
  detail?: Record<string, unknown>
  at: number
  repeats?: number
}

export type AppLogBody = { service: string; level: ReportLevel; message: string; extra?: Record<string, unknown> }
export type ToastBody = { title: string; message: string; variant: "info" | "success" | "warning" | "error"; duration?: number }

export interface ReporterConfig {
  appLog?: (body: AppLogBody) => Promise<unknown> | unknown
  showToast?: (body: ToastBody) => Promise<unknown> | unknown
  stderr?: boolean
  file?: boolean | string
}

export interface ReporterOptions {
  level?: ReportLevel
  dedupeMs?: number
  toastCooldownMs?: number
  now?: () => number
}

type SinkName = "appLog" | "toast" | "stderr" | "file"
type DedupeEntry = { lastEmittedAt: number; suppressed: number }

const LEVEL_ORDER: Record<ReportLevel, number> = { debug: 0, info: 1, warn: 2, error: 3 }
const DEFAULT_DEDUPE_MS = 60_000
const DEFAULT_TOAST_COOLDOWN_MS = 600_000
const MAX_BUFFER = 100
const MAX_FINGERPRINTS = 500
const MAX_STRING_LENGTH = 2000
const MAX_ARRAY_ENTRIES = 100
const MAX_REDACT_DEPTH = 6
const MAX_CAUSE_DEPTH = 4
const SECRET_KEY_RE = /api[-_]?key|token|secret|password|passwd|authorization|credential/i

let appLogSink: ReporterConfig["appLog"] | undefined
let toastSink: ReporterConfig["showToast"] | undefined
let stderrEnabled = false
// True means "resolve the default/env path lazily"; a string overrides it,
// false turns the file sink off. It starts false so the reporter is inert
// until the first configureReporter call; that call flips it to true
// (unless it passes file: false or a file string). resetReporterForTests
// returns it to false, the fully unconfigured state.
let fileSetting: boolean | string = false
// Separate flag for "configureReporter has run at least once since the
// last reset": only that first call enables the default file sink, so a
// later bare configureReporter({}) merge can never re-enable a file sink
// a caller turned off, and fileSetting===true is not reused as the test
// (it is also true after the first call enables it).
let hasConfigured = false
let configuredLevel: ReportLevel | undefined
let configuredDedupeMs: number | undefined
let configuredToastCooldownMs: number | undefined
let configuredNow: (() => number) | undefined

const buffer: ReportRecord[] = []
const dedupeMap = new Map<string, DedupeEntry>()
const toastMap = new Map<string, number>()
const deadSinks = new Set<SinkName>()
let inFlight = false

function isReportLevel(value: unknown): value is ReportLevel {
  return value === "debug" || value === "info" || value === "warn" || value === "error"
}

function safeNow(): number {
  try {
    const value = configuredNow ? configuredNow() : Date.now()
    return typeof value === "number" && Number.isFinite(value) ? value : Date.now()
  } catch {
    return Date.now()
  }
}

function resolveLevel(): ReportLevel {
  try {
    if (configuredLevel !== undefined) return configuredLevel
    const raw = process.env.LACODE_REPORT_LEVEL
    if (typeof raw === "string" && raw.trim() !== "") {
      const normalized = raw.trim().toLowerCase()
      if (isReportLevel(normalized)) return normalized
    }
    return "warn"
  } catch {
    return "warn"
  }
}

function resolveDedupeMs(): number {
  try {
    if (configuredDedupeMs !== undefined) return configuredDedupeMs
    const raw = process.env.LACODE_REPORT_DEDUPE_MS
    if (typeof raw !== "string" || raw.trim() === "") return DEFAULT_DEDUPE_MS
    const parsed = Number(raw)
    if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_DEDUPE_MS
    return Math.floor(parsed)
  } catch {
    return DEFAULT_DEDUPE_MS
  }
}

function resolveToastCooldownMs(): number {
  return configuredToastCooldownMs !== undefined ? configuredToastCooldownMs : DEFAULT_TOAST_COOLDOWN_MS
}

function oneLine(text: string): string {
  return text.replace(/[\r\n\t]+/g, " ")
}

function redactString(input: string): string {
  try {
    let text = input.length > MAX_STRING_LENGTH ? input.slice(0, MAX_STRING_LENGTH) : input
    text = text.replace(
      /((?:api[-_]?key|apikey|token|secret|password|passwd|authorization|credential)s?\s*["']?\s*[:=]\s*)["']?[A-Za-z0-9_\-.\/+=]{8,}/gi,
      "$1[redacted]",
    )
    text = text.replace(/\bBearer\s+[A-Za-z0-9\-._~+\/]+=*/gi, "Bearer [redacted]")
    text = text.replace(/\b(?:sk|ghp|gho|ghu|ghs|xoxb|xoxp|xoxs|AIza|glpat)[-_][A-Za-z0-9\-_]{8,}/g, "[redacted]")
    if (text.length > MAX_STRING_LENGTH) text = text.slice(0, MAX_STRING_LENGTH)
    return text
  } catch {
    return ""
  }
}

function safeBoundedString(value: unknown): string {
  try {
    const json = JSON.stringify(value)
    if (typeof json === "string") return json.slice(0, MAX_STRING_LENGTH)
  } catch {
    // Fall through to String().
  }
  try {
    return String(value).slice(0, MAX_STRING_LENGTH)
  } catch {
    return "[unserializable]"
  }
}

function formatErrorValue(
  error: unknown,
  depth: number,
): { name: string; message: string; stack?: string; cause?: unknown } {
  try {
    if (error instanceof Error) {
      let name = "Error"
      let message = ""
      let stack: string | undefined
      try {
        name = String(error.name || "Error")
      } catch {
        name = "Error"
      }
      try {
        message = String(error.message ?? "")
      } catch {
        message = ""
      }
      try {
        if (typeof error.stack === "string") stack = error.stack
      } catch {
        stack = undefined
      }
      const out: { name: string; message: string; stack?: string; cause?: unknown } = {
        name: redactString(name),
        message: redactString(message),
      }
      if (stack !== undefined) out.stack = redactString(stack)
      let hasCause = false
      let cause: unknown
      try {
        hasCause = "cause" in error
        if (hasCause) cause = (error as { cause?: unknown }).cause
      } catch {
        hasCause = false
      }
      if (hasCause && cause !== undefined) {
        out.cause = depth < MAX_CAUSE_DEPTH ? formatErrorValue(cause, depth + 1) : redactString(safeBoundedString(cause))
      }
      return out
    }
    if (typeof error === "string") return { name: "Error", message: redactString(error) }
    return { name: "Error", message: redactString(safeBoundedString(error)) }
  } catch {
    return { name: "Error", message: "unknown error" }
  }
}

function redactValue(value: unknown, depth: number, seen: WeakSet<object>): unknown {
  if (typeof value === "string") return redactString(value)
  if (value === null || typeof value !== "object") return value
  if (depth > MAX_REDACT_DEPTH) return "[truncated]"
  if (seen.has(value)) return "[circular]"
  seen.add(value)
  if (Array.isArray(value)) {
    return value.slice(0, MAX_ARRAY_ENTRIES).map((item) => redactValue(item, depth + 1, seen))
  }
  if (value instanceof Date) {
    try {
      return new Date(value.getTime())
    } catch {
      return "[invalid date]"
    }
  }
  if (value instanceof Error) return formatErrorValue(value, 0)
  const out: Record<string, unknown> = {}
  for (const [key, entryValue] of Object.entries(value)) {
    out[key] = SECRET_KEY_RE.test(key) ? "[redacted]" : redactValue(entryValue, depth + 1, seen)
  }
  return out
}

function redactSecrets(value: unknown): unknown {
  try {
    return redactValue(value, 0, new WeakSet<object>())
  } catch {
    return "[unserializable]"
  }
}

function safeJsonStringify(value: unknown): string {
  try {
    const text = JSON.stringify(value, (_key: string, entry: unknown) => {
      if (typeof entry === "bigint") return String(entry)
      if (typeof entry === "function") return "[function]"
      if (typeof entry === "symbol") return String(entry)
      return entry
    })
    return typeof text === "string" ? text : "{}"
  } catch {
    try {
      return String(value)
    } catch {
      return "{}"
    }
  }
}

function verboseObject(record: ReportRecord): Record<string, unknown> {
  const verbose: Record<string, unknown> = {}
  if (record.detail !== undefined) verbose.detail = record.detail
  if (record.error !== undefined) verbose.error = record.error
  return verbose
}

function pushBuffer(record: ReportRecord): void {
  try {
    buffer.push(record)
    if (buffer.length > MAX_BUFFER) buffer.splice(0, buffer.length - MAX_BUFFER)
  } catch {
    // The buffer is best-effort; reporting must never throw.
  }
}

function disableSink(name: SinkName, cause: unknown): void {
  try {
    if (deadSinks.has(name)) return
    deadSinks.add(name)
    let message = `sink ${name} disabled after failure`
    try {
      let causeMessage = ""
      if (cause instanceof Error) {
        try {
          causeMessage = String(cause.message ?? "")
        } catch {
          causeMessage = ""
        }
      } else if (cause !== undefined) {
        causeMessage = safeBoundedString(cause)
      }
      if (causeMessage !== "") message += `: ${causeMessage}`
    } catch {
      // Keep the plain message.
    }
    const cleanMessage = oneLine(redactString(message))
    pushBuffer({
      event: "reporter.sink-disabled",
      level: "debug",
      message: cleanMessage,
      line: `[lacode] reporter.sink-disabled: ${cleanMessage}`,
      at: safeNow(),
    })
  } catch {
    // Disabling a sink must never throw either.
  }
}

function callSink(name: SinkName, invoke: () => unknown): void {
  try {
    if (deadSinks.has(name)) return
    const result = invoke()
    if (result !== null && (typeof result === "object" || typeof result === "function")) {
      const thenable = result as { then?: unknown }
      if (typeof thenable.then === "function") {
        Promise.resolve(result as Promise<unknown>).catch((error: unknown) => {
          disableSink(name, error)
        })
      }
    }
  } catch (error) {
    disableSink(name, error)
  }
}

function defaultDiagnosticsPath(): string {
  const xdg = process.env.XDG_DATA_HOME
  const base = xdg || join(process.env.HOME || homedir(), ".local", "share")
  return join(base, "opencode", "lacode", "diagnostics.log")
}

function resolveFilePath(): string | null {
  try {
    if (fileSetting === false) return null
    if (typeof fileSetting === "string") return fileSetting === "" ? null : fileSetting
    const raw = process.env.LACODE_REPORT_FILE
    if (raw !== undefined) {
      const normalized = raw.trim().toLowerCase()
      if (normalized === "" || normalized === "0" || normalized === "off" || normalized === "false") return null
      return raw
    }
    return defaultDiagnosticsPath()
  } catch {
    return null
  }
}

function dispatchRecord(record: ReportRecord, fingerprint: string): void {
  inFlight = true
  try {
    const suffix = record.repeats !== undefined && record.repeats > 0 ? ` (x${record.repeats})` : ""

    if (appLogSink !== undefined && !deadSinks.has("appLog")) {
      const sink = appLogSink
      callSink("appLog", () => {
        const extra: Record<string, unknown> = {}
        if (record.detail !== undefined) extra.detail = record.detail
        if (record.error !== undefined) extra.error = record.error
        const body: AppLogBody = {
          service: "lacode",
          level: record.level,
          message: oneLine(`${record.event}: ${record.message}${suffix}`),
        }
        if (Object.keys(extra).length > 0) body.extra = extra
        return sink(body)
      })
    }

    if (toastSink !== undefined && !deadSinks.has("toast")) {
      let shouldToast = true
      try {
        const cooldown = resolveToastCooldownMs()
        const last = toastMap.get(fingerprint)
        if (last !== undefined && cooldown > 0 && record.at - last < cooldown) {
          shouldToast = false
        } else {
          if (toastMap.size > MAX_FINGERPRINTS) toastMap.clear()
          toastMap.set(fingerprint, record.at)
        }
      } catch {
        shouldToast = true
      }
      if (shouldToast) {
        const sink = toastSink
        callSink("toast", () => {
          const variant: ToastBody["variant"] =
            record.level === "error" ? "error" : record.level === "warn" ? "warning" : "info"
          const body: ToastBody = {
            title: "lacode",
            message: oneLine(`${record.message}${suffix}`),
            variant,
            duration: record.level === "error" || record.level === "warn" ? 10000 : 5000,
          }
          return sink(body)
        })
      }
    }

    if (stderrEnabled && !deadSinks.has("stderr")) {
      callSink("stderr", () => {
        let out = record.line
        if (resolveLevel() === "debug") out += ` ${safeJsonStringify(verboseObject(record))}`
        process.stderr.write(out + "\n")
      })
    }

    if (!deadSinks.has("file")) {
      const path = resolveFilePath()
      if (path !== null) {
        callSink("file", () => {
          const verbose =
            record.detail === undefined && record.error === undefined ? "-" : safeJsonStringify(verboseObject(record))
          let timestamp: string
          try {
            timestamp = new Date(record.at).toISOString()
          } catch {
            timestamp = new Date().toISOString()
          }
          const line = [timestamp, record.level, record.event, oneLine(`${record.message}${suffix}`), verbose].join("\t")
          mkdirSync(dirname(path), { recursive: true })
          appendFileSync(path, line + "\n", "utf8")
        })
      }
    }
  } finally {
    inFlight = false
  }
}

function emitInternal(
  eventRaw: string,
  levelRaw: ReportLevel,
  messageRaw: string,
  errorRaw: unknown,
  hasError: boolean,
  detailRaw: Record<string, unknown> | undefined,
): void {
  const level: ReportLevel = isReportLevel(levelRaw) ? levelRaw : "warn"
  const event = oneLine(redactString(String(eventRaw ?? "")))
  const message = oneLine(redactString(String(messageRaw ?? "")))
  const error = hasError ? formatErrorValue(errorRaw, 0) : undefined
  let detail: Record<string, unknown> | undefined
  if (detailRaw !== undefined) {
    const redacted = redactSecrets(detailRaw)
    detail =
      redacted !== null && typeof redacted === "object"
        ? (redacted as Record<string, unknown>)
        : ({ value: redacted } as Record<string, unknown>)
  }
  const record: ReportRecord = {
    event,
    level,
    message,
    line: `[lacode] ${event}: ${message}`,
    at: safeNow(),
  }
  if (error !== undefined) record.error = error
  if (detail !== undefined) record.detail = detail

  if (LEVEL_ORDER[level] < LEVEL_ORDER[resolveLevel()]) {
    pushBuffer(record)
    return
  }
  if (inFlight) {
    pushBuffer(record)
    return
  }

  const errorName = error !== undefined ? error.name : ""
  const errorMessage = error !== undefined ? error.message : ""
  const fingerprint = `${event}|${level}|${message}|${errorName}:${errorMessage}`

  const dedupeMs = resolveDedupeMs()
  if (dedupeMs > 0) {
    const entry = dedupeMap.get(fingerprint)
    if (entry !== undefined && record.at - entry.lastEmittedAt < dedupeMs) {
      entry.suppressed++
      pushBuffer(record)
      return
    }
    if (entry !== undefined && entry.suppressed > 0) {
      record.repeats = entry.suppressed
      record.line += ` (x${entry.suppressed})`
      entry.lastEmittedAt = record.at
      entry.suppressed = 0
    } else if (entry !== undefined) {
      entry.lastEmittedAt = record.at
      entry.suppressed = 0
    } else {
      if (dedupeMap.size > MAX_FINGERPRINTS) dedupeMap.clear()
      dedupeMap.set(fingerprint, { lastEmittedAt: record.at, suppressed: 0 })
    }
  }

  pushBuffer(record)
  dispatchRecord(record, fingerprint)
}

export function configureReporter(config: ReporterConfig, options?: ReporterOptions): void {
  try {
    if (config !== null && typeof config === "object") {
      if (config.appLog !== undefined) {
        appLogSink = typeof config.appLog === "function" ? config.appLog : undefined
      }
      if (config.showToast !== undefined) {
        toastSink = typeof config.showToast === "function" ? config.showToast : undefined
      }
      if (config.stderr !== undefined) stderrEnabled = config.stderr === true
      if (config.file !== undefined) {
        fileSetting = config.file
      } else if (!hasConfigured) {
        // The first configureReporter call activates the default file
        // sink; later merges without a `file` key leave it untouched.
        fileSetting = true
      }
      hasConfigured = true
    }
    if (options !== null && typeof options === "object") {
      if (options.level !== undefined && isReportLevel(options.level)) configuredLevel = options.level
      if (typeof options.dedupeMs === "number" && Number.isFinite(options.dedupeMs)) {
        configuredDedupeMs = Math.max(0, Math.floor(options.dedupeMs))
      }
      if (typeof options.toastCooldownMs === "number" && Number.isFinite(options.toastCooldownMs)) {
        configuredToastCooldownMs = Math.max(0, Math.floor(options.toastCooldownMs))
      }
      if (typeof options.now === "function") configuredNow = options.now
    }
  } catch {
    // Configuration must never throw.
  }
}

export function report(
  event: string,
  message: string,
  opts?: { level?: ReportLevel; error?: unknown; detail?: Record<string, unknown> },
): void {
  try {
    emitInternal(event, opts?.level ?? "warn", message, opts?.error, opts?.error !== undefined, opts?.detail)
  } catch {
    // Reporting must never throw.
  }
}

export function reportError(
  event: string,
  error: unknown,
  opts?: { level?: ReportLevel; detail?: Record<string, unknown> },
): void {
  try {
    let message: string
    try {
      if (error instanceof Error) {
        let text = ""
        try {
          text = String(error.message ?? "")
        } catch {
          text = ""
        }
        if (text === "") {
          try {
            text = String(error.name || "Error")
          } catch {
            text = "Error"
          }
        }
        message = text
      } else if (typeof error === "string") {
        message = error
      } else {
        message = safeBoundedString(error)
      }
    } catch {
      message = "error"
    }
    emitInternal(event, opts?.level ?? "error", message, error, true, opts?.detail)
  } catch {
    // Reporting must never throw.
  }
}

export function reportDebug(
  event: string,
  message: string,
  opts?: { error?: unknown; detail?: Record<string, unknown> },
): void {
  try {
    emitInternal(event, "debug", message, opts?.error, opts?.error !== undefined, opts?.detail)
  } catch {
    // Reporting must never throw.
  }
}

export function getRecentReports(): ReportRecord[] {
  try {
    return buffer.slice()
  } catch {
    return []
  }
}

export function resetReporterForTests(): void {
  try {
    appLogSink = undefined
    toastSink = undefined
    stderrEnabled = false
    fileSetting = false
    hasConfigured = false
    configuredLevel = undefined
    configuredDedupeMs = undefined
    configuredToastCooldownMs = undefined
    configuredNow = undefined
    buffer.length = 0
    dedupeMap.clear()
    toastMap.clear()
    deadSinks.clear()
    inFlight = false
  } catch {
    // Resetting must never throw.
  }
}
