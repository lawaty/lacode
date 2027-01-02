import { existsSync, readFileSync, unwatchFile, watchFile, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { tool, type Hooks, type PluginOptions } from "@opencode-ai/plugin"
import * as pool from "../lib/pool.ts"
import { neutralizeInterleaved, stripForeignReasoning } from "../lib/reasoning.ts"
import * as probe from "../lib/probe.ts"
import { claimDesktopNotice, notifyDesktop } from "../lib/desktop-notify.ts"
import { inTestRunner } from "../lib/selfupdate.ts"
import { requestQuickRefresh } from "../lib/quick-refresh.ts"
import { appendPause, extractTaskHandle, formatHandoffDocument, formatPauseReceipt, findPause, markResumed, summarizeMessages, writeHandoff } from "../lib/pause.ts"
import type { Claim } from "../lib/pool.ts"
import type { PauseCause, PauseRecord } from "../lib/pause.ts"
import { reportDebug } from "../lib/reporter.ts"
import { acquireProbeLock, probeStampKey, shouldSkipProbeStamp, writeProbeStamp } from "../lib/probe-flight.ts"
import { scrubSlotNames, scrubSlotNamesDeep } from "../lib/prompt-guard.ts"
import { createLoopGuard, noteCall as guardNoteCall, noteToolResult as guardNoteToolResult, resetSession } from "../lib/loop-guard.ts"

/**
 * Raised when routing finds no usable slot. It is deliberately NOT swallowed by
 * the task hook's routing catch: a spawn that cannot be routed must fail with
 * the reason instead of silently running on a base agent or -- worse -- being
 * rewritten onto a cooling slot that will only cancel.
 */
class NoRoutableSlotError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "NoRoutableSlotError"
  }
}

function noRoutableSlotMessage(s: pool.State, snap: pool.Snapshot): string {
  const slots = s.slots.length > 0 ? s.slots : pool.FALLBACK_SLOTS
  const now = Date.now()
  const cooling = slots
    .map((slot) => ({ slot, strike: snap.cooling.get(slot.model) }))
    .filter((entry): entry is { slot: pool.Slot; strike: pool.Strike } => !!entry.strike && entry.strike.until > now)
    .sort((a, b) => a.strike.until - b.strike.until)
  const parts: string[] = []
  if (cooling.length > 0) {
    // Lead with the one answer the caller can act on: which slot comes back
    // first and how long it is. A list of eight cooldowns hides that.
    const [nearest, next] = cooling
    parts.push(
      `${cooling.length} slot(s) cooling; nearest is ${nearest.slot.model} in ${Math.ceil((nearest.strike.until - now) / 1000)}s (${nearest.strike.reason})`,
    )
    if (next) parts.push(`next ${next.slot.model} in ${Math.ceil((next.strike.until - now) / 1000)}s`)
  }
  const quarantined = slots.filter((slot) => !cooling.some((entry) => entry.slot === slot) && pool.isQuarantined(s, slot.model, now)).length
  if (quarantined > 0) parts.push(`${quarantined} slot(s) quarantined`)
  const unavailable = slots.length - cooling.length - quarantined
  if (unavailable > 0) parts.push(`${unavailable} slot(s) unavailable (provider not configured or model retired)`)
  const next =
    cooling.length > 0
      ? "Wait for the nearest cooldown, then retry the same base once."
      : "Configure the provider or add a slot, then retry."
  return `no slots to route to: ${parts.join("; ")}. ${next}`
}

// Task routing, limit detection and hang recovery for a shared set of models.
//
// This module is a HOOK FACTORY, not a plugin. opencode loads every export of
// every file under `plugins/` as a plugin and uses the return value as its hooks
// object, so exactly one plugin may exist for the published package: src/index.ts.
// The factories here (agentPoolHooks, contextAutoUpdateHooks, notifyHooks) are
// called BY it and their hook objects merged. plugins/agent-pool.ts is a
// one-line re-export so opencode's own auto-discovery still finds this code
// while developing against the working tree.
//
// The pool's models are not written here. They come from the preset resolution
// chain in ../lib/pool.ts (plugin options > ~/.config/lacode/pool.txt >
// pool.json > presets/free-tier.json), and the config hook rewrites the variant agents
// (explore-N, ...) plus the provider whitelists from that source, so
// changing the pool is a one-file edit instead of twelve agent definitions.
//
// No model in the pool is required to be free. A paid or proprietary model is
// just another slot: cost is the user's decision (see the note at the top of
// ../lib/pool.ts), and the bundled preset is free only because that is a
// sensible default.
//
// A spawn of a pooled base type is rewritten to <base>-<slot>, where the slot is
// chosen by live in-flight load counted per MODEL across every agent type. So
// explore and implement compete for the same capacity instead of each
// protecting its own, and total pressure per model stays balanced. Load is
// shared across processes too: each process publishes only its own claims to
// ~/.local/share/opencode/agent-pool/claims.<id>.json, so no locking is needed.
//
// Two agent types reach the pool differently. explore and implement
// arrive as task tool calls, so they are rewritten here. context is
// spawned by context-autoupdate through the session API and never passes through
// the task hook, so that factory borrows a slot from this module directly.
//
// Limits are handled in three layers, because a usage-limited request does not
// fail -- it hangs, so the caller never regains control and the claim is never
// released. There is no upstream quota API (the server exposes 162 endpoints,
// none for usage; api.opencode.ai answers "Not Found" on every usage path), so a
// limit cannot be predicted before the very first request. Instead:
//
//   1. catalog  -- GET /api/model exposes per-model status (active | deprecated),
//                  so a model opencode has retired is never chosen.
//   2. strikes  -- the event hook sees assistant messages carrying an APIError,
//                  which names providerID/modelID directly and carries
//                  responseHeaders (retry-after) plus responseBody. Each hit
//                  writes a cooldown file that every process reads before
//                  routing. Backoff is exponential; where the provider states
//                  "Resets in 35min" that duration is used instead of guessing.
//   3. watchdog -- a hang is silent: no error event, no log line, no message
//                  delta. So an in-flight claim older than STUCK_MIN_AGE_MS whose
//                  target session has been silent for STUCK_IDLE_MS is presumed
//                  wedged. Silence is only evidence while it PERSISTS, though, and
//                  any message delta resets the clock -- so a claim outliving
//                  MAX_CLAIM_AGE_MS is condemned too, however chatty it was. That
//                  session is aborted, returning control to the caller, freeing
//                  the slot, and cooling the model.

const SERVICE = "agent-pool"
const REAP_INTERVAL_MS = 30_000
// Providers known to spend one account-level free window across their slots. An
// unknown provider is NOT assumed account-wide: a custom pool's two models may be
// independent, and cooling both on one 429 would empty it. A daily/quota reason
// is account-wide unless the provider is explicitly per-model; account/shared
// wording is also honoured.
//
// openrouter (and its console alias) are here because every `:free` model draws
// on the SAME account-wide free request window: cooling only the model that
// answered 429 left the next spawn to pick a sibling that hit the same wall in
// ~1s. `opencode-go` publishes true per-model windows, so it stays per-model.
const ACCOUNT_QUOTA_PROVIDERS = new Set(["cloudflare-workers-ai", "openrouter", "console-openrouter"])
const PER_MODEL_QUOTA_PROVIDERS = new Set(["opencode-go"])
const ACCOUNT_QUOTA_TEXT = /account[^.]{0,60}(?:quota|limit|daily|per[\s_-]?day)|(?:free[-\s]?tier|daily)[^.]{0,60}(?:account|shared)/i
const isAccountQuotaProvider = (provider: string, reason: string, text = "") =>
  !PER_MODEL_QUOTA_PROVIDERS.has(provider) &&
  (ACCOUNT_QUOTA_PROVIDERS.has(provider) || pool.isDailyQuotaReason(reason) || ACCOUNT_QUOTA_TEXT.test(`${reason} ${text}`))
const HANG_FALLBACK_MS = 10 * 60 * 1000
/**
 * How often the cooled models are checked by actually using them.
 *
 * Fifteen minutes is the cadence a probe can afford: each one is a real request on
 * a provider that has already refused work, so probing more often would spend the
 * very quota it is waiting on, and less often would leave a model that recovered
 * sitting out for the sake of a status line. It is a floor on the WAIT, not a
 * guarantee — a `pool_recheck` call probes immediately, and every probe is one
 * model at a time.
 */
const PROBE_INTERVAL_MS = 15 * 60 * 1000
/**
 * Probing only runs while a real session was active this recently. An idle host
 * does not re-check cooling models: a cooling window self-expires at `until`,
 * so nothing is stuck, and the one probe fired on the first activity after idle
 * catches an early recovery right when someone can use it.
 */
const PROBE_IDLE_GATE_MS = 15 * 60 * 1000
// How often we notice that a cooldown's window simply ran out. Routing already
// re-admits such a slot on the next snapshot; this only makes the recovery
// visible without waiting for the 15-minute probe.
const EXPIRY_INTERVAL_MS = 15_000
/** How often the pool files are polled for a change; 1s is cheap and feels instant. 0 disables. */
const SLOT_WATCH_MS = 1000
/** Editors write a file in more than one step; collapse a burst into one reload. */
const SLOT_WATCH_DEBOUNCE_MS = 250
// The kill is one POST to our own local server. It gets a deadline because the
// reaper is the thing that must never wedge: an unbounded fetch would leave
// s.reaping true and silently disarm the watchdog for the rest of the process.
const ABORT_TIMEOUT_MS = 10_000
// Route-preflight defaults live in src/lib/probe.ts (PREFLIGHT_TIMEOUT_MS,
// PREFLIGHT_BUDGET_MS, PREFLIGHT_MAX_PROBES, PREFLIGHT_TTL_MS) so the task hook
// and the borrow paths share one implementation.

/**
 * A cooldown window as a person would say it out loud.
 *
 * A cooldown is reported to the user as the thing they are being asked to wait out,
 * and "21600s" is not that. Sub-minute windows keep seconds (the common case: the
 * 60s re-probe after a transient outage); anything longer rounds UP to the next
 * whole minute, so a window one second past four minutes is never shown as "4m".
 * An understated window is worse than no number at all — it is what makes a user
 * decide the pool is still broken and restart the whole thing by hand.
 */
const formatWindow = (seconds: number): string => (seconds < 60 ? `${seconds}s` : `${Math.ceil(seconds / 60)}m`)

export type RefreshStatusPhase = "started" | "done" | "unchanged" | "failed"
export type RefreshStatus = { phase: RefreshStatusPhase; at: string; pid?: number; summary?: string }

export const REFRESH_STARTED_TITLE = "LaCode: pool refresh started"
export const REFRESH_STARTED_BODY = "A background process is refreshing the model pool; it may finish within ~10 minutes."

export const readRefreshStatus = (configDir: string): RefreshStatus | undefined => {
  try {
    const raw = readFileSync(join(configDir, "refresh.status.json"), "utf8")
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined
    const rec = parsed as Record<string, unknown>
    const phase = rec.phase
    const at = rec.at
    if (phase !== "started" && phase !== "done" && phase !== "unchanged" && phase !== "failed") return undefined
    if (typeof at !== "string" || !at.trim()) return undefined
    const pid = typeof rec.pid === "number" && Number.isFinite(rec.pid) ? rec.pid : undefined
    const summary = typeof rec.summary === "string" ? rec.summary : undefined
    return { phase, at, ...(pid !== undefined ? { pid } : {}), ...(summary !== undefined ? { summary } : {}) }
  } catch (error) {
    // Missing/invalid file is normal; caller decides logging.
    return undefined
  }
}

export const refreshToastForStatus = (
  _status: RefreshStatus,
): { title: string; message: string; variant: "info" | "success" | "error"; duration: number } | undefined => {
  // Refresh progress is reported by the consolidated desktop popup from the worker.
  // The plugin keeps status-line visibility but must not emit duplicate TUI toasts.
  return undefined
}

export const formatRefreshStatusLine = (status: RefreshStatus | undefined, now = Date.now()): string | undefined => {
  if (!status) return undefined
  const atMs = Date.parse(status.at)
  const age = Number.isFinite(atMs) ? Math.max(0, Math.round((now - atMs) / 1000)) : undefined
  const ageText = age === undefined ? "" : age < 60 ? ` (${age}s ago)` : age < 3600 ? ` (${Math.floor(age / 60)}m ago)` : ` (${Math.floor(age / 3600)}h${Math.floor((age % 3600) / 60)}m ago)`
  const summary = status.summary?.trim()
  const detail = summary ? ` — ${summary}` : ""
  return `refresh status: ${status.phase} at ${status.at}${ageText}${detail}`
}

/**
 * Brief by design: this lands in a toast and in a tool answer, not in a report.
 * Every line is derived from the outcome itself, so a success is never reported as
 * a shortage and a newly benched model says what it was benched for.
 */
export const reportText = (report: probe.ProbeReport): string => {
  if (report.outcomes.length === 0) return "no models are cooling down, so there was nothing to probe."
  const answered = report.outcomes.filter((outcome) => outcome.ok).length
  const benched = report.outcomes.filter((outcome) => outcome.kind === "benched").length
  const cooling = report.outcomes.length - answered - benched
  return [
    ...report.outcomes.map((outcome) => {
      if (outcome.ok) return `${outcome.model}: answered, cooldown cleared`
      if (outcome.kind === "benched") {
        const window = outcome.leftSeconds > 0 ? ` for ${Math.round(outcome.leftSeconds)}s` : ""
        const strike = outcome.strikes !== undefined ? ` (strike ${outcome.strikes})` : ""
        return `${outcome.model}: ${outcome.reason} — benched${window}${strike}`
      }
      return `${outcome.model}: still limited (${outcome.reason}) — cooldown kept${
        outcome.leftSeconds > 0 ? `, ${formatWindow(outcome.leftSeconds)} left` : ""
      }`
    }),
    `summary: ${answered} answered, ${benched} benched, ${cooling} still cooling`,
  ].join("\n")
}

export const CONTEXT_HEADROOM_TOKENS = 20_000

/** Rough need for a subagent task: the prompt plus room for tools and files. */
export function estimateContextTokens(prompt: unknown): number | undefined {
  if (typeof prompt !== "string" || prompt.length === 0) return undefined
  return Math.ceil(prompt.length / 4) + CONTEXT_HEADROOM_TOKENS
}

/**
 * The text a `task` tool result actually carries. opencode wraps a subagent's
 * answer in `<task id="…" state="…">\n<task_result>…</task_result>\n</task>`,
 * so an empty answer arrives as a NON-empty string with an empty result BODY --
 * never `""`. Reading `output.output` alone therefore misses every empty
 * completion and the model keeps winning spawns while callers see a blank
 * result. When the `<task_result>` tag is absent the wrapper's inner text is
 * used, so a wrapper-only blank answer is still recognised as empty; falls back
 * to the whole string when neither markup is present (older opencode shapes,
 * plain-text tools, and tests).
 */
export function taskResultBody(text: string): { state?: string; body: string } {
  const state = /<task\b[^>]*\bstate="([^"]*)"/i.exec(text)?.[1]?.toLowerCase()
  const body =
    /<task_result>([\s\S]*?)<\/task_result>/i.exec(text)?.[1] ??
    /<task\b[^>]*>([\s\S]*?)<\/task>/i.exec(text)?.[1] ??
    text
  return { state, body }
}

type AbortReport = {
  slot: number
  model: string
  elapsedMs: number
  kind:
    | "no-answer"
    | "rate-limit"
    | "empty response"
    | "permission"
    | "provider error"
    | "context overflow"
    | "upstream-transient"
    | "model-missing"
    | "invalid-request"
    | "cross-protocol"
    | "protocol-incompatible"
  released: boolean
  message: string
}

// A pool-abort report already knows why the task died; the pause receipt must
// say that rather than falling back to "unknown". The hyphenated cause names
// user-facing pause reasons; an unclassified provider error stays generic.
const pauseCauseForReport = (report: AbortReport): PauseCause => {
  switch (report.kind) {
    case "rate-limit":
      return "rate-limit"
    case "no-answer":
      return "no-answer"
    case "context overflow":
      return "context-overflow"
    case "empty response":
      return "empty-response"
    case "permission":
      return "permission"
    case "upstream-transient":
      return "upstream-transient"
    case "model-missing":
      return "model-missing"
    case "invalid-request":
      return "invalid-request"
    case "cross-protocol":
      return "cross-protocol"
    case "protocol-incompatible":
      return "protocol-incompatible"
    case "provider error":
    default:
      return "provider-error"
  }
}

type LogFn = (level: "debug" | "info" | "warn" | "error", message: string, extra?: Record<string, unknown>) => Promise<void>

export type AgentPoolOptions = {
  /** Process identity for the claim files; defaults to the pid. Tests inject their own. */
  id?: string
  /** Claim directory. Defaults to ~/.local/share/opencode/agent-pool. */
  dir?: string
  /** Reaper interval; the 30s default is what production runs on. */
  reapMs?: number
  /** How often cooled models are probed by using them; the 15m default, 0 disables. */
  probeMs?: number
  /** Probe only while a session was active this recently; the 15m default, 0 disables the gate. */
  idleGateMs?: number
  /** Poll interval for the pool files; the 1s default, 0 disables the watcher. */
  watchMs?: number
  /** How long to wait after a pool-file change before reloading; the 250ms default. */
  watchDebounceMs?: number
  /** Explicit slot file. Short-circuits the preset resolution chain. */
  modelsFile?: string
  /** Inline `{ slots: [...] }`, highest priority in the resolution chain. */
  models?: unknown
  /** Per-slot reset-notification provider default: "all", "none", or provider ids. */
  notifyProviders?: string[] | "all" | "none"
  /**
   * Paid last-resort budget: cents per paid slot per rolling hour (default 0 =
   * opt-in; `true` = 5; `0` disables). Each `lastresort` line gets a paid variant,
   * offered ONLY when no free primary or standby is routable, and each paid spawn
   * is charged from actual token usage, so the cash budget (not a dialog) is the gate.
   */
  paidReserve?: number | boolean
  /** Desktop notice seam; tests inject their own. Defaults to the notification helper. */
  notify?: (title: string, message: string) => void
  /** How often to watch for cooldowns that simply expire; 15s default, 0 disables. */
  expiryMs?: number
  /** Config dir containing pool.txt / refresh.status.json. Defaults to ~/.config/lacode. */
  configDir?: string
  /** Poll interval for refresh.status.json; 1s default, 0 disables. */
  refreshStatusMs?: number
  /**
   * Per-candidate deadline for route preflight: ask a slot one tiny question
   * before committing a spawn to it, and skip it if it refuses. 6s default;
   * 0 disables preflight and restores blind routing.
   */
  preflightMs?: number
  /** Total wall-clock route preflight may spend across candidates (12s default). */
  preflightBudgetMs?: number
  /** Grace after a preflight timeout for a late provider refusal (2s default; 0 disables). */
  preflightGraceMs?: number
}

// Typed as a factory returning hooks, NOT as a Plugin: only src/index.ts may
// carry the Plugin type, because only it may be loaded as one.

/**
 * Per-pool health lines for pool_status: the structural verdict (head, tail,
 * count vs the 10-slot contract), the last refresh age from the pool header,
 * and the live status-page hint. Every source is best-effort — a missing file
 * drops its line instead of failing the status.
 */
const poolHealthLines = (
  slots: pool.Slot[],
  now: number,
  goContract: boolean,
  configDir = join(homedir(), ".config", "lacode"),
  refreshStatus?: RefreshStatus,
): string[] => {
  const lines: string[] = []
  const head = slots[0]?.model ?? "missing"
  const tail = slots[slots.length - 1]?.model ?? "missing"
  if (goContract) {
    const heads = slots.filter((slot) => slot.model.startsWith("opencode-go/"))
    const headOk = heads.length > 0 && slots.slice(0, heads.length).every((slot) => slot.model.startsWith("opencode-go/"))
    const tailSlot = slots[slots.length - 1]
    const tailOk = !!tailSlot && tailSlot.model.startsWith("opencode/") && tailSlot.bucket === "opencode"
    const verdict = headOk && tailOk ? "intact" : "BROKEN"
    lines.push(
      `pool structure: ${verdict} (${slots.length}/10 slots, head=${headOk ? `${heads.length} opencode-go` : "missing"}, tail=${tailOk ? tailSlot.model : "missing"})`,
    )
  } else {
    const providerCount = new Set(slots.map((slot) => pool.providerOf(slot.model))).size
    lines.push(
      `pool structure: ${slots.length} slot(s) across ${providerCount} provider(s); head=${head}, tail=${tail}`,
    )
  }
  try {
    const text = readFileSync(join(configDir, "pool.txt"), "utf8")
    const stamp = /^#\s*Refreshed\s+(\S+)/m.exec(text)?.[1]
    if (stamp) {
      const ageMs = now - Date.parse(stamp)
      if (Number.isFinite(ageMs) && ageMs >= 0) {
        const mins = Math.floor(ageMs / 60000)
        lines.push(`last refresh: ${mins < 60 ? `${mins}m ago` : `${Math.floor(mins / 60)}h${mins % 60}m ago`} (${stamp})`)
      }
    }
  } catch (error) {
    reportDebug("agent-pool.pool-refresh-info", "could not read pool refresh stamp; skipping that status line", { error })
  }
  const refreshLine = formatRefreshStatusLine(refreshStatus, now)
  if (refreshLine) lines.push(refreshLine)
  try {
    const raw = readFileSync(join(configDir, "provider-status.json"), "utf8")
    const status = JSON.parse(raw) as {
      ok?: boolean
      overall?: string
      checkedAt?: number
      services?: { service?: string; status?: string; reason?: string }[]
    }
    if (status && typeof status === "object") {
      const ageS = typeof status.checkedAt === "number" ? Math.max(0, Math.round((now - status.checkedAt) / 1000)) : -1
      const bad = (status.services ?? []).filter((entry) => String(entry?.status ?? "") !== "operational")
      const detail = bad.length > 0 ? `: ${bad.map((entry) => `${entry.service}=${entry.status}`).join(", ")}` : ""
      lines.push(
        `status page: ${status.ok === false ? "unreachable" : (status.overall ?? "unknown")}${detail}${ageS >= 0 ? ` (checked ${ageS}s ago)` : ""}`,
      )
    }
  } catch (error) {
    reportDebug("agent-pool.provider-status-info", "could not read provider-status.json; skipping that status line", { error })
  }
  return lines
}

export const agentPoolHooks = (async ({ client, serverUrl, directory }, options?: PluginOptions): Promise<Hooks> => {
  const opts = (options ?? {}) as AgentPoolOptions
  const paidCentsPerSlot = pool.normalizePaidCents(opts.paidReserve)
  const notify = opts.notify ?? ((title: string, message: string) => {
    // Tests must never spawn real desktop notifications.
    if (inTestRunner()) return true
    return notifyDesktop(title, message)
  })
  const s = pool.state(opts)
  const loopGuard = createLoopGuard()
  const seenToolCalls = new Set<string>()
  const neutralizedInterleaved = new Set<string>()
  const chatMessageLastSeen = new Map<string, string>()
  // Makes ~/.config/lacode/ exist so a user can drop a pool.json into it. Never
  // throws: an unwritable HOME just means the bundled preset is used.
  pool.ensureUserConfigDir()
  const configDir = opts.configDir ?? pool.USER_CONFIG_DIR

  const log = (level: "debug" | "info" | "warn" | "error", message: string, extra?: Record<string, unknown>) =>
    client.app.log({ body: { service: SERVICE, level, message, extra } }).catch(() => {})

  const warnOnce = async (message: string) => {
    if (s.warned.has(message)) return
    s.warned.add(message)
    await log("warn", message)
  }

  const refreshStatusMs = opts.refreshStatusMs ?? 1000
  let lastRefreshStatus: RefreshStatus | undefined
  let lastRefreshSeenKey: string | undefined
  const refreshStatusKey = (status: RefreshStatus) => `${status.at}\u0000${status.phase}`

  const showRefreshToast = async (status: RefreshStatus) => {
    const toast = refreshToastForStatus(status)
    if (!toast) return
    const tui = (client as { tui?: { showToast?: (args: unknown) => Promise<unknown> } }).tui
    const show = tui?.showToast
    if (typeof show !== "function" || !tui) {
      await log("error", "refresh status toast unavailable (no TUI): " + toast.title + ": " + toast.message, {
        phase: status.phase,
        at: status.at,
      })
      return
    }
    try {
      const args: Record<string, unknown> = {
        body: { title: toast.title, message: toast.message, variant: toast.variant, duration: toast.duration },
      }
      if (directory) args.query = { directory }
      await show.call(tui, args)
    } catch (error) {
      await log("error", "refresh status toast failed: " + toast.title + ": " + String(error), {
        phase: status.phase,
        at: status.at,
      })
    }
  }

  const pollRefreshStatus = async (initial = false) => {
    const status = readRefreshStatus(configDir)
    if (!status) return
    lastRefreshStatus = status
    const key = refreshStatusKey(status)
    if (initial) {
      lastRefreshSeenKey = key
      return
    }
    if (key === lastRefreshSeenKey) return
    lastRefreshSeenKey = key
    await showRefreshToast(status)
  }
  void pollRefreshStatus(true)

  // Route preflight (see PREFLIGHT_* in src/lib/probe.ts). A slot that refuses a
  // one-word question would have refused the spawn too, and it refuses the
  // question in under a second without creating a child session, aborting it,
  // or returning an error to the caller. The savings are a primary-agent turn
  // per dead slot.
  //
  // It is deliberately optional and self-limiting: disabled by option or env,
  // skipped while a background probe runs (a spawn must not queue behind the
  // 15-minute pass; verified slots are preferred meanwhile), skipped for a
  // client with no session API (tests, tools), and skipped for a model that
  // answered inside PREFLIGHT_TTL_MS.
  const preflightMs = opts.preflightMs ?? probe.PREFLIGHT_TIMEOUT_MS
  const preflightBudgetMs = opts.preflightBudgetMs ?? probe.PREFLIGHT_BUDGET_MS
  const preflightEnabled = preflightMs > 0 && process.env.LACODE_POOL_PREFLIGHT !== "0"
  const canProbe = typeof (client as unknown as { session?: { create?: unknown } })?.session?.create === "function"
  const probeDirectory = directory ?? process.cwd()

  const pickWorkingSlot = async (snap: pool.Snapshot, neededContext?: number, exclude?: ReadonlySet<string>): Promise<pool.Slot | undefined> => {
    // Fast exits before any request: the ordinary pick is the decider when
    // preflight is disabled or cannot run.
    if (!preflightEnabled || !canProbe) return pool.pickSlot(s, snap, neededContext, exclude)
    if (s.probing) {
      await log("info", "preflight skipped: background probe in flight; preferring a verified slot")
      // A background probe holds the preflight lock; don't blindly pick an
      // arbitrary usable slot. Prefer: (a) a TTL-verified slot, (b) a usable
      // slot with no recent strike/cooldown record (not recently benched), then
      // (c) the ordinary pick as last resort.
      const notRecentlyBenched = (slot: pool.Slot) => !s.strikes.has(slot.model) && !snap.cooling.has(slot.model)
      return (
        probe.pickTrustedSlot(s, snap, neededContext, exclude) ??
        pool.pickSlot(s, snap, neededContext, exclude, notRecentlyBenched) ??
        pool.pickSlot(s, snap, neededContext, exclude)
      )
    }
    return probe.pickWorkingSlot(client as probe.ProbeClient, {
      state: s,
      directory: probeDirectory,
      snapshot: snap,
      neededContext,
      exclude,
      timeoutMs: preflightMs,
      budgetMs: preflightBudgetMs,
      graceMs: opts.preflightGraceMs,
      paidReserveEnabled: paidCentsPerSlot > 0,
      onSkip: async (outcome) => {
        await log("info", `preflight skipped ${outcome.model} (${outcome.reason})`)
      },
      onProbeError: async (error) => {
        await log("debug", `route preflight failed: ${String(error)}`)
      },
    })
  }

  const refreshProviders = async (force = false) => {
    if (!force && Date.now() - s.connectedAt < pool.PROVIDER_LIST_TTL_MS) return
    s.connectedAt = Date.now()
    try {
      const providerApi = (client as unknown as { provider?: { list?: (options?: { query?: { directory?: string } }) => Promise<{ data?: { connected?: unknown; all?: unknown } }> } }).provider
      if (!providerApi || typeof providerApi.list !== "function") return
      const result = await providerApi.list({ query: { directory } })
      const data = result?.data as { connected?: unknown; all?: unknown } | undefined
      const connected = data?.connected
      const all = data?.all
      if (Array.isArray(connected) && Array.isArray(all)) {
        s.connected = new Set(connected.filter((id): id is string => typeof id === "string"))
        const credentialed = new Set<string>()
        for (const entry of all) {
          if (!entry || typeof entry !== "object") continue
          const rec = entry as Record<string, unknown>
          const id = typeof rec.id === "string" ? rec.id : undefined
          if (!id) continue
          if (typeof rec.key === "string" && rec.key.trim() !== "") {
            credentialed.add(id)
            continue
          }
          const options = rec.options
          if (options && typeof options === "object") {
            const opts = options as Record<string, unknown>
            if (typeof opts.apiKey === "string" && opts.apiKey.trim() !== "") {
              credentialed.add(id)
              continue
            }
            const baseURL = typeof opts.baseURL === "string" ? opts.baseURL.trim() : ""
            if (baseURL !== "") {
              const envArr = Array.isArray(rec.env) ? rec.env : []
              const hasCredEnv = envArr.some((e) => typeof e === "string" && /key|token|secret|password|credential|auth/i.test(e))
              if (!hasCredEnv) {
                credentialed.add(id)
                continue
              }
            }
          }
          const envArr = Array.isArray(rec.env) ? rec.env : []
          for (const e of envArr) {
            if (typeof e === "string" && /key|token|secret|password|credential|auth/i.test(e)) {
              if (typeof (process.env as Record<string, string | undefined>)[e] === "string" && (process.env as Record<string, string | undefined>)[e]!.trim() !== "") {
                credentialed.add(id)
                break
              }
            }
          }
        }
        s.credentialed = credentialed
        s.connectedReady = true
      } else if (Array.isArray(connected)) {
        s.connected = new Set(connected.filter((id): id is string => typeof id === "string"))
        // Do not set connectedReady true if all missing; keep previous credentialed
      }
    } catch (error) {
      // Keep the last successful set. Until the first success, providerReady fails open.
      reportDebug("agent-pool.connected-providers", "could not refresh connected providers; keeping the last successful set", { error })
    }
  }

  pool.init(s, (m) => void warnOnce(m))

  // Sweep the shared state directory on its own clock, independent of traffic.
  //
  // The directory's other cleanup (dead claims, lapsed cooldowns) happens only as
  // a side effect of `snapshot()`, which runs when something spawns. So without
  // this, an idle machine -- or one whose process was killed before its next
  // spawn -- carries a dead process's claims file and every lapsed cooldown
  // indefinitely, and those files are read on every routing decision.
  //
  // Defined here, before the reaper below, and run once at startup so the debris
  // of the previous run goes immediately rather than after a day.
  const sweepDirIfDue = () => {
    if (Date.now() - s.lastDirSweep < pool.STATE_SWEEP_INTERVAL_MS) return
    s.lastDirSweep = Date.now()
    const removed = pool.sweepStateDir(s)
    if (removed.length > 0) void log("info", `swept ${removed.length} stale pool file(s): ${removed.join(", ")}`)
  }
  sweepDirIfDue()

  // A successful POST is NOT proof the session died: this endpoint answers 200 and
  // body "true" for a session id that does not exist, and it answers 200 for a
  // 404/500 upstream. So the response is checked via the already-authenticated
  // plugin client, and the reason a kill failed is carried back rather than
  // swallowed -- otherwise a failure is indistinguishable from a success and the
  // zombie outlives its claim. Failure when the response is not ok (return HTTP
  // status) or when result.data === false ("server reported the session was not
  // aborted").
  const abortSession = async (sessionID: string): Promise<{ ok: boolean; why: string }> => {
    try {
      const sessionApi = (client as { session?: { abort?: unknown; get?: unknown } } | undefined)?.session
      if (typeof (sessionApi as { abort?: unknown } | undefined)?.abort !== "function") {
        return { ok: false, why: "session.abort is unavailable on the plugin client" }
      }
      const abort = (sessionApi as { abort: (args: unknown, opts?: unknown) => Promise<unknown> }).abort
      const signal = AbortSignal.timeout(ABORT_TIMEOUT_MS)
      const result = (await abort.call(sessionApi, {
        path: { id: sessionID },
        query: { directory },
        sessionID,
        directory,
        signal,
      }, { signal })) as { response?: { ok?: boolean; status?: number }; data?: unknown } | undefined
      if (!result?.response?.ok) {
        return { ok: false, why: `server answered HTTP ${result?.response?.status ?? "?"}` }
      }
      if (result.data === false) {
        return { ok: false, why: "server reported the session was not aborted" }
      }
      return { ok: true, why: "" }
    } catch (error) {
      return { ok: false, why: String(error) }
    }
  }

  const showErrorToast = async (title: string, message: string) => {
    const tui = (client as { tui?: { showToast?: (args: unknown) => Promise<unknown> } }).tui
    const toast = tui?.showToast
    if (typeof toast !== "function" || !tui) {
      await log("error", "error toast unavailable (no TUI): " + title + ": " + message)
      try { notify(title, message) } catch (error) { await log("error", "error toast desktop fallback failed: " + String(error), { title, message }) }
      return
    }
    try {
      const args: Record<string, unknown> = {
        body: { title, message, variant: "error", duration: 10000 },
      }
      if (directory) args.query = { directory }
      await toast.call(tui, args)
    } catch (error) {
      await log("error", "error toast failed: " + title + ": " + message + ": " + String(error))
      try { notify(title, message) } catch (error) { await log("error", "error toast desktop fallback failed: " + String(error), { title, message }) }
    }
  }

  const tripLoopGuard = async (trip: ReturnType<typeof guardNoteCall>) => {
    if (!trip) return
    await log("error", `loop guard tripped (${trip.kind}) for ${trip.sessionID}: ${trip.reason}`, { trip })
    const aborted = await abortSession(trip.sessionID)
    if (!aborted.ok) {
      await log("error", `loop guard could not abort looping session ${trip.sessionID}: ${aborted.why}`, { session: trip.sessionID, why: aborted.why })
      await showErrorToast("Loop guard could not abort looping session", trip.sessionID + ": " + aborted.why)
    }
    const owned = claimFor(trip.sessionID)
    // Release the claim only when the abort succeeded. If abort failed, leave it
    // in place so the reaper/condemn logic can handle a stuck claim.
    if (owned && aborted.ok) {
      pool.release(s, owned.key)
    } else if (owned && !aborted.ok) {
      await log("error", "loop guard leaving claim for reaper because abort failed", {
        session: trip.sessionID,
        key: owned.key,
        model: owned.claim.m,
      })
    }
    if (aborted.ok) {
      await showErrorToast("Loop guard stopped a looping session", trip.kind + ": " + trip.reason)
    }
  }

  const noteToolCall = async (sessionID: string | undefined, tool: string | undefined, callID: string | undefined, input: Record<string, unknown> | undefined) => {
    if (!sessionID || !tool || !callID) return
    if (!input || typeof input !== "object" || Object.keys(input).length === 0) return
    const seenKey = `call:${sessionID}:${callID}`
    if (seenToolCalls.has(seenKey)) return
    seenToolCalls.add(seenKey)
    if (seenToolCalls.size > 4096) {
      const oldest = seenToolCalls.values().next().value
      if (oldest !== undefined) seenToolCalls.delete(oldest)
    }
    const trip = guardNoteCall(loopGuard, sessionID, tool, input)
    if (trip) await tripLoopGuard(trip)
  }

  // A task child this plugin aborts ends in opencode as a bare "Task cancelled".
  // The cause is recorded here under the claim key so the event hook can rewrite
  // the cancelled task part. Only aborts this plugin initiates are recorded,
  // so a stop the user pressed stays silent.
  const abortReports = new Map<string, AbortReport>()
  const spawns = new Map<string, { base: string; slot: number; model: string; t: number; paid?: boolean; price?: { input?: number; output?: number } }>()
  // Serializes the task-spawn routing critical section (snapshot → pick →
  // gate/budget → acquire → spawns.set) so a concurrent spawn sees the previous
  // spawn's claim before it picks. reap/refresh stay outside. Disabled when
  // LACODE_POOL_ROUTE_MUTEX is "0" or "false" (default enabled).
  const routeMutexEnabled = (): boolean => {
    const value = process.env.LACODE_POOL_ROUTE_MUTEX
    if (value === undefined) return true
    const normalized = value.trim().toLowerCase()
    return normalized !== "0" && normalized !== "false"
  }
  let routeTail: Promise<void> = Promise.resolve()
  const withRouteMutex = async <T>(fn: () => Promise<T>): Promise<T> => {
    if (!routeMutexEnabled()) return fn()
    let release!: () => void
    const next = new Promise<void>((resolve) => {
      release = resolve
    })
    const previous = routeTail
    routeTail = previous.catch(() => {}).then(() => next)
    await previous.catch(() => {})
    try {
      return await fn()
    } finally {
      release()
    }
  }
  // Observability counters for spawn outcomes and the paid/limit path. Exposed
  // in pool_status and emitted hourly alongside the usable-slot ratio.
  const metrics = { attempted: 0, routed: 0, noSlot: 0, limitFailovers: 0, cancelledNoCause: 0 }
  const observedErrors = new Map<string, { reason: string; detail: string }>()
  const observedErrorsBySession = new Map<string, { reason: string; detail: string; model?: string; slot?: number; sessionID: string }>()
  const abortReportsBySession = new Map<string, AbortReport & { sessionID: string }>()
  // Last actual model reported per session, so the binding-drift warn fires
  // once per change instead of once per message.
  const driftSeen = new Map<string, string>()
  const noteObservedError = (key: string, reason: string, detail: string, sessionID?: string) => {
    if (observedErrors.has(key)) return
    observedErrors.set(key, { reason, detail })
    if (observedErrors.size > 32) {
      const oldest = observedErrors.keys().next().value
      if (oldest !== undefined) observedErrors.delete(oldest)
    }
    if (sessionID) {
      const spawn = spawns.get(key)
      observedErrorsBySession.set(sessionID, { reason, detail, model: spawn?.model, slot: spawn?.slot, sessionID })
      if (observedErrorsBySession.size > 32) {
        const oldest = observedErrorsBySession.keys().next().value
        if (oldest !== undefined) observedErrorsBySession.delete(oldest)
      }
      // If a fallback no-cause patch was already shown, upgrade it with this real cause.
      const pendingKey = fallbackPendingBySession.get(sessionID)
      if (pendingKey) {
        const report = observedAbortReportForSession(sessionID, pendingKey)
        if (report) void upgradeFallback(pendingKey, report)
      }
    }
  }
  const observedAbortReport = (key: string, sessionID?: string): AbortReport | undefined => {
    const seen = observedErrors.get(key)
    if (seen) {
      observedErrors.delete(key)
      if (sessionID) observedErrorsBySession.delete(sessionID)
      const spawn = spawns.get(key)
      return {
        slot: spawn?.slot ?? 0,
        model: spawn?.model ?? "?",
        elapsedMs: spawn ? Date.now() - spawn.t : 0,
        kind: seen.reason as AbortReport["kind"],
        released: true,
        message: `${spawn?.model ?? "?"} — ${seen.reason}${seen.detail ? `: ${seen.detail.slice(0, 200)}` : ""}`,
      }
    }
    if (sessionID) return observedAbortReportForSession(sessionID, key)
    return undefined
  }
  const observedAbortReportForSession = (sessionID: string, key?: string): AbortReport | undefined => {
    const seen = observedErrorsBySession.get(sessionID)
    if (!seen) return undefined
    observedErrorsBySession.delete(sessionID)
    if (key) observedErrors.delete(key)
    const spawn = key ? spawns.get(key) : undefined
    return {
      slot: spawn?.slot ?? seen.slot ?? 0,
      model: spawn?.model ?? seen.model ?? "?",
      elapsedMs: spawn ? Date.now() - spawn.t : 0,
      kind: seen.reason as AbortReport["kind"],
      released: true,
      message: `${spawn?.model ?? seen.model ?? "?"} — ${seen.reason}${seen.detail ? `: ${seen.detail.slice(0, 200)}` : ""}`,
    }
  }
  // Collect all textual error detail from an event payload so limit/quota
  // classification and stated-cooldown parsing see nested response bodies
  // (e.g. data.responseBody/data.message) instead of a partial top-level string.
  const fullErrorText = (value: unknown): string => {
    const parts: string[] = []
    const add = (v: unknown) => {
      if (typeof v === "string") {
        if (v) parts.push(v)
        return
      }
      if (!v || typeof v !== "object") return
      const o = v as Record<string, unknown>
      for (const k of ["message", "responseBody", "body", "text", "detail", "reason", "name", "statusText"]) {
        const x = o[k]
        if (typeof x === "string" && x) parts.push(x)
      }
      if (typeof o.error === "string") parts.push(o.error)
      else if (o.error && typeof o.error === "object") add(o.error)
      if (o.data && typeof o.data === "object") add(o.data)
      if (o.action && typeof o.action === "object") add(o.action)
      if (o.cause && typeof o.cause === "object") add(o.cause)
    }
    add(value)
    try {
      const j = JSON.stringify(value)
      if (j && j !== "{}") parts.push(j)
    } catch {}
    return parts.filter(Boolean).join("\n")
  }
  const abortKind = (reason: string): AbortReport["kind"] =>
    pool.isContextOverflowText(reason) || pool.isRequestTooLargeText(reason) || reason === "context overflow"
      ? "context overflow"
      : pool.isQuotaReason(reason) || pool.isLimitText(reason)
        ? "rate-limit"
        : "provider error"
  const abortLabel = (kind: AbortReport["kind"], elapsedMs: number): string => {
    const seconds = Math.max(1, Math.round(elapsedMs / 1000))
    if (kind === "no-answer") return `no answer in ${seconds}s`
    if (kind === "rate-limit") return `rate limited after ${seconds}s`
    if (kind === "context overflow") return `context window exceeded after ${seconds}s; model kept out of routing`
    if (kind === "empty response") return `empty response after ${seconds}s`
    if (kind === "permission") return `permission denied after ${seconds}s`
    return `provider error after ${seconds}s`
  }
  type CancelledTaskPart = {
    id: string
    sessionID: string
    messageID: string
    callID: string
    type: "tool"
    tool: string
    state: {
      status: "error"
      error: string
      input: Record<string, unknown>
      metadata?: Record<string, unknown>
      time: { start: number; end: number }
    }
    metadata?: Record<string, unknown>
  }

  // Cancelled spawns never reach tool.execute.after: opencode's task tool throws
  // before the hook runs, so the inline card keeps the bare thrown message and
  // the claim is not released there. The card is rewritten once opencode emits
  // the persisted tool part (see the message.part.updated handling below); that
  // path also calls pool.release(s, key) so the slot is not held until the reaper.
  const pendingCancelledParts = new Map<string, CancelledTaskPart>()
  const reaperKeys = new Set<string>()
  const patchedCancelledParts = new Set<string>()
  const fallbackPatched = new Set<string>()
  // Dedupe abort toasts by part/resumability so a fallback patch upgraded by a
  // late real cause does not pop the same notice twice.
  const abortToastShown = new Set<string>()
  // Fallback-patched parts kept for a bounded window so a late real cause can upgrade them.
  const fallbackPending = new Map<string, { part: CancelledTaskPart; sessionID?: string; timer: ReturnType<typeof setTimeout> }>()
  const fallbackPendingBySession = new Map<string, string>()
  const FALLBACK_UPGRADE_MS = 60_000
  const clearFallbackPending = (key: string) => {
    const entry = fallbackPending.get(key)
    if (!entry) return
    clearTimeout(entry.timer)
    fallbackPending.delete(key)
    if (entry.sessionID && fallbackPendingBySession.get(entry.sessionID) === key) fallbackPendingBySession.delete(entry.sessionID)
  }
  const CANCELLED_FALLBACK_MS = 1_500
  const fallbackTimers = new Map<string, ReturnType<typeof setTimeout>>()
  const clearFallbackTimer = (key: string) => { const t = fallbackTimers.get(key); if (t) { clearTimeout(t); fallbackTimers.delete(key) } }
  const noCauseRecorded = new Set<string>()
  const terminalAborted = new Set<string>()
  const cancelledPrefix = "Task Cancelled by LaCode:"
  const isCancelledText = (text: string): boolean => /task\s+(?:cancel+ed|aborted)\b/i.test(text)
  const recordNoCause = (
    key: string,
    sessionID: string,
    callID: string,
    spawn: { base: string; slot: number; model: string; t: number } | undefined,
    raw: string,
  ): void => {
    if (noCauseRecorded.has(key)) return
    noCauseRecorded.add(key)
    metrics.cancelledNoCause++
    if (noCauseRecorded.size > 64) {
      const oldest = noCauseRecorded.values().next().value
      if (oldest !== undefined) noCauseRecorded.delete(oldest)
    }
    pool.recordFailure(s, {
      ts: Date.now(),
      source: "pool",
      base: undefined,
      slot: spawn?.slot ?? 0,
      model: spawn?.model ?? "?",
      session: sessionID,
      reason: "cancelled without recorded cause",
      elapsedMs: spawn ? Date.now() - spawn.t : 0,
      released: true,
      detail: `callID=${callID}; raw=${raw.slice(0, 200)}`,
    })
  }
  const fallbackCancelledMessage = (
    sessionID: string,
    callID: string,
    spawn: { base: string; slot: number; model: string; t: number } | undefined,
  ): string =>
    [
      "Task Cancelled by LaCode: unexpected failure — no cause was recorded for this task.",
      `task ${sessionID}/${callID}; ${spawn ? `slot ${spawn.slot}; model ${spawn.model}; elapsed ${Date.now() - spawn.t}ms` : "not pool-routed"}`,
      `Details: ${s.dir}/failures.jsonl`,
      "If you cancelled this task yourself, this is expected; otherwise the provider or session failed without a recorded cause.",
    ].join("\n")

  // The card rewrite below is best-effort and fails in the field: the client the
  // plugin is handed has no `part` sub-client (so the SDK path never runs), and
  // the raw PATCH fallback goes out unauthenticated whenever the server holds a
  // password the plugin's process cannot see -- a 401. A failed rewrite used to
  // leave the caller with a bare "cancelled" and no reason at all. The toast
  // travels over the same authenticated client as `app.log`, so it is the one
  // channel that still reaches the user when the card cannot be corrected.
  const showAbortToast = async (report: AbortReport, resumable: boolean, dedupeKey?: string) => {
    const toast = (client as { tui?: { showToast?: (args: unknown) => Promise<unknown> } }).tui?.showToast
    if (typeof toast !== "function") return
    if (dedupeKey) {
      const shownKey = `${dedupeKey}:${resumable ? "resumable" : "not-resumable"}`
      if (abortToastShown.has(shownKey)) return
      abortToastShown.add(shownKey)
      if (abortToastShown.size > 64) {
        const oldest = abortToastShown.values().next().value
        if (oldest !== undefined) abortToastShown.delete(oldest)
      }
    }
    try {
      const args: Record<string, unknown> = {
        body: {
          title: resumable ? "Task interrupted — resumable" : "Task interrupted — not resumable",
          message: `${cancelledPrefix} ${report.message}`,
          variant: resumable ? "warning" : "error",
          duration: 8000,
        },
      }
      if (directory) args.query = { directory }
      await toast(args)
    } catch {
      // A toast that fails is the silence that was already there, not a second fault.
    }
  }

  const patchCancelledPart = async (part: CancelledTaskPart, key: string, report: AbortReport, fallback = false) => {
    if (fallback) {
      if (patchedCancelledParts.has(key) || fallbackPatched.has(key) || fallbackPending.has(key)) return
      fallbackPatched.add(key)
      if (fallbackPatched.size > 64) {
        const oldest = fallbackPatched.values().next().value
        if (oldest !== undefined) fallbackPatched.delete(oldest)
      }
    } else {
      // A real (non-fallback) report may supersede a fallback no-cause patch within the upgrade window.
      if (patchedCancelledParts.has(key)) return
      patchedCancelledParts.add(key)
      if (patchedCancelledParts.size > 64) {
        const oldest = patchedCancelledParts.values().next().value
        if (oldest !== undefined) patchedCancelledParts.delete(oldest)
      }
      fallbackPatched.delete(key)
      clearFallbackPending(key)
    }
    const clearGuard = () => {
      if (fallback) fallbackPatched.delete(key)
      else patchedCancelledParts.delete(key)
    }
    // Record the pause in the ledger and build a resumable receipt, de-gated
    // from any pool claim so non-pooled sub-agents (expert, etc.) also get a
    // receipt instead of losing their child session/task handle. Ledger
    // failures never throw into the hook.
    const claim = s.own.get(key)
    const { taskID, childSessionID } = extractTaskHandle(part, claim?.g)
    const cause: PauseCause = fallback
      ? "unknown"
      : reaperKeys.has(key)
        ? "reaper"
        : pool.isAbortText(part.state.error)
          ? "user-esc"
          : pauseCauseForReport(report)
    const input = part.state?.input as Record<string, unknown> | undefined
    let agent: string | undefined
    let prompt: string | undefined
    if (input) {
      if (typeof input.subagent_type === "string") agent = scrubSlotNames(input.subagent_type)
      if (typeof input.prompt === "string") prompt = input.prompt
    }
    const record: PauseRecord = {
      parentSessionID: part.sessionID,
      callID: part.callID,
      agent,
      prompt,
      cause,
      interruptedAt: Date.now(),
    }
    // The effective resume handle is always present when either id was found:
    // a taskID wins, otherwise the child session id doubles as the handle.
    const effectiveID = taskID ?? childSessionID
    if (effectiveID) record.taskID = effectiveID
    if (childSessionID) record.childSessionID = childSessionID
    if (report.model) {
      record.model = report.model
      const cool = s.cooling.get(report.model)
      if (cool && cool.until > Date.now()) record.slotCooling = true
    }
    reaperKeys.delete(key)
    // Best-effort handoff snapshot of the child's activity. Never throws into
    // the hook: a missing API, a timeout, or a filesystem error degrades to a
    // receipt without a handoff path.
    if (childSessionID) {
      try {
        const result = await client.session.messages({
          path: { id: childSessionID },
          query: { directory },
          signal: AbortSignal.timeout(3000),
        })
        const data = (result as { data?: unknown } | undefined)?.data ?? result
        if (Array.isArray(data)) {
          record.handoffSummary = summarizeMessages(data, { maxMessages: 4, maxChars: 700 })
          const md = summarizeMessages(data)
          const path = writeHandoff(childSessionID, formatHandoffDocument(record, md))
          if (path) record.handoffPath = path
        }
      } catch (error) {
        // Degrade silently: no handoff, but the receipt still carries the handle.
        reportDebug("agent-pool.handoff-summary", "could not read child messages for a handoff summary; receipt still carries the handle", { error })
      }
    }
    let receipt = ""
    try {
      appendPause(record)
      receipt = formatPauseReceipt(record)
    } catch (error) {
      // Degrade: a ledger failure must never throw into the hook.
      reportDebug("agent-pool.pause-ledger", "could not append the pause ledger; receipt omitted", { error })
    }
    const error = `${cancelledPrefix} ${report.message}${receipt ? `\n\n${receipt}` : ""}`
    const cleanInput = (() => {
      const raw = part.state?.input
      if (!raw || typeof raw !== "object") return raw
      const copy: Record<string, unknown> = { ...raw }
      if (typeof copy.subagent_type === "string") copy.subagent_type = scrubSlotNames(copy.subagent_type)
      return copy
    })()
    const updated = { ...part, state: { ...part.state, error, input: cleanInput } }
    // Resumable iff we captured a child session/task handle or a handoff file;
    // a cancellation with neither cannot be resumed and gets the red notice.
    const resumable = Boolean(effectiveID || record.handoffPath)
    const toastAbort = () => showAbortToast(report, resumable, key)
    try {
      // Prefer SDK path: the env-var OPENCODE_SERVER_PASSWORD only exists in the
      // server process, not in the plugin's process, so raw fetch goes unauthenticated.
      const updater = (client as { part?: { update?: (args: Record<string, unknown>) => Promise<{ response?: { ok?: boolean; status?: number } } | undefined> } }).part?.update
      if (typeof updater === "function") {
        const result = await updater({
          sessionID: part.sessionID,
          messageID: part.messageID,
          partID: part.id,
          directory,
          part: updated,
          signal: AbortSignal.timeout(5000),
        })
        if (!result?.response?.ok) throw new Error(`server answered HTTP ${result?.response?.status ?? "?"}`)
        abortReports.delete(key)
        observedErrors.delete(key)
        {
          const childSessionID = (part.state?.metadata as { sessionId?: string } | undefined)?.sessionId
          if (childSessionID) { abortReportsBySession.delete(childSessionID); observedErrorsBySession.delete(childSessionID) }
          if (fallback) {
            // Keep a bounded window for a late real cause to supersede this no-cause patch.
            const timer = setTimeout(() => { clearFallbackPending(key) }, FALLBACK_UPGRADE_MS)
            timer.unref?.()
            fallbackPending.set(key, { part, sessionID: childSessionID, timer })
            if (childSessionID) fallbackPendingBySession.set(childSessionID, key)
            const late = (childSessionID ? abortReportsBySession.get(childSessionID) : undefined) ?? (childSessionID ? observedAbortReportForSession(childSessionID, key) : undefined)
            if (late) await upgradeFallback(key, late)
          }
        }
        if (resumable) await toastAbort()
        return
      }
      const low = (client as { _client?: { patch?: (options: unknown) => Promise<unknown> } })._client
      if (typeof low?.patch === "function") {
        try {
          const result = (await low.patch({
            url: "/session/{sessionID}/message/{messageID}/part/{partID}",
            path: { sessionID: part.sessionID, messageID: part.messageID, partID: part.id },
            body: updated,
            headers: { "Content-Type": "application/json" },
            query: directory ? { directory } : undefined,
            signal: AbortSignal.timeout(5000),
          })) as { error?: unknown; response?: { ok?: boolean } }
          if (result && !result.error && result.response?.ok === true) {
            abortReports.delete(key)
            observedErrors.delete(key)
            const childSessionID = (part.state?.metadata as { sessionId?: string } | undefined)?.sessionId
            if (childSessionID) { abortReportsBySession.delete(childSessionID); observedErrorsBySession.delete(childSessionID) }
            if (fallback) {
              const timer = setTimeout(() => { clearFallbackPending(key) }, FALLBACK_UPGRADE_MS)
              timer.unref?.()
              fallbackPending.set(key, { part, sessionID: childSessionID, timer })
              if (childSessionID) fallbackPendingBySession.set(childSessionID, key)
              const late = (childSessionID ? abortReportsBySession.get(childSessionID) : undefined) ?? (childSessionID ? observedAbortReportForSession(childSessionID, key) : undefined)
              if (late) await upgradeFallback(key, late)
            }
            if (resumable) await toastAbort()
            return
          }
          throw new Error(`low-level patch did not report success: ${String((result as { error?: unknown })?.error ?? "unknown")}`)
        } catch (cause) {
          await log("warn", "agent-pool: authenticated part patch failed", { error: String(cause) })
        }
      }
      const url = new URL(
        `/session/${encodeURIComponent(part.sessionID)}/message/${encodeURIComponent(part.messageID)}/part/${encodeURIComponent(part.id)}`,
        serverUrl,
      )
      if (directory) url.searchParams.set("directory", directory)
      const headers: Record<string, string> = { "Content-Type": "application/json" }
      if (directory) headers["x-opencode-directory"] = directory
      const password = process.env.OPENCODE_SERVER_PASSWORD
      if (password) {
        const username = process.env.OPENCODE_SERVER_USERNAME ?? "opencode"
        headers.Authorization = `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`
      }
      const response = await fetch(url, {
        method: "PATCH",
        headers,
        body: JSON.stringify(updated),
        signal: AbortSignal.timeout(5000),
      })
      if (!response.ok) throw new Error(`${response.status} ${response.statusText}`.trim())
      abortReports.delete(key)
      observedErrors.delete(key)
      const childSessionID = (part.state?.metadata as { sessionId?: string } | undefined)?.sessionId
      if (childSessionID) { abortReportsBySession.delete(childSessionID); observedErrorsBySession.delete(childSessionID) }
      if (fallback) {
        const timer = setTimeout(() => { clearFallbackPending(key) }, FALLBACK_UPGRADE_MS)
        timer.unref?.()
        fallbackPending.set(key, { part, sessionID: childSessionID, timer })
        if (childSessionID) fallbackPendingBySession.set(childSessionID, key)
        const late = (childSessionID ? abortReportsBySession.get(childSessionID) : undefined) ?? (childSessionID ? observedAbortReportForSession(childSessionID, key) : undefined)
        if (late) await upgradeFallback(key, late)
      }
      if (resumable) await toastAbort()
    } catch (cause) {
      clearGuard()
      await log("warn", `could not rewrite cancelled task ${part.callID}: ${cause instanceof Error ? cause.message : String(cause)}`, {
        session: part.sessionID,
        callID: part.callID,
      })
      await toastAbort()
    }
  }

  const upgradeFallback = async (key: string, report: AbortReport) => {
    const pending = fallbackPending.get(key)
    if (!pending) return
    clearFallbackPending(key)
    // Allow the real patch to supersede a fallback no-cause patch within the upgrade window.
    fallbackPatched.delete(key)
    patchedCancelledParts.delete(key)
    await patchCancelledPart(pending.part, key, report, false)
  }

  const noteAbort = async (key: string, report: AbortReport, sessionID?: string) => {
    abortReports.set(key, report)
    if (abortReports.size > 32) {
      const oldest = abortReports.keys().next().value
      if (oldest !== undefined) abortReports.delete(oldest)
    }
    if (sessionID) {
      abortReportsBySession.set(sessionID, { ...report, sessionID })
      if (abortReportsBySession.size > 32) {
        const oldest = abortReportsBySession.keys().next().value
        if (oldest !== undefined) abortReportsBySession.delete(oldest)
      }
    }
    await log("warn", report.message, {
      slot: report.slot,
      model: report.model,
      elapsedMs: report.elapsedMs,
      failure: report.kind,
      released: report.released,
    })
    clearFallbackTimer(key)
    const pending = pendingCancelledParts.get(key)
    if (pending) {
      pendingCancelledParts.delete(key)
      await patchCancelledPart(pending, key, report)
      return
    }
    // Late real cause after a fallback no-cause patch: upgrade within the bounded window.
    if (fallbackPending.has(key)) {
      await upgradeFallback(key, report)
    }
  }

  // How many consecutive failed kills to tolerate before giving the slot back.
  // Holding a claim whose session we cannot kill is right for a few sweeps (the
  // abort may just be racing the server), but not forever: the slot must not be
  // lost to a session we can never reach. The give-up is logged loudly.
  const MAX_ABORT_ATTEMPTS = 3

  // Repeated transient failures on one provider are a provider-wide signal, not
  // N independent model bugs. Bench every slot on that provider under a flat
  // `provider-degraded` window, and log it once rather than once per model.
  const markProviderDegradation = async (log: LogFn, model: string, reason: string) => {
    const provider = pool.providerOf(model)
    const slots = s.slots.length > 0 ? s.slots : pool.FALLBACK_SLOTS
    const already = slots.some(
      (slot) =>
        pool.providerOf(slot.model) === provider && s.cooling.get(slot.model)?.reason === pool.PROVIDER_DEGRADED_REASON,
    )
    const cooled = pool.noteProviderDegradation(s, model, reason)
    if (!already && cooled.length > 0) {
      const until = new Date(Date.now() + pool.PROVIDER_DEGRADED_COOLDOWN_MS).toISOString().slice(11, 19)
      await log("warn", `provider ${provider} degraded; ${cooled.length} slot(s) benched until ${until}Z`, {
        provider,
        reason,
        models: cooled.map((record) => record.model),
      })
    }
  }

  // A usage limit HANGS rather than errors, so the model that wedged this task is
  // very often already cooling for that very limit. Re-striking it here only
  // relabelled a provider quota window as a "hang" and inflated its strike count.
  // Cooling is only for a model we have actually just seen wedge something.
  const coolForHang = async (claim: Claim, log: LogFn) => {
    const now = Date.now()
    const prior = s.cooling.get(claim.m)
    if (prior && prior.until > now) return
    const strike = pool.recordStrike(s, claim.m, "hang", HANG_FALLBACK_MS)
    if (strike) {
      await log("warn", `cooling ${claim.m} for ${Math.round((strike.until - now) / 1000)}s (hang)`)
      await markProviderDegradation(log, claim.m, "hang")
    }
  }

  // The claim this process owns that is running on `sessionID`, if any. A claim
  // is bound to the child session opencode creates for it, so the session id is
  // what ties a limit signal back to the slot that took it.
  const claimFor = (sessionID: string | undefined) => {
    if (!sessionID) return undefined
    for (const [key, claim] of s.own) if (claim.g === sessionID) return { key, claim }
    return undefined
  }

  // The model serving the CALLER session, used to exclude parent/slot protocol
  // pairs that have already failed without benching the slot for other callers.
  // Routing itself stays strict declaration order; provider choice is decided
  // when the pool is built. Returns undefined when the model is not knowable yet
  // (brand-new session, or API unavailable).
  // Claim-first: a pooled session's own claim records the exact model serving it,
  // so the nested-spawn case needs no message read. Only a root (unclaimed)
  // session falls back to reading its last user message.
  const parentModelOf = async (sessionID: string | undefined): Promise<string | undefined> => {
    if (!sessionID) return undefined
    for (const claim of s.own.values()) if (claim.g === sessionID) return claim.m
    try {
      const msgs = await client.session
        .messages({ path: { id: sessionID }, query: { directory } })
        .then(
          (r) =>
            r.data as
              | Array<{ info?: { role?: string; model?: { providerID?: string; modelID?: string } } }>
              | undefined,
        )
        .catch(() => undefined)
      if (!Array.isArray(msgs)) return undefined
      // The most recent user message carries the model the session is running on.
      const userMsgs = msgs.filter((m) => m?.info?.role === "user")
      const modelInfo = userMsgs[userMsgs.length - 1]?.info?.model
      if (!modelInfo?.providerID) return undefined
      return modelInfo.modelID ? `${modelInfo.providerID}/${modelInfo.modelID}` : modelInfo.providerID
    } catch (error) {
      reportDebug("agent-pool.parent-model", "could not read the parent session's model; leaving it unknown", { error })
      return undefined
    }
  }

  // A parent model that cannot replay its reasoning history onto a slot model
  // (cross-protocol) must stop being routed to that pair, or it re-picks the same
  // failing slot forever. This is not a bench: the slot stays usable for other
  // parents. Capped so a long-lived process cannot grow it without bound.
  const recordCrossPair = (parentModel: string | undefined, slotModel: string | undefined) => {
    if (!parentModel || !slotModel) return
    let set = s.crossPairs.get(parentModel)
    if (!set) {
      set = new Set<string>()
      s.crossPairs.set(parentModel, set)
    }
    set.add(slotModel)
    if (s.crossPairs.size > 100) {
      const oldest = s.crossPairs.keys().next().value
      if (oldest !== undefined) s.crossPairs.delete(oldest)
    }
  }

  type PooledSession = { agent: string; slot: number; model: string; parentID: string }
  // Identify a pooled child session that has no local claim (e.g. created before
  // a plugin reload or whose session.created binding was missed). Uses the
  // opencode session API to inspect parentage and the user message's agent/model.
  const identifyPooledSession = async (sessionID: string): Promise<PooledSession | undefined> => {
    try {
      const info = await client.session
        .get({ path: { id: sessionID }, query: { directory } })
        .then((r) => r.data as { parentID?: string } | undefined)
        .catch(() => undefined)
      if (!info?.parentID) return undefined // root/user session: leave alone
      const parentID = info.parentID
      const msgs = await client.session
        .messages({ path: { id: sessionID }, query: { directory } })
        .then(
          (r) =>
            r.data as
              | Array<{ info?: { role?: string; agent?: string; model?: { providerID?: string; modelID?: string } } }>
              | undefined,
        )
        .catch(() => undefined)
      if (!Array.isArray(msgs)) return undefined
      // The latest user message is the current agent/model; a resumed child's
      // earlier messages may still name the slot it was originally routed to.
      const userMsgs = msgs.filter((m) => m?.info?.role === "user")
      const userMsg = userMsgs[userMsgs.length - 1]
      if (!userMsg?.info) return undefined
      const agent = userMsg.info.agent
      if (typeof agent !== "string") return undefined
      const modelInfo = userMsg.info.model
      const userModel = modelInfo?.providerID && modelInfo?.modelID ? `${modelInfo.providerID}/${modelInfo.modelID}` : undefined

      // Determine if this is a pooled variant/base we care about. Once the slot
      // table is known, only a variant the pool actually offers is accepted; a
      // hand-named variant or base counts only while the table is still empty.
      if (s.known.size > 0 && !s.known.has(agent)) return undefined
      if (s.known.size === 0 && pool.manualVariant(agent) === undefined && !(pool.BASES.includes(agent) && userModel)) {
        return undefined
      }

      const slots = s.slots.length > 0 ? s.slots : pool.FALLBACK_SLOTS
      if (!slots || slots.length === 0) return undefined

      let slot: (typeof slots)[number] | undefined
      const legacyVariantBase = pool.manualVariant(agent)
      if (legacyVariantBase) {
        const idx = Number(agent.slice(agent.lastIndexOf("-") + 1))
        if (!Number.isFinite(idx)) return undefined
        slot = slots.find((sl) => sl.index === idx)
      } else if (pool.BASES.includes(agent) && userModel) {
        slot = slots.find((sl) => sl.model === userModel)
      }
      if (!slot) return undefined
      return { agent, slot: slot.index, model: slot.model, parentID }
    } catch (error) {
      reportDebug("agent-pool.identify-pooled-session", "could not inspect a session to identify a pooled child; leaving it alone", { error })
      return undefined
    }
  }

  // A usage limit HANGS rather than failing: opencode keeps retrying the same
  // refused model, so the claim it is holding never comes back and the reaper
  // would only condemn it after STUCK_MIN_AGE_MS of age -- minutes the caller
  // spends waiting on a provider that has already said no. When the limit signal
  // names the session a claim is running on, abort that session at once: control
  // returns to the caller and the next spawn routes to a slot that answers, in
  // seconds instead of minutes. Scoped to the claim that owns the session so an
  // unrelated session's error never kills someone else's work.
  const failOver = async (
    sessionID: string | undefined,
    model: string,
    reason: string,
    opts?: { stated?: number; cool?: boolean; rawText?: string },
  ) => {
    if (abortKind(reason) === "rate-limit") metrics.limitFailovers++
    const entry = claimFor(sessionID)
    if (entry) {
      // Owned-claim path: abort the session the limit names and release the claim
      // so the caller can re-route now. A failed abort holds the claim for retry.
      const { key, claim } = entry
      const kill = await abortSession(sessionID)
      if (kill.ok) {
        pool.release(s, key)
        const elapsedMs = Date.now() - claim.t
        const kind = abortKind(reason)
        await noteAbort(key, {
          slot: claim.k,
          model: claim.m,
          elapsedMs,
          kind,
          released: true,
          message: `slot ${claim.k} ${claim.m} — ${abortLabel(kind, elapsedMs)}; claim released`,
        }, sessionID)
        await log(
          "warn",
          `limit (${reason}) on ${model}; aborted in-flight ${claim.v} session ${sessionID} to fail over now`,
          { base: claim.v, model: claim.m, slot: claim.k, session: sessionID, aborted: true, reason },
        )
        return
      }
      await log(
        "warn",
        `limit (${reason}) on ${model}; abort failed (${kill.why}); claim on slot ${claim.k} held for retry`,
        { base: claim.v, model: claim.m, slot: claim.k, session: sessionID, aborted: false, reason },
      )
      return
    }
    if (!entry) {
      // No-claim path: a resumed (or missed-bind) child has no pool claim, but it
      // may still be a pooled session we can identify. Record a real abort cause
      // under the parent/call key so the cancelled task part carries the reason
      // instead of falling back to "cancelled without recorded cause".
      if (sessionID) {
        const pooled = await identifyPooledSession(sessionID)
        if (pooled) {
          // The model the error actually named wins over the one reconstructed
          // from the session history: a resumed child that was re-routed still
          // carries its original model in the user message, so deriving from
          // history here cooled the wrong model and filed the abort under a key
          // the cancelled task part never looks up.
          const namedModel = typeof model === "string" && model.includes("/") && !model.startsWith("?") ? model : undefined
          const targetModel = namedModel ?? pooled.model
          const targetSlot = s.slots.find((sl) => sl.model === targetModel)?.index ?? pooled.slot
          if (opts?.cool !== false) pool.recordStrike(s, targetModel, reason, opts?.stated, undefined, undefined, opts?.rawText)
          const kill = await abortSession(sessionID)
          const key = [...spawns.keys()].find((k) => k.startsWith(`${pooled.parentID}:`) && spawns.get(k)?.model === targetModel)
            ?? [...s.own.entries()].find(([, c]) => c.s === pooled.parentID && c.m === targetModel && !c.g)?.[0]
          const spawn = key ? spawns.get(key) : undefined
          const elapsedMs = spawn ? Date.now() - spawn.t : 0
          const kind = abortKind(reason)
          const report: AbortReport = {
            slot: spawn?.slot ?? targetSlot,
            model: targetModel,
            elapsedMs,
            kind,
            released: true,
            message: `slot ${spawn?.slot ?? targetSlot} ${targetModel} — ${abortLabel(kind, elapsedMs)}; claim released (no claim; resumed child)`,
          }
          if (key) {
            noteObservedError(key, kind, `${reason} (no claim; resumed child ${sessionID})`, sessionID)
            await noteAbort(key, report, sessionID)
          } else {
            // No derivable key: store by child session so the cancelled part can still
            // resolve the real cause (and upgrade a fallback) when it arrives.
            noteObservedError(`session:${sessionID}`, kind, `${reason} (no claim; resumed child ${sessionID})`, sessionID)
            abortReportsBySession.set(sessionID, { ...report, sessionID })
            if (abortReportsBySession.size > 32) {
              const oldest = abortReportsBySession.keys().next().value
              if (oldest !== undefined) abortReportsBySession.delete(oldest)
            }
            const pendingKey = fallbackPendingBySession.get(sessionID)
            if (pendingKey) await upgradeFallback(pendingKey, report)
          }
          await log(
            "warn",
            `limit (${reason}) on ${targetModel}; aborted pooled ${pooled.agent} session ${sessionID} (slot ${targetSlot}) to fail over now`,
            { base: pooled.agent, model: targetModel, slot: targetSlot, session: sessionID, aborted: kill.ok, reason, claim: false },
          )
          return
        }
      }
      // A fallback no-cause patch may already be on screen for this child
      // session (the claim was released when that patch was applied). A late
      // cause named by sessionID/model is still real evidence — upgrade the
      // cancelled part instead of dropping it as an unowned session.
      if (sessionID) {
        const pendingKey = fallbackPendingBySession.get(sessionID)
        if (pendingKey) {
          const kind = abortKind(reason)
          const targetSlot = s.slots.find((sl) => sl.model === model)?.index ?? 0
          const report: AbortReport = {
            slot: targetSlot,
            model,
            elapsedMs: 0,
            kind,
            released: true,
            message: `slot ${targetSlot} ${model} — ${abortLabel(kind, 0)}; claim released (no claim; late cause)`,
          }
          abortReportsBySession.set(sessionID, { ...report, sessionID })
          if (abortReportsBySession.size > 32) {
            const oldest = abortReportsBySession.keys().next().value
            if (oldest !== undefined) abortReportsBySession.delete(oldest)
          }
          await upgradeFallback(pendingKey, report)
          await log(
            "warn",
            `late limit (${reason}) on ${model} for cancelled session ${sessionID}; upgraded the no-cause receipt`,
            { model, slot: targetSlot, session: sessionID, reason, upgraded: true },
          )
          return
        }
      }
      // A limit on a session the pool never bound is not ours to kill: the
      // plugin sees every session in the process, including the user's own and
      // other processes'. A child is bound at session.created, before any
      // request, so a pool-routed session always has a claim. Log the rest so a
      // stall stays visible instead of silent.
      await log("warn", `limit (${reason}) on ${model} for session ${sessionID ?? "?"}, which has no pool claim; nothing aborted`)
      return
    }
  }

  // Trigger 2: a model that keeps failing with short cooldowns is quarantined
  // for the cycle. The refresh script is the only clearer (it deletes the file
  // after a retry probe answers), so snapshot()'s rebuild re-admits it then.
  const manageQuarantine = async () => {
    pool.readLimits(s)
    const streakMap = pool.readFailureStreaks(s)
    const poolModels = new Set(
      (s.slots.length > 0 ? s.slots : pool.FALLBACK_SLOTS).filter((slot) => !slot.lastResort).map((slot) => slot.model),
    )
    const now = Date.now()
    for (const model of new Set([...s.strikes.keys(), ...streakMap.keys()])) {
      if (!poolModels.has(model) || s.quarantine.has(model)) continue
      const strike = s.strikes.get(model)
      const streak = streakMap.get(model)
      // The durable streak survives a probe/preflight re-admission that wipes
      // `limit.<model>.json`; a model that keeps failing real work must still
      // reach quarantine instead of restarting at strike 1 forever.
      const count = Math.max(strike?.strikes ?? 0, streak?.count ?? 0)
      const last = Math.max(strike?.last ?? 0, streak?.last ?? 0)
      if (count < pool.QUARANTINE_STRIKES || now - last >= pool.STRIKE_DECAY_MS) continue
      const rec = { at: now, strikes: count, reason: strike?.reason || "repeated failure" }
      pool.writeQuarantine(s, model, rec)
      s.quarantine.set(model, { model, ...rec })
      await log("warn", `quarantined ${model} until the next refresh (${count} failures within 30m)`)
    }
  }

  const reapStuck = async () => {
    if (s.reaping) return
    s.reaping = true
    s.lastSweep = Date.now()
    try {
      // Bound the per-session maps even when nothing is spawning: activity is
      // written on every message event and children on every session.created, so
      // an idle-looking server can still be accumulating both. See pool.pruneSessions.
      pool.pruneSessions(s)
      // Housekeeping for the SHARED directory, on its own much slower clock. This
      // is the only cleanup that happens without a spawn, so it is what keeps a
      // dead process's claims file and lapsed cooldowns from outliving an idle
      // night. Runs before the `stuck.length === 0` return below, or a machine
      // with nothing stuck would never sweep at all.
      sweepDirIfDue()
      await manageQuarantine()
      const stuck = pool.findStuck(s)
      if (stuck.length === 0) return
      const released: string[] = []
      for (const { key, claim, reason } of stuck) {
        // A child that bound late (or whose session.created raced the claim) has no
        // target yet; bind it now so the abort has something to aim at.
        if (!claim.g) pool.backfillChild(s, claim)
        const idle = pool.idleFor(s, claim, Date.now())
        // Infinity means "never bound to a child session", which is not evidence of
        // a hang -- reporting it as silence is what produced "Infinitys of silence".
        const since = Number.isFinite(idle) ? `${Math.round(idle / 1000)}s of silence` : "no child session ever bound"
        const age = Math.round((Date.now() - claim.t) / 1000)

        if (claim.g) {
          const kill = await abortSession(claim.g)
          reaperKeys.add(key)
          if (reaperKeys.size > 64) {
            const oldest = reaperKeys.values().next().value
            if (oldest !== undefined) reaperKeys.delete(oldest)
          }
          if (kill.ok) {
            released.push(key)
            s.reaped++
            // Two faults, two words. The ceiling fires on a task that was never
            // silent -- it kept trickling output for half an hour -- so reporting
            // "with 3s of silence" there would state the opposite of the truth, and
            // an operator greps these lines to find out why a task was killed.
            const noProgress = Math.round(pool.progressFor(s, claim, Date.now()) / 1000)
            await log(
              "warn",
              reason === "overran"
                ? `overran ${claim.v} on ${claim.m} after ${age}s; aborted session ${claim.g}`
                : reason === "stalled"
                  ? `stalled ${claim.v} on ${claim.m} after ${age}s with no meaningful progress for ${noProgress}s; aborted session ${claim.g}`
                  : `hung ${claim.v} on ${claim.m} after ${age}s with ${since}; aborted session ${claim.g}`,
              { base: claim.v, model: claim.m, slot: claim.k, session: claim.g, aborted: true },
            )
            const elapsedMs = Date.now() - claim.t
            await noteAbort(key, {
              slot: claim.k,
              model: claim.m,
              elapsedMs,
              kind: "no-answer",
              released: true,
              message: `slot ${claim.k} ${claim.m} — ${
                reason === "overran"
                  ? `overran after ${Math.max(1, Math.round(elapsedMs / 1000))}s`
                  : reason === "stalled"
                    ? `stalled after ${Math.max(1, Math.round(elapsedMs / 1000))}s (no meaningful progress for ${noProgress}s)`
                    : abortLabel("no-answer", elapsedMs)
              }; claim released`,
            })
            await coolForHang(claim, log)
            continue
          }
          // The session is still running. Freeing the claim here is what orphans it:
          // the key is gone, so no later sweep can retry, and the pool hands the slot
          // out while the zombie keeps streaming. Hold the claim and try again.
          claim.n = (claim.n ?? 0) + 1
          if (claim.n < MAX_ABORT_ATTEMPTS) {
            await log(
              "warn",
              `could not abort ${reason} ${claim.v} session ${claim.g} on ${claim.m} (${kill.why}); claim held, retry ${claim.n}/${MAX_ABORT_ATTEMPTS}`,
              { base: claim.v, model: claim.m, slot: claim.k, session: claim.g, aborted: false },
            )
            continue
          }
          released.push(key)
          s.reaped++
          await log(
            "error",
            `GIVING UP on ${reason} ${claim.v} session ${claim.g} on ${claim.m}: ${kill.why} after ${claim.n} attempts. The claim is released but the session is still running and must be killed by hand.`,
            { base: claim.v, model: claim.m, slot: claim.k, session: claim.g, aborted: false },
          )
          continue
        }

        // Never bound: there is no session to abort and no evidence of a hang, so the
        // slot goes back but the model is NOT cooled -- an unbindable claim says
        // nothing about the provider being responsible.
        released.push(key)
        s.reaped++
        await log("warn", `released unbound ${claim.v} claim on ${claim.m} after ${age}s (${since}); model not cooled`, {
          base: claim.v,
          model: claim.m,
          slot: claim.k,
          aborted: false,
        })
      }
      if (released.length > 0) pool.releaseStuck(s, released)
    } catch (error) {
      await log("error", `reaper failed: ${String(error)}`)
    } finally {
      s.reaping = false
    }
  }

  // The reaper must not depend on new work arriving: a task that hangs while the
  // session is otherwise idle would otherwise hold its slot until the TTL. It
  // also runs once at startup so a task left hanging by a previous process is
  // cleaned up rather than waiting a full interval.
  pool.refreshCatalog(s, serverUrl)
  const reapMs = opts.reapMs ?? REAP_INTERVAL_MS
  void reapStuck()
  const timer = setInterval(() => void reapStuck(), reapMs)
  timer.unref?.()
  void log(
    "info",
    `reaper armed: every ${Math.round(reapMs / 1000)}s, aborts a claim older than ${Math.round(pool.STUCK_MIN_AGE_MS / 60000)}m whose target has been silent ${Math.round(pool.STUCK_IDLE_MS / 60000)}m, a claim with no meaningful progress for ${Math.round(pool.STALL_PROGRESS_MS / 60000)}m, or any claim past the ${Math.round(pool.MAX_CLAIM_AGE_MS / 60000)}m ceiling however chatty`,
  )

  // ---------------------------------------------------------------------------
  // Cooldown probing (src/lib/probe.ts)
  // ---------------------------------------------------------------------------
  //
  // It lives here rather than in a fourth hook factory because a probe is not
  // self-contained: the event hook above must be able to recognise a probe's
  // failure and refuse to count it as new evidence, the cartographer's idle trigger
  // must be able to skip a probe session, and both read the same `s` this factory
  // already holds. A separate factory would have to publish its probe sessions into
  // that state to be heard at all, which is the same coupling with more indirection.
  //
  // The timer is armed only while something is actually cooling — probeCooling
  // returns immediately when it is not — so the common case costs one timestamp
  // comparison every fifteen minutes and no request at all.
  const EMPTY_REPORT: probe.ProbeReport = { outcomes: [], cleared: [], kept: [], missing: [], changed: false }

  // The `agent-pool: ` prefix belongs to whoever presents this — pool_status and this
  // tool share it — so it is added there and not baked into the summary.
  const reportTitle = (report: probe.ProbeReport) => {
    if (report.outcomes.length === 0) return "nothing cooling to probe"
    const parts = [`probed ${report.outcomes.length} model(s)`, `re-admitted ${report.cleared.length}`]
    if (report.missing.length > 0) parts.push(`benched ${report.missing.length} missing`)
    const authBenched = report.outcomes.filter((outcome) => outcome.reason === pool.AUTH_FAILURE_REASON).length
    if (authBenched > 0) parts.push(`benched ${authBenched} auth-failed`)
    return parts.join(", ")
  }

  const resetMessage = (models: string[]) =>
    models.length === 1
      ? `${models[0]} is available again — the rate limit has reset.`
      : `${models.length} slots are available again — their rate limits have reset: ${models.join(", ")}.`

  const overloadMessage = (models: string[]) =>
    models.length === 1
      ? `${models[0]} is available again — the overload has cleared.`
      : `${models.length} slots are available again — the overload has cleared: ${models.join(", ")}.`

  const announceReady = async (cause: pool.StrikeCause, models: string[]) => {
    // A slot can opt out (notify:off); filter before claiming so a silenced
    // slot does not consume the cross-process claim.
    const wanted = models.filter((model) => !s.quarantine.has(model) && pool.announcesReset(s.slots, model, s.notifyPolicy))
    // Several opencode processes share one pool; only the first claim speaks.
    const fresh = wanted.filter((model) => claimDesktopNotice(model))
    if (fresh.length === 0) return
    const title = cause === "quota" ? "LaCode: rate limit reset" : "LaCode: overload cleared"
    const message = cause === "quota" ? resetMessage(fresh) : overloadMessage(fresh)
    // Tests may inject their own delivery seam; production keeps pool
    // availability notices as in-opencode popups only (never OS desktop push).
    if (opts.notify) {
      try {
        const delivered = opts.notify(title, message)
        if (delivered === false) {
          await log("error", "Pool notification not delivered: " + title + ": " + message, { models: fresh, cause })
          await showErrorToast("Pool notification not delivered", title + ": " + message)
        }
      } catch (error) {
        await log("error", "Pool notification failed: " + title + ": " + String(error), { models: fresh, cause, error: String(error) })
        await showErrorToast("Pool notification failed", String(error))
      }
      return
    }
    try {
      const args: Record<string, unknown> = {
        body: { title, message, variant: "info", duration: 8000 },
      }
      if (directory) args.query = { directory }
      await client.tui?.showToast?.(args)
    } catch (error) {
      await log("error", "Pool notification toast failed: " + title + ": " + String(error), { models: fresh, cause, error: String(error) })
    }
  }

  /**
   * Surface a change the user would otherwise never learn about.
   *
   * A silent pass is the common case and stays silent — a toast every fifteen
   * minutes saying "nothing happened" is how a useful notification gets ignored. The
   * toast is best-effort: there is no TUI on a server-only run, and a prober that
   * cannot report is still a prober.
   */
  const announce = async (report: probe.ProbeReport) => {
    if (!report.changed) return
    const message =
      report.cleared.length > 0
        ? `Re-admitted ${report.cleared.join(", ")} — they answer again.`
        : report.missing.length > 0
          ? `Benched ${report.missing.join(", ")} — the provider does not serve them.`
          : `${report.kept.length} cooling model(s) re-checked, still limited.`
    await log("info", `pool probe: ${message}`, { cleared: report.cleared, kept: report.kept })
    try {
      await client.tui?.showToast?.({
        body: { title: "pool recheck", message, variant: report.cleared.length > 0 ? "success" : "info", duration: 8000 },
      })
    } catch {
      /* no TUI attached; the log line above is the record */
    }
  }

  const probeMs = opts.probeMs ?? PROBE_INTERVAL_MS
  const idleGateMs = opts.idleGateMs ?? PROBE_IDLE_GATE_MS
  const probeStampPath = join(s.dir, "probe-stamp.json")

  /** Newest activity for a non-probe session. A probe session must not keep the
   * gate open, or the probe would feed itself. */
  const lastUserActivity = (): number => pool.lastUserActivity(s.activity, (sessionID) => pool.isProbe(s, sessionID))

  const runProbe = async (models?: string[], options: { force?: boolean } = {}): Promise<probe.ProbeReport> => {
    // One probe pass per window across every opencode process sharing this pool.
    // Survival mode tightens the cadence to 5 minutes so recovery is noticed fast.
    const effectiveProbeMs = s.survival ? Math.min(probeMs > 0 ? probeMs : PROBE_INTERVAL_MS, pool.SURVIVAL_PROBE_MS) : probeMs > 0 ? probeMs : PROBE_INTERVAL_MS
    const stampWindow = Math.min(effectiveProbeMs, idleGateMs > 0 ? idleGateMs : PROBE_INTERVAL_MS)
    if (!options.force) {
      try {
        const stamp = JSON.parse(readFileSync(probeStampPath, "utf8")) as { at?: number }
        if (Date.now() - Number(stamp?.at ?? 0) < stampWindow) return EMPTY_REPORT
      } catch (error) {
        /* no stamp yet; this is the first pass */
        reportDebug("agent-pool.probe-stamp-read", "no usable probe stamp; treating this as the first pass", { error })
      }
    }
    let report = EMPTY_REPORT
    // Paid last-resort probes are real requests that cost money, so they join
    // the automatic cooldown pass only while the paid tier is enabled
    // (paidReserve > 0), budget headroom exists, and no free/standby slot is
    // routable (the same exhaustion condition that gates paid routing). With the
    // tier disabled the reserve slots stay out of the automatic pass so a disabled
    // tier spends nothing; an explicit `models` recheck still asks about them.
    let probeModels = models
    if (!probeModels) {
      const reserveSlots = s.slots.filter((slot) => slot.lastResort)
      const reserve = new Set(reserveSlots.map((slot) => slot.model))
      if (reserve.size > 0) {
        let cooling: string[] = []
        try {
          cooling = [...pool.readLimits(s).keys()]
        } catch (error) {
          reportDebug("agent-pool.cooling-read", "could not read cooling limits; probing no models automatically", { error })
          cooling = []
        }
        const coolingPaid = cooling.filter((model) => reserve.has(model))
        const coolingFree = cooling.filter((model) => !reserve.has(model))
        let includePaid = false
        if (coolingPaid.length > 0 && paidCentsPerSlot > 0) {
          const paidBudget = pool.paidBudgetCents(paidCentsPerSlot, reserveSlots.length)
          const paidSpent = pool.readPaidSpend(s).cents
          const paidSlotIndexes = new Set(reserveSlots.map((slot) => slot.index))
          const snap = pool.snapshot(s)
          const inFlightPaid = [...snap.own.values(), ...snap.siblings.flatMap((sib) => sib.claims)].filter((claim) =>
            paidSlotIndexes.has(claim.k),
          ).length
          const headroom = paidSpent + inFlightPaid * paidCentsPerSlot < paidBudget
          // Same exhaustion condition as paid routing: reserve is used only when no
          // free/standby slot is routable.
          const exhausted = pool.routingSlots(s, snap).usable.length === 0
          includePaid = headroom && exhausted
        }
        probeModels = coolingPaid.length > 0 && !includePaid ? coolingFree : cooling
        if (probeModels.length === 0) return EMPTY_REPORT
      }
    }
    const lock = acquireProbeLock(s.dir)
    if (!lock.acquired) return EMPTY_REPORT
    try {
      report = await probe.probeCooling(client as probe.ProbeClient, { state: s, directory, models: probeModels })
    } catch (error) {
      await log("error", `pool probe failed: ${String(error)}`)
      return EMPTY_REPORT
    } finally {
      lock.release()
    }
    try {
      writeFileSync(probeStampPath, JSON.stringify({ at: Date.now() }))
    } catch (error) {
      /* best effort; a missing stamp only costs a redundant pass */
      reportDebug("agent-pool.probe-stamp-write", "could not write the probe stamp; a redundant pass may follow", { error })
    }
    await announce(report)
    return report
  }

  const probeTimer =
    probeMs > 0
      ? setInterval(() => {
          // Idle hosts have nothing to re-check; recovery is caught on the next
          // session's first event (see the event hook).
          if (!pool.probeGateAllows(idleGateMs, lastUserActivity())) return
          void runProbe()
        }, probeMs)
      : undefined
  probeTimer?.unref?.()
  void log(
    "info",
    probeMs > 0
      ? `cooldown probe armed: every ${Math.round(probeMs / 60000)}m while a session was active in the last ${Math.round(idleGateMs / 60000)}m, checks the models that are cooling by using them (one request each, one at a time); 0 to disable`
      : "cooldown probe disabled (probeMs: 0)",
  )

  // A cooldown's `until` passing needs no probe: readLimits drops the model from
  // the cooling map on the next look, and routing uses it again. Watch that
  // transition so a slot the user is waiting for says so.
  const expiryMs = opts.expiryMs ?? EXPIRY_INTERVAL_MS
  let coolingSeen = new Map<string, { reason?: string; until: number; cause?: pool.StrikeCause }>()
  try {
    for (const [model, strike] of pool.readLimits(s)) coolingSeen.set(model, { reason: strike.reason, until: strike.until, cause: strike.cause })
  } catch (error) {
    /* no state dir yet; the first tick will populate it */
    reportDebug("agent-pool.expiry-baseline", "could not read cooling limits for the expiry watcher; the first tick will populate it", { error })
  }
  const expiryTimer =
    expiryMs > 0
      ? setInterval(() => {
          // A probe clears cooldowns itself; the watcher ignores a cooldown that vanished before its own `until`, so do not race it.
          if (s.probing) return
          const now = Date.now()
          let current: ReturnType<typeof pool.readLimits>
          try {
            current = pool.readLimits(s)
          } catch (error) {
            reportDebug("agent-pool.expiry-tick", "could not read cooling limits on the expiry tick; skipping this tick", { error })
            return
          }
          const still = new Set<string>()
          for (const [model] of current) still.add(model)
          const backQuota: string[] = []
          const backOverload: string[] = []
          for (const [model, seen] of coolingSeen) {
            if (still.has(model)) continue
            // Only a quota or overload window is a reset. Auth, missing-model and
            // outage windows are not, and time does not fix them.
            const cause = seen.cause ?? pool.strikeCause(seen.reason ?? "")
            if (cause === "other") continue
            if (now < seen.until) continue // vanished before its own until = early re-admission, NOT a reset
            if (!pool.providerReady(s, model)) continue
            if (cause === "quota") backQuota.push(model)
            else backOverload.push(model)
          }
          coolingSeen = new Map<string, { reason?: string; until: number; cause?: pool.StrikeCause }>()
          for (const [model, strike] of current) coolingSeen.set(model, { reason: strike.reason, until: strike.until, cause: strike.cause })
          if (backQuota.length > 0) {
            void log("info", `pool: ${resetMessage(backQuota)}`, { cleared: backQuota })
            void announceReady("quota", backQuota)
          }
          if (backOverload.length > 0) {
            void log("info", `pool: ${overloadMessage(backOverload)}`, { cleared: backOverload })
            void announceReady("overload", backOverload)
          }
        }, expiryMs)
      : undefined
  expiryTimer?.unref?.()

  // Survival monitor: when fewer than 40% of free slots are usable, switch on
  // recovery mode (5m probe cadence, 1h quarantine TTL, provider-diverse
  // overflow) and emit one structured transition event plus an hourly metrics
  // gauge. Logging only on transitions keeps this quiet in normal operation.
  let survivalActive = false
  let lastMetricsLogAt = Date.now()
  const survivalCheck = () => {
    try {
      const snap = pool.snapshot(s)
      const usability = pool.poolUsability(s, snap)
      const active = usability.total > 0 && usability.ratio < pool.SURVIVAL_USABLE_RATIO
      if (active !== survivalActive) {
        survivalActive = active
        s.survival = active
        void log(
          active ? "warn" : "info",
          active
            ? `pool survival mode engaged: ${usability.usable}/${usability.total} free slot(s) usable`
            : `pool survival mode eased: ${usability.usable}/${usability.total} free slot(s) usable`,
          { usable: usability.usable, total: usability.total, ratio: Number(usability.ratio.toFixed(3)) },
        )
      }
      if (active && probeMs > 0 && !s.probing && Date.now() - (s.lastProbe ?? 0) >= pool.SURVIVAL_PROBE_MS) {
        if (pool.probeGateAllows(idleGateMs, lastUserActivity())) void runProbe()
      }
      if (Date.now() - lastMetricsLogAt >= 60 * 60 * 1000) {
        lastMetricsLogAt = Date.now()
        void log("info", `pool metrics hourly: usable ${usability.usable}/${usability.total}`, {
          usable: usability.usable,
          total: usability.total,
          ratio: Number(usability.ratio.toFixed(3)),
          ...metrics,
        })
      }
    } catch (error) {
      reportDebug("agent-pool.survival-tick", "survival monitor tick failed; skipping", { error })
    }
  }
  const survivalTimer = setInterval(survivalCheck, 60_000)
  survivalTimer?.unref?.()

  const refreshStatusTimer =
    refreshStatusMs > 0
      ? setInterval(() => {
          void pollRefreshStatus(false)
        }, refreshStatusMs)
      : undefined
  refreshStatusTimer?.unref?.()

  // The config object opencode handed us. It is retained because the variant
  // agents' models are written HERE, not read from `s.slots` at spawn time -- so
  // a slot-table reload must re-run this binding against the same object.
  let liveConfig: Parameters<NonNullable<Hooks["config"]>>[0] | undefined
  // The variant count that existed when THIS process loaded its config. A slot
  // added by a later pool-file reload cannot be registered with opencode's agent
  // registry, so routing to it fails with "Agent not found". Cap routing to the
  // registered variants and tell the operator a restart is required to grow.
  let injectedSlotCount: number | undefined

  // Tracks the model this plugin last bound per agent so reloads don't warn about our own bindings.
  const boundAgentModels = new Map<string, string>()

  /**
   * Write the resolved slot table into the variant agents and provider
   * whitelists.
   *
   * Idempotent on purpose: `def.model` is overwritten, a whitelist append is
   * guarded, and `s.known` is replaced rather than merged. That is what makes it
   * safe to run again from the watcher when the pool changes.
   */
  const bind = async (cfg: Parameters<NonNullable<Hooks["config"]>>[0]) => {
    const slots = pool.ensureSlots(s, (m) => void warnOnce(m))
    const agents = cfg.agent as Record<string, { model?: string; [k: string]: unknown }> | undefined
    const providers = cfg.provider as Record<string, { whitelist?: string[]; options?: { apiKey?: unknown } }> | undefined
    const configCreds = new Set<string>()
    for (const [id, entry] of Object.entries(providers ?? {})) {
      const options = (entry as { options?: { apiKey?: unknown } }).options
      if (typeof options?.apiKey === "string" && options.apiKey.trim() !== "") configCreds.add(id)
    }
    s.configCreds = configCreds
    if (pool.isDefaultPoolOrigin(s.origin) && providers && typeof providers === "object" && !Array.isArray(providers)) {
      const configured = Object.keys(providers)
      if (configured.length > 0) {
        const slotProviders: string[] = []
        for (const slot of slots) {
          const provider = pool.providerOf(slot.model)
          if (!slotProviders.includes(provider)) slotProviders.push(provider)
        }
        if (!slotProviders.some((provider) => configured.includes(provider))) {
          await warnOnce(
            `the bundled pool (${s.origin}) targets ${slotProviders.join(", ")}, but opencode has ${configured.join(", ")} configured; add your own slots to ${pool.USER_MODELS_TXT} (one "provider/model-id [weight]" per line) or set the "models" plugin option`,
          )
        }
      }
    }
    const known = new Set<string>()
    for (const [name, def] of Object.entries(cfg.agent ?? {})) if (def?.model) s.models.set(name, def.model)

    if (injectedSlotCount === undefined) {
      let max = 0
      for (const name of Object.keys(agents ?? {})) {
        const match = /^(?:explore|implement|context)-(\d+)$/.exec(name)
        if (match) max = Math.max(max, Number(match[1]))
      }
      injectedSlotCount = max
    }
    // A grown table is not routable this process: the agent variant does not
    // exist in opencode's registry. Keep only the slots this process registered.
    const routableSlots = injectedSlotCount > 0 ? slots.slice(0, injectedSlotCount) : slots
    if (routableSlots.length < slots.length) {
      await warnOnce(
        `${slots.length - routableSlots.length} slot(s) were added after startup and are not routable until opencode restarts`,
      )
    }
    s.routableSlotCount = routableSlots.length
    s.slots = slots

    for (const slot of routableSlots) {
      // The variant agents carry no model of their own -- neither in the
      // injected agent set nor in the author's opencode.jsonc. It is written
      // here from the resolved preset, so the preset is the only place a pool
      // model is ever written down. A model already present on a variant is a
      // stale leftover and is reported, not obeyed.
      for (const base of pool.BASES) {
        const name = pool.agentFor(base, slot.index)
        let def = agents?.[name]
        if (!def) {
          // A pool that grows at runtime has a slot with no injected variant yet.
          // Declare it here from the base definition rather than warning: the
          // slot count is open, so a reload may legitimately add slot N > the
          // count present when the plugin started.
          const baseDef = agents?.[base]
          if (!agents || !baseDef) {
            await warnOnce(`variant ${name} is missing from the config; spawns of ${base} that route to slot ${slot.index} would fail`)
            continue
          }
          const created: { model?: string; [k: string]: unknown } = {
            ...baseDef,
            description:
              `Hidden pool slot ${slot.index} for ${base}. Its model is set by the pool at config time. Spawn '${base}' and let the pool route.`,
            hidden: true,
            mode: "primary",
          }
          delete created.model
          agents[name] = created
          def = created
          await log("info", `declared variant ${name} for slot ${slot.index} (table grew after startup)`)
          // New variant will be bound to the pool slot below; remember nothing as user-hardcoded.
        }
        if (def.model && def.model !== slot.model && boundAgentModels.get(name) !== def.model) {
          await warnOnce(`${name} still hard-codes ${def.model}; the resolved pool preset wins (${slot.model}). Delete the line to keep one source of truth.`)
        }
        def.model = slot.model
        boundAgentModels.set(name, slot.model)
        known.add(name)
        s.models.set(name, slot.model)
      }

      // A provider whitelist is an ALLOWLIST: opencode deletes every model a
      // provider offers that the list does not name. So a whitelist the user
      // wrote really is a restriction, and a slot whose model is missing from
      // it silently resolves to no model at all -- append it rather than making
      // the user edit a second file. An ABSENT whitelist already allows
      // everything, and creating one here would delete every model of theirs the
      // pool does not name, so an absent list stays absent.
      // Split on the first slash only: some providers (openrouter) put a vendor
      // segment in the model id itself, e.g. openrouter/nvidia/nemotron-3-ultra:free.
      const slash = slot.model.indexOf("/")
      const provider = slot.model.slice(0, slash)
      const id = slot.model.slice(slash + 1)
      const entry = providers?.[provider]
      if (!pool.providerReady(s, slot.model)) {
        await warnOnce(
          `provider ${provider} is not connected in opencode; slot ${slot.index} (${slot.model}) is excluded from routing until it is authenticated (run \`opencode auth login ${provider}\` or remove the line)`,
        )
      }
      if (!entry) {
        await warnOnce(`provider ${provider} is not configured in opencode.jsonc; slot ${slot.index} (${slot.model}) cannot resolve`)
        continue
      }
      const list = entry.whitelist
      if (list && !list.includes(id)) {
        list.push(id)
        await log("info", `whitelisted ${id} on ${provider} (${s.origin} slot ${slot.index})`)
      }
    }

    s.known = known

    // Paid last resort: only when a `lastresort` slot is present. Dedicated
    // `<base>-paid`, `<base>-paid2`, ... variants are bound to those slots and
    // auto-allowed (appended last so they win over the broad `explore*: allow`);
    // the rolling-hour cash budget is the gate, not a permission dialog.
    const reserveSlots = routableSlots.filter((slot) => slot.lastResort)
    const paidVariantName = (base: string, ordinal: number) => `${base}-${ordinal === 0 ? "paid" : `paid${ordinal + 1}`}`
    if (reserveSlots.length > 0) {
      for (const [ordinal, reserveSlot] of reserveSlots.entries()) {
        for (const base of pool.BASES) {
          const name = paidVariantName(base, ordinal)
          const baseDef = agents?.[base]
          if (!agents || !baseDef) {
            await warnOnce(`paid last-resort variant ${name} is missing from the config; paid routing is unavailable`)
            continue
          }
          const created: { model?: string; [k: string]: unknown } = {
            ...baseDef,
            description: `Paid last-resort variant for ${base} (${reserveSlot.model}, w${reserveSlot.weight}). Auto-allowed and budget-capped; used only when no free slot is routable.`,
            hidden: true,
            mode: "primary",
          }
          delete created.model
          created.model = reserveSlot.model
          agents[name] = created
          known.add(name)
          s.models.set(name, reserveSlot.model)
        }
      }
      for (const [name, def] of Object.entries(agents ?? {})) {
        const agentDef = def as { permission?: { task?: Record<string, string>, edit?: string, bash?: string } };
        if (name === "expert") {
          if (!agentDef.permission || typeof agentDef.permission !== "object") agentDef.permission = {};
          if (!agentDef.permission.task || typeof agentDef.permission.task !== "object") {
            agentDef.permission.task = { "*": "deny", "explore*": "allow", "implement*": "deny" };
          }
          agentDef.permission.edit = "deny";
          agentDef.permission.bash = "deny";
          for (const key in agentDef.permission.task) {
            if (key.startsWith("implement")) delete agentDef.permission.task[key];
          }
          agentDef.permission.task["implement*"] = "deny";
          continue;
        }
        const permission = agentDef.permission;
        if (!permission || typeof permission !== "object" || !permission.task || typeof permission.task !== "object") continue
        for (const base of pool.BASES) {
          for (let ordinal = 0; ordinal < reserveSlots.length; ordinal++) permission.task[paidVariantName(base, ordinal)] = "allow"
        }
      }
      await log("info", `paid last reserve: ${reserveSlots.map((slot) => `${slot.model} w${slot.weight}`).join(", ")} (auto-allow, ${paidCentsPerSlot}¢/slot/h; 0 disables)`)
    }

    await log(
      "info",
      `${s.origin}: bound ${known.size} variant agent(s) to ${routableSlots.length} slot(s): ${routableSlots.map((sl) => `${sl.index}=${sl.model} w${sl.weight}`).join(", ")}`,
    )
  }

  /**
   * The slot VALIDATION pass: probe every model in the table, cooling or not.
   *
   * A cooling model is re-admitted if it answers. A model the provider does not
   * serve is benched (see probeOne), so the next spawn routes around a slot that
   * would have failed. Shared with the on-demand recheck path, so its failures
   * never throw into the watcher.
   */
  const runValidation = async (models: string[]): Promise<probe.ProbeReport> => {
    const uniqueModels = [...new Set(models)]
    if (uniqueModels.length === 0) return EMPTY_REPORT
    const lock = acquireProbeLock(s.dir)
    if (!lock.acquired) return EMPTY_REPORT
    try {
      const key = probeStampKey(uniqueModels)
      if (shouldSkipProbeStamp(s.dir, key)) return EMPTY_REPORT
      let prior: ReturnType<typeof pool.readLimits> = new Map()
      try {
        prior = pool.readLimits(s)
      } catch (error) {
        /* no state dir yet */
        reportDebug("agent-pool.validation-prior", "could not read prior cooling limits; validating without a baseline", { error })
      }
      let report = EMPTY_REPORT
      try {
        report = await probe.probeModels(client as probe.ProbeClient, { state: s, directory, models: uniqueModels })
      } catch (error) {
        await log("error", `pool validation failed: ${String(error)}`)
        return EMPTY_REPORT
      }
      writeProbeStamp(s.dir, key)
      await announce(report, prior)
      return report
    } finally {
      lock.release()
    }
  }

  // Watch every file the resolution chain consults. A change reaches
  // reloadSlots(), which is the only way past the read-once cache in
  // ensureSlots(); the variants are re-bound to the new table before the
  // validation pass, because a variant's model lives in the config object.
  const watchMs = opts.watchMs ?? SLOT_WATCH_MS
  const watchDebounceMs = opts.watchDebounceMs ?? SLOT_WATCH_DEBOUNCE_MS
  const sources = watchMs > 0 ? pool.slotSources(opts) : []
  let reloadTimer: ReturnType<typeof setTimeout> | undefined
  const reloadFromDisk = async () => {
    const reload = pool.reloadSlots(s, (m) => void warnOnce(m))
    if (!reload.changed) return
    await log(
      "info",
      `pool changed (${reload.origin}): ${reload.slots.map((sl) => `${sl.index}=${sl.model} w${sl.weight}`).join(", ")}`,
    )
    if (liveConfig) await bind(liveConfig)
    // Keep a log line for observability, but do not emit a per-instance TUI toast:
    // desktop notification is handled by the refresh worker as a single popup.
    await log(
      "info",
      `LaCode: pool updated — Pool reloaded (${reload.slots.length} slots). New messages use the updated slots; restart opencode to refresh sessions still using old models.`,
    )
    // Rebuild quarantine from disk before auto-validation: another process (or
    // the refresh worker) may have quarantined a model since our last snapshot,
    // and a reload must not spend probes on known-dead slots.
    s.quarantine = pool.readQuarantine(s)
    let coolingModels: string[] = []
    try {
      const at = Date.now()
      coolingModels = [...pool.readLimits(s).values()]
        .filter((strike) => strike.until > at && strike.cause !== "daily-quota" && strike.daily !== true)
        .map((strike) => strike.model)
    } catch {
      /* no state dir yet */
    }
    const validationModels = [...new Set([...reload.changedSlots.map((slot) => slot.model), ...coolingModels])].filter(
      (model) =>
        !s.quarantine.has(model) &&
        !s.slots.some((slot) => slot.model === model && (slot.lastResort || slot.standby)),
    )
    if (validationModels.length > 0) await runValidation(validationModels)
  }
  const scheduleReload = () => {
    if (reloadTimer) return
    reloadTimer = setTimeout(() => {
      reloadTimer = undefined
      void reloadFromDisk()
    }, watchDebounceMs)
    reloadTimer.unref?.()
  }
  for (const source of sources) watchFile(source, { interval: watchMs, persistent: false }, scheduleReload)
  void log(
    "info",
    sources.length > 0
      ? `pool config watch armed: ${sources.join(", ")} every ${watchMs}ms; a change reloads the slots and validates every slot`
      : "pool config watch disabled (watchMs: 0)",
  )

  return {
    config: async (cfg) => {
      liveConfig = cfg
      await bind(cfg)
    },

    "experimental.chat.messages.transform": async (_input, output) => {
      try {
        const removed = stripForeignReasoning(
          output?.messages as Parameters<typeof stripForeignReasoning>[0],
          (providerID, modelID) => pool.isPooledSlotModel(s, providerID, modelID),
        )
        if (removed > 0) {
          await log("info", `reasoning strip: removed ${removed} reasoning field(s) from outgoing history`)
        }
        scrubSlotNamesDeep(output?.messages)
      } catch (error) {
        await log("error", `reasoning strip failed: ${String(error)}`)
      }
    },
    "chat.message": async (input, output) => {
      try {
        const match = /^(explore|implement|context)-([1-9][0-9]*)$/.exec(String(input?.agent ?? ""))
        if (!match) return
        const slot = s.slots.find((sl) => sl.index === Number(match[2]))
        if (!slot?.model || !slot.model.includes("/")) return
        const slash = slot.model.indexOf("/")
        const providerID = slot.model.slice(0, slash)
        const modelID = slot.model.slice(slash + 1)
        const incoming = input?.model ? `${input.model.providerID}/${input.model.modelID}` : undefined
        if (input?.model) {
          input.model.providerID = providerID
          input.model.modelID = modelID
        }
        if (output?.message?.model) {
          output.message.model = { providerID, modelID }
        }
        const next = `${providerID}/${modelID}`
        if (incoming !== next) {
          const key = `${input?.sessionID ?? ""}\u0000${input?.agent ?? ""}`
          const last = chatMessageLastSeen.get(key)
          if (last !== next) {
            chatMessageLastSeen.set(key, next)
            await log("info", `pool hot-reload: ${input.agent} -> ${slot.model}`)
          }
        }
      } catch (error) {
        await log("error", "pool chat.message hot-reload failed: " + String(error))
      }
    },

    "chat.params": async (input) => {
      try {
        const providerID = (input.model as any)?.providerID
        const modelID = (input.model as any)?.id
        if (!providerID || !modelID) return
        const pooled =
          !!pool.claimForChildSession(s, input.sessionID) ||
          pool.isPooledSlotModel(s, providerID, modelID)
        if (!pooled) return
        const field = neutralizeInterleaved(input.model)
        if (!field) return
        const key = `${providerID}/${modelID}`
        if (neutralizedInterleaved.has(key)) return
        neutralizedInterleaved.add(key)
        await log("info", `reasoning strip: disabled interleaved ${field} for ${key}`)
      } catch (error) {
        await log("error", `reasoning interleaved neutralization failed: ${String(error)}`)
      }
    },

    event: async ({ event }) => {
      try {
        const props = (event as { type?: string; properties?: Record<string, unknown> }).properties ?? {}
        // Proof of life: any event that says opencode is still working on the
        // session. Message traffic is the narrowest signal; session status,
        // lifecycle and task bookkeeping are the rest, and a wedged task emits
        // none of them. This only refreshes the silence clock -- MAX_CLAIM_AGE_MS
        // still bounds a task that never goes quiet.
        const noteLive = (sessionID: unknown) => {
          if (typeof sessionID === "string" && sessionID) pool.noteActivity(s, sessionID)
        }

        // Idle probing is off. On the first event after the idle window, do one
        // pass so an early recovery is re-admitted when the user comes back.
        const wakeSession = (() => {
          if (typeof props.sessionID === "string") return props.sessionID
          const info = props.info as { id?: string; sessionID?: string } | undefined
          if (typeof info?.sessionID === "string") return info.sessionID
          if (typeof info?.id === "string") return info.id
          const part = props.part as { sessionID?: string } | undefined
          return typeof part?.sessionID === "string" ? part.sessionID : undefined
        })()
        const isSessionTraffic =
          event.type === "session.status" ||
          event.type === "session.created" ||
          event.type === "message.updated" ||
          event.type === "message.part.updated"
        if (isSessionTraffic && typeof wakeSession === "string" && !pool.isProbe(s, wakeSession) && pool.shouldWakeProbe(idleGateMs, lastUserActivity(), Date.now(), probeMs)) {
          void runProbe()
        }

        // opencode reports free-tier exhaustion itself, per session: a retry
        // status carrying action.reason "free_tier_limit", the provider, and a
        // `next` reset timestamp. This fires even when no assistant error is
        // attached to a message, and it is provider-wide, so cool every slot on
        // that provider until the stated reset.
        if (event.type === "session.status") {
          const sessionID = typeof props.sessionID === "string" ? props.sessionID : undefined
          const status = props.status as
            | { type?: string; message?: string; next?: number; action?: { reason?: string; provider?: string } }
            | undefined
          if (status?.type === "busy" || status?.type === "retry") noteLive(sessionID)
          const action = status?.action
          const provider = typeof action?.provider === "string" ? action.provider : undefined
          const reason = action?.reason ?? ""
          // The provider's OWN words. opencode attaches an `action` block only for
          // the two error bodies it knows (FreeUsageLimitError, GoUsageLimitError);
          // any other provider limit arrives as a retry status carrying only a
          // message -- "limit reached", "daily limit reached". Reading the message
          // is what lets a provider with its own vocabulary count, and it is the
          // only signal there is when the provider is not named.
          const message = typeof status?.message === "string" ? status.message : ""
          const rawStatusText = fullErrorText({ reason, message, action, status })
          const auth = pool.isAuthFailureText(reason) || pool.isAuthFailureText(message)
          const limited = reason === "free_tier_limit" || pool.isLimitText(reason) || pool.isLimitText(message) || auth
          if (status?.type === "retry" && limited) {
            // A probe's own 429 is evidence about one request, not about every slot
            // on the provider, and letting it bench the whole provider would turn a
            // health check into a denial of service against the pool running it.
            // The probe settles its own model's cooldown instead (src/lib/probe.ts).
            if (sessionID && pool.isProbe(s, sessionID)) {
              probe.noteProbeError(sessionID, JSON.stringify({ reason, message, action: action ?? null }))
              await log("debug", `probe on provider ${provider ?? "?"} was limited (${reason || "rate-limited"}); not cooling the provider`)
              return
            }
            const own = claimFor(sessionID)
            // A transient upstream outage is not a quota: it lifts on its own, so
            // it gets one short, flat window and never counts as a strike -- the
            // same line the assistant-error branch draws below. Without it, a
            // momentary outage reported in a retry status benches a healthy model
            // for the quota window and files it under the wrong reason. A reason
            // that says quota wins: "free_tier_limit" is the provider saying it is
            // out of allowance, not that it is down.
            const outage = pool.isUnavailableText(message) && !pool.isQuotaReason(reason)
            // An outage is filed under its own reason, because that reason is what
            // tells the pool the record is a COOLING record and never a strike (see
            // pool.recordStrike). A reason that says quota still wins -- the
            // provider is out of allowance, not down -- but a reason that says
            // nothing about quota does not get to relabel an outage as something
            // else, because then the outage would land in the strike memory.
            const named = auth ? pool.AUTH_FAILURE_REASON : (outage ? pool.UNAVAILABLE_REASON : reason || pool.limitReason(message) || "rate-limited")
            if (provider) {
              // An outage gets the flat window as well: a provider that is briefly
              // down must not be benched for the quota window because it said so
              // in the wrong words.
              const until = auth
                ? Date.now() + pool.AUTH_FAILURE_COOLDOWN_MS
                : outage
                  ? Date.now() + pool.UNAVAILABLE_COOLDOWN_MS
                  : typeof status.next === "number" && status.next > Date.now()
                    ? status.next
                    : Date.now() + HANG_FALLBACK_MS
              const cooled = pool.coolProvider(s, provider, until, named)
              if (cooled.length > 0) {
                await log("warn", `limit on provider ${provider} (${named}); cooling ${cooled.length} slot(s) until ${new Date(until).toISOString().slice(11, 19)}Z`, {
                  provider,
                  until,
                  models: cooled.map((c) => c.model),
                })
              }
            } else if (own) {
              // No provider named: cool the MODEL the session is running on. That
              // is the one model this refusal is evidence about, and cooling it is
              // what sends the retry to a slot that answers. A reset the provider
              // stated in the message wins over the computed backoff.
              if (auth) {
                const strike = pool.recordStrike(s, own.claim.m, pool.AUTH_FAILURE_REASON, pool.AUTH_FAILURE_COOLDOWN_MS)
                if (strike) {
                  await log("warn", `limit on ${own.claim.m} (${pool.AUTH_FAILURE_REASON}); cooling it for ${Math.round((strike.until - Date.now()) / 1000)}s`, {
                    model: own.claim.m,
                    slot: own.claim.k,
                    session: sessionID,
                  })
                }
              } else if (outage) {
                // The session is still aborted below: a retry status means opencode
                // is LOOPING on a refused model, and only the abort ends the wait.
                // What an outage changes is the WINDOW, not the wait.
                const transient = pool.coolUnavailable(s, own.claim.m)
                if (transient) await log("warn", `cooling ${own.claim.m} for ${Math.round((transient.until - Date.now()) / 1000)}s (${transient.reason})`)
                await markProviderDegradation(log, own.claim.m, "endpoint-unavailable")
              } else {
                const stated = pool.statedCooldown(rawStatusText)
                const strike = pool.recordStrike(s, own.claim.m, named, stated, undefined, undefined, rawStatusText)
                if (strike) {
                  await log("warn", `limit on ${own.claim.m} (${named}); cooling it for ${Math.round((strike.until - Date.now()) / 1000)}s`, {
                    model: own.claim.m,
                    slot: own.claim.k,
                    session: sessionID,
                  })
                }
              }
            }
            // The provider is benched, but the task already retrying on it is not:
            // abort it now rather than leave it to burn the whole retry budget.
            if (provider) {
              await failOver(sessionID, provider ?? own?.claim.m ?? "?", named, { stated: undefined, cool: false, rawText: rawStatusText })
            } else {
              const stated = outage ? undefined : pool.statedCooldown(rawStatusText)
              await failOver(sessionID, own?.claim.m ?? "?", named, { stated, cool: !own, rawText: rawStatusText })
            }
          }
          return
        }

        if (event.type === "session.error") {
          const sessionID = typeof props.sessionID === "string" ? props.sessionID : undefined
          // opencode reports a terminal API error as `session.error` plus an idle
          // status, not as a retry status, so the branch above never sees it.
          const error = props.error as
            | { data?: { statusCode?: number; isRetryable?: boolean; responseHeaders?: Record<string, string> } }
            | undefined
          const haystack = fullErrorText(error)
          if (sessionID && pool.isProbe(s, sessionID)) {
            probe.noteProbeError(sessionID, haystack)
            await log("debug", `probe session ${sessionID} ended with an error; not cooling anything`)
            return
          }
          const own = claimFor(sessionID)
          const missing = pool.isModelMissingText(haystack)
          const status = typeof error?.data?.statusCode === "number" ? error.data.statusCode : undefined
          const auth = pool.isAuthFailureText(haystack) || status === 401 || status === 403
          const limited = pool.isLimitText(haystack) || status === 429
          const outage = pool.isUnavailableText(haystack)
          // Transient upstream/infrastructure faults (e.g. `reasoning_display` 400s,
          // 5xx, or absent status with infra text) clear on retry, so they must
          // never be benched like a capability mismatch.
          const transientUpstream =
            (status === 400 || status === undefined || status >= 500) && pool.isTransientUpstreamText(haystack) && !auth && !limited && !outage
          // A non-retryable 400 that names an unsupported parameter is a model
          // capability mismatch, not a bad moment: the same request would fail
          // forever. Bench the model instead of filing it as a generic error the
          // pool will route to again on the very next spawn.
          const unsupported =
            status === 400 &&
            error?.data?.isRetryable === false &&
            pool.isUnsupportedParameterText(haystack) &&
            !transientUpstream &&
            !auth &&
            !limited &&
            !outage
          if (missing) {
            // A model id the provider does not serve is terminal and will not fix itself.
            // Bench it for the cap like the probe does, and release the claim at once:
            // tool.execute.after never runs when the spawn dies before the tool completes,
            // so waiting for the reaper would leave a dead slot looking FULL.
            const unbound = !own && sessionID
              ? [...s.own.entries()].find(([, claim]) => !claim.g && claim.s === sessionID && haystack.includes(claim.m))
              : undefined
            const target = own ?? (unbound ? { key: unbound[0], claim: unbound[1] } : undefined)
            const model = target?.claim.m
            if (model) {
              const strike = pool.recordStrike(s, model, pool.MODEL_MISSING_REASON, pool.MODEL_MISSING_COOLDOWN_MS)
              if (strike) {
                await log("warn", `bench ${model} (${pool.MODEL_MISSING_REASON}, strike ${strike.strikes}) after a terminal model-not-found error`, {
                  model,
                  slot: target?.claim.k,
                  session: sessionID,
                })
              }
            }
            if (target) {
              noteObservedError(target.key, pool.MODEL_MISSING_REASON, haystack.slice(0, 400))
              pool.release(s, target.key)
              await log("warn", `released ${target.claim.v} claim on ${target.claim.m} after a terminal model-not-found error`, {
                base: target.claim.v,
                model: target.claim.m,
                slot: target.claim.k,
                session: sessionID,
              })
            }
            const refresh = requestQuickRefresh({ dir: s.dir })
            if (refresh.spawned) void log("info", "spawned quick pool refresh after model-missing")
            else void log("debug", "quick pool refresh skipped", { reason: refresh.reason })
            if (sessionID && !terminalAborted.has(sessionID)) {
              terminalAborted.add(sessionID)
              const kill = await abortSession(sessionID)
              if (kill.ok) void log("warn", `aborted in-flight session ${sessionID} stuck on a model the provider does not serve`)
              else void log("warn", `could not abort session ${sessionID} stuck on a missing model: ${kill.why}`)
            }
            return
          }
          if (transientUpstream) {
            if (own) {
              const transient = pool.coolUnavailable(s, own.claim.m, pool.TRANSIENT_UPSTREAM_COOLDOWN_MS, pool.TRANSIENT_UPSTREAM_REASON)
              pool.recordFailure(s, {
                ts: Date.now(),
                source: "observed",
                base: own.claim.v,
                slot: own.claim.k,
                model: own.claim.m,
                session: sessionID,
                reason: pool.TRANSIENT_UPSTREAM_REASON,
                elapsedMs: Date.now() - own.claim.t,
                released: true,
                detail: haystack.slice(0, 400),
              })
              noteObservedError(own.key, pool.TRANSIENT_UPSTREAM_REASON, haystack.slice(0, 400))
              pool.release(s, own.key)
              await log(
                "warn",
                transient
                  ? `cooling ${own.claim.m} for ${Math.round((transient.until - Date.now()) / 1000)}s (${pool.TRANSIENT_UPSTREAM_REASON}) after a flaky upstream error`
                  : `released ${own.claim.v} claim on ${own.claim.m} after a flaky upstream error`,
                { base: own.claim.v, model: own.claim.m, slot: own.claim.k, session: sessionID },
              )
            }
            return
          }
          const isTpm = pool.isRequestTooLargeText(haystack)
          const statedLimit = isTpm ? pool.parseStatedTokenLimit(haystack) : undefined
          const headers = (error as { data?: { responseHeaders?: unknown } })?.data?.responseHeaders
          const observedTpm = isTpm ? (statedLimit ?? pool.parseRateLimitHeaders(headers)) : undefined
          const belowMin = observedTpm !== undefined && observedTpm < pool.MIN_SLOT_TPM
          const overflow = (pool.isContextOverflowText(haystack) || isTpm) && !auth && (!limited || isTpm)
          if (overflow) {
            const model = own?.claim.m
            const cooldown = belowMin ? pool.BELOW_MIN_CONTEXT_COOLDOWN_MS : pool.CONTEXT_OVERFLOW_COOLDOWN_MS
            if (model) {
              pool.recordStrike(s, model, "context overflow", cooldown)
              if (observedTpm !== undefined) pool.noteTpm(s, model, observedTpm)
              const message = belowMin
                ? `tpm below minimum on ${model}: stated ${observedTpm} < ${pool.MIN_SLOT_TPM}; dropping it for ${Math.round(cooldown / 1000)}s and failing over`
                : `context overflow on ${model}; cooling it for ${Math.round(cooldown / 1000)}s and failing over`
              await log("warn", message, {
                model,
                slot: own?.claim.k,
                session: sessionID,
                reason: haystack.slice(0, 400),
              })
            }
            await failOver(sessionID, model ?? "?", "context overflow", { cool: false })
            return
          }
          if (!limited && !outage && !auth) {
            // session.error is terminal (see the comment above the branch), so any claim
            // bound to this session is finished even when the error is not a pool signal.
            // Release it here rather than leaving the slot FULL until the reaper.
            if (own) {
              const detail = haystack.slice(0, 400)
              const aborted = pool.isAbortText(haystack)
              const protocol = pool.isProtocolErrorText(haystack)
              const crossProtocol = pool.isCrossProtocolText(haystack)
              const reason = unsupported
                ? pool.INVALID_REQUEST_REASON
                : crossProtocol
                  ? pool.CROSS_PROTOCOL_REASON
                  : protocol
                    ? pool.PROTOCOL_FAILURE_REASON
                    : "provider error"
              if (!aborted) {
                pool.recordFailure(s, {
                  ts: Date.now(),
                  source: "observed",
                  base: own.claim.v,
                  slot: own.claim.k,
                  model: own.claim.m,
                  session: sessionID,
                  reason,
                  elapsedMs: Date.now() - own.claim.t,
                  released: true,
                  detail,
                })
                if (!observedErrors.has(own.key)) {
                  observedErrors.set(own.key, { reason, detail })
                  if (observedErrors.size > 32) {
                    const oldest = observedErrors.keys().next().value
                    if (oldest !== undefined) observedErrors.delete(oldest)
                  }
                }
                // A terminal failure the model itself produced is evidence about the
                // model. Bench it on the ordinary strike curve so a slot that fails on
                // every spawn stops being handed work; the next probe that sees it
                // answer re-admits it. An unsupported-parameter error is deterministic
                // and gets the long capability-mismatch window instead.
                // A cross-protocol reasoning rejection says nothing about THIS
                // model's capability or quota, so it is never struck or benched --
                // benching it would cycle the whole pool down on retry. Release the
                // claim and fail over; routing prefers the caller's own provider.
                const strike = crossProtocol
                  ? undefined
                  : pool.recordStrike(
                      s,
                      own.claim.m,
                      reason,
                      unsupported ? pool.INVALID_REQUEST_COOLDOWN_MS : undefined,
                      undefined,
                      protocol ? Date.now() + pool.PROTOCOL_FAILURE_COOLDOWN_MS : undefined,
                      haystack,
                    )
                if (strike) {
                  await log(
                    "warn",
                    `bench ${own.claim.m} (${reason}, strike ${strike.strikes}, ${Math.round((strike.until - Date.now()) / 1000)}s) after a terminal session error`,
                    { model: own.claim.m, slot: own.claim.k, session: sessionID, reason: detail },
                  )
                } else if (crossProtocol) {
                  recordCrossPair(await parentModelOf(own.claim.s), own.claim.m)
                  await log(
                    "warn",
                    `released ${own.claim.v} claim on ${own.claim.m} after a cross-protocol reasoning error (not benched)`,
                    { base: own.claim.v, model: own.claim.m, slot: own.claim.k, session: sessionID, reason: detail },
                  )
                }
              }
              pool.release(s, own.key)
              await log("warn", `released ${own.claim.v} claim on ${own.claim.m} after a terminal session error`, {
                base: own.claim.v,
                model: own.claim.m,
                slot: own.claim.k,
                session: sessionID,
              })
            } else if (sessionID && !pool.isAbortText(haystack)) {
              // without an owned claim there is nothing to release or bench, so the warning is the only trace; do not strike.
              const pooled = await identifyPooledSession(sessionID)
              if (pooled) {
                await warnOnce(
                  `unclassified provider error on ${pooled.model} (slot ${pooled.slot}) with no bound claim; not benched (session ${sessionID})`,
                )
              }
            }
            return
          }
          const named = auth ? pool.AUTH_FAILURE_REASON : (outage ? pool.UNAVAILABLE_REASON : pool.limitReason(haystack) ?? "rate-limited")
          let stated: number | undefined
          if (own) {
            if (auth) {
              stated = pool.AUTH_FAILURE_COOLDOWN_MS
              const strike = pool.recordStrike(s, own.claim.m, pool.AUTH_FAILURE_REASON, stated)
              if (strike) {
                await log("warn", `limit on ${own.claim.m} (${pool.AUTH_FAILURE_REASON}); cooling it for ${Math.round((strike.until - Date.now()) / 1000)}s from a terminal session.error`, {
                  model: own.claim.m,
                  slot: own.claim.k,
                  session: sessionID,
                })
              }
            } else if (outage) {
              const transient = pool.coolUnavailable(s, own.claim.m)
              if (transient) {
                await log("warn", `cooling ${own.claim.m} for ${Math.round((transient.until - Date.now()) / 1000)}s (${transient.reason}) after a terminal error`)
              }
              await markProviderDegradation(log, own.claim.m, "endpoint-unavailable")
            } else {
              stated = (status === 429 ? pool.statedCooldown(haystack, pool.MAX_QUOTA_COOLDOWN_MS) : pool.statedCooldown(haystack)) ?? pool.retryAfterMs((error as { data?: { responseHeaders?: Record<string, string> } })?.data?.responseHeaders, status === 429 ? pool.MAX_QUOTA_COOLDOWN_MS : undefined)
              const strike = pool.recordStrike(s, own.claim.m, named, stated, status === 429 ? "quota" : undefined, undefined, haystack)
              if (strike) {
                await log("warn", `limit on ${own.claim.m} (${named}); cooling it for ${Math.round((strike.until - Date.now()) / 1000)}s from a terminal session.error`, {
                  model: own.claim.m,
                  slot: own.claim.k,
                  session: sessionID,
                })
              }
              if (strike && isAccountQuotaProvider(pool.providerOf(own.claim.m), named, haystack)) {
                pool.coolProvider(s, pool.providerOf(own.claim.m), strike.until, named, new Set([own.claim.m]))
              }
            }
          }
          await failOver(sessionID, own?.claim.m ?? "?", named, { stated, cool: !own, rawText: haystack })
          if (own && s.own.has(own.key)) {
            pool.release(s, own.key)
            await log("warn", `released ${own.claim.v} claim on ${own.claim.m} after a terminal session error (abort did not confirm)`, {
              base: own.claim.v,
              model: own.claim.m,
              slot: own.claim.k,
              session: sessionID,
            })
          }
          return
        }

        // Clean up loop-guard state when a session is deleted. Independent block
        // (no early return) so other handlers below still run.
        if (event.type === "session.deleted") {
          const info = props.info as { id?: string } | undefined
          const sessionID = info?.id ?? (typeof props.sessionID === "string" ? props.sessionID : undefined)
          if (sessionID) resetSession(loopGuard, sessionID)
        }

        // Bind the subagent session opencode creates for a task call to the
        // claim that triggered it, oldest unbound claim first.
        if (event.type === "session.created") {
          const info = props.info as { id?: string; parentID?: string } | undefined
          if (info?.id && info.parentID) {
            pool.bindChild(s, info.parentID, info.id)
            noteLive(info.id)
          }
          return
        }

        // Any message traffic means the task is alive. A hang is silence. But
        // liveness is not progress: busy/retry pings and title churn keep a wedged
        // task looking alive, so progress is recorded only for events that prove
        // work moved -- a streaming delta, a finished tool call, step-finish
        // tokens, a completed assistant message, or todo/compaction (below). A tool
        // part in `running` suspends hung/stalled judgment altogether, because a
        // long tool call (or waiting on a grandchild task) is work, not a hang.
        if (event.type === "message.updated" || event.type === "message.part.updated") {
          const info = props.info as
            | {
                sessionID?: string
                role?: string
                time?: { completed?: number }
                finish?: string
                providerID?: string
                modelID?: string
                model?: { providerID?: string; modelID?: string } | undefined
              }
            | undefined
          const part = props.part as
            | { sessionID?: string; type?: string; state?: { status?: string } }
            | undefined
          const sessionID = info?.sessionID ?? part?.sessionID
          if (sessionID) {
            pool.noteActivity(s, sessionID)
            // Binding-drift: after a pool reload the router claims slot N = NEW
            // model X, but the live host still executes OLD model Y for that
            // variant. When a claimed session reports an actual model that
            // differs from claim.m, re-bind the claim to the actual model so
            // limit handling charges the model that really ran, and warn once
            // per change (tracked per session so it does not spam every message).
            if (event.type === "message.updated" && info?.role === "assistant") {
              const modelObj = info.model as { providerID?: string; modelID?: string } | undefined
              const actualProvider =
                typeof info.providerID === "string" ? info.providerID : modelObj?.providerID
              const actualModel = typeof info.modelID === "string" ? info.modelID : modelObj?.modelID
              if (actualProvider && actualModel) {
                const actual = `${actualProvider}/${actualModel}`
                const owned = claimFor(sessionID)
                if (owned) {
                  const { key, claim } = owned
                  if (claim.m !== actual) {
                    const previous = driftSeen.get(sessionID)
                    if (previous !== actual) {
                      driftSeen.set(sessionID, actual)
                      await log(
                        "warn",
                        `binding drift: slot ${claim.k} claim ${claim.m} ran ${actual} (session ${sessionID})`,
                        { slot: claim.k, claim: claim.m, actual, session: sessionID },
                      )
                    }
                    claim.m = actual
                  }
                }
              }
            }
            if (event.type === "message.part.updated" && part?.type === "tool") {
              const status = part.state?.status
              if (status === "running") pool.noteToolRun(s, sessionID)
              else if (status === "completed" || status === "error") {
                pool.noteToolDone(s, sessionID)
                pool.noteProgress(s, sessionID)
              }
            } else if (event.type === "message.part.updated") {
              if (typeof props.delta === "string" && props.delta.length > 0) pool.noteProgress(s, sessionID)
              else if (part?.type === "step-finish") pool.noteProgress(s, sessionID)
            } else if (info?.role === "assistant" && (typeof info.time?.completed === "number" || info.finish)) {
              pool.noteProgress(s, sessionID)
            }
          }
        }

        // Deterministic loop guard: count actual tool calls (from persisted tool
        // parts) and trip on low-novelty repetition or a no-edit step ceiling.
        // This is generic (all sessions) and does not use time/cost.
        if (event.type === "message.part.updated") {
          const part = props.part as
            | { id?: string; sessionID?: string; callID?: string; type?: string; tool?: string; state?: { status?: string; input?: Record<string, unknown> } }
            | undefined
          if (part?.type === "tool") {
            const sessionID =
              typeof part.sessionID === "string" && part.sessionID
                ? part.sessionID
                : typeof (props.info as { sessionID?: unknown } | undefined)?.sessionID === "string"
                  ? ((props.info as { sessionID?: string }).sessionID as string)
                  : undefined
            const status = part.state?.status
            const callID = typeof part.callID === "string" ? part.callID : part.id
            const toolName = typeof part.tool === "string" ? part.tool : ""
            if (sessionID && status === "running" && toolName) {
              await noteToolCall(sessionID, toolName, callID, part.state?.input)
            } else if (sessionID && (status === "completed" || status === "error") && toolName) {
              guardNoteToolResult(loopGuard, sessionID, toolName, status === "completed")
            }
          }
        }

        // A cancelled spawn leaves a bare "Task cancelled" on the parent's task
        // part. Rewrite it with the cause the abort recorded, so the expanded
        // card explains why instead of dead-ending. The part can be emitted
        // before the abort report is stored; park it until noteAbort flushes it.
        if (event.type === "message.part.updated") {
          const part = props.part as
            | (Partial<CancelledTaskPart> & { state?: Partial<CancelledTaskPart["state"]> })
            | undefined
          if (
            part?.type === "tool" &&
            part.tool === "task" &&
            part.state?.status === "error" &&
            typeof part.state.error === "string" &&
            isCancelledText(part.state.error) &&
            !part.state.error.startsWith(cancelledPrefix) &&
            part.id &&
            part.sessionID &&
            part.messageID &&
            part.callID
          ) {
            const key = pool.claimKey(part.sessionID, part.callID)
            const full = part as CancelledTaskPart
            const report = abortReports.get(key)
            if (report) {
              await patchCancelledPart(full, key, report)
            } else if (observedErrors.has(key)) {
              const failureReport = observedAbortReport(key)!
              await patchCancelledPart(full, key, failureReport)
              pendingCancelledParts.delete(key)
              clearFallbackTimer(key)
              spawns.delete(key)
              pool.release(s, key)
            } else if (!s.own.get(key)) {
              // Non-pooled sub-agent (expert, etc.): no claim exists. But a real
              // cause may have been stored by child session (failOver no-claim path).
              const childSessionID = (full.state?.metadata as { sessionId?: string } | undefined)?.sessionId
              const sessionReport = (childSessionID ? (abortReportsBySession.get(childSessionID) ?? observedAbortReportForSession(childSessionID, key)) : undefined)
              if (sessionReport) {
                spawns.delete(key)
                await patchCancelledPart(full, key, sessionReport)
              } else {
              // No known cause: rewrite with a receipt so the child session/task
              // handle isn't lost. No pool-specific actions apply here. Preserve the
              // original error reason instead of flattening to a generic message.
              const originalError = full.state.error
              let message = "Task cancelled"
              if (pool.isAbortText(originalError)) {
                message = "Task cancelled by user"
              } else {
                try {
                  const detail = typeof originalError === "string" ? originalError : JSON.stringify(originalError)
                  if (typeof detail === "string" && detail.length > 0) message = detail.slice(0, 500)
                } catch (error) {
                  // Keep the fallback when the error cannot be stringified.
                  reportDebug("agent-pool.cancel-detail", "could not stringify a task error; keeping the generic cancel message", { error })
                }
              }
              const report: AbortReport = {
                slot: 0,
                model: "?",
                elapsedMs: 0,
                kind: "provider error",
                released: true,
                message,
              }
              await patchCancelledPart(full, key, report)
              }
            } else {
              pendingCancelledParts.set(key, full)
              if (pendingCancelledParts.size > 32) {
                const oldest = pendingCancelledParts.keys().next().value
                if (oldest !== undefined) {
                  pendingCancelledParts.delete(oldest)
                  clearFallbackTimer(oldest)
                }
              }
              if (!fallbackTimers.has(key)) {
                const timer = setTimeout(() => {
                  fallbackTimers.delete(key)
                  const pending = pendingCancelledParts.get(key)
                  if (!pending) return
                  pendingCancelledParts.delete(key)
                  // The terminal error event can arrive AFTER the cancelled task
                  // part (it is emitted on a separate event path). Give it the
                  // full settle window, then prefer the cause it recorded over a
                  // false "no cause was recorded" failure.
                  const childSessionID = (pending.state?.metadata as { sessionId?: string } | undefined)?.sessionId
                  const lateReport = abortReports.get(key) ?? observedAbortReport(key, childSessionID) ?? (childSessionID ? abortReportsBySession.get(childSessionID) : undefined)
                  if (lateReport) {
                    // Consume session-keyed entries so they cannot leak.
                    observedErrors.delete(key)
                    if (childSessionID) { observedErrorsBySession.delete(childSessionID); abortReportsBySession.delete(childSessionID) }
                    spawns.delete(key)
                    pool.release(s, key)
                    void patchCancelledPart(pending, key, lateReport)
                    return
                  }
                  const spawn = spawns.get(key)
                  recordNoCause(key, pending.sessionID, pending.callID, spawn, pending.state.error)
                  spawns.delete(key)
                  pool.release(s, key)
                  const report: AbortReport = {
                    slot: spawn?.slot ?? 0,
                    model: spawn?.model ?? "?",
                    elapsedMs: spawn ? Date.now() - spawn.t : 0,
                    kind: "provider error",
                    released: true,
                    message: `unexpected failure — no cause was recorded for this task. Details: ${s.dir}/failures.jsonl (task ${pending.sessionID}/${pending.callID}${spawn ? `; slot ${spawn.slot}; model ${spawn.model}` : ""})`,
                  }
                  void patchCancelledPart(pending, key, report, true)
                }, CANCELLED_FALLBACK_MS)
                timer.unref?.()
                fallbackTimers.set(key, timer)
              }
            }
          }
          return
        }

        // Session lifecycle and task bookkeeping are also evidence opencode is
        // still working: a title/token update, a todo rewrite, or a compaction
        // cannot happen in a wedged session.
        if (event.type === "session.updated") {
          noteLive((props.info as { id?: string } | undefined)?.id)
          return
        }
        if (event.type === "todo.updated" || event.type === "session.compacted") {
          noteLive(props.sessionID)
          // A todo rewrite or compaction is discrete state change, not keepalive.
          if (typeof props.sessionID === "string" && props.sessionID) pool.noteProgress(s, props.sessionID)
          return
        }
        // Not in the pinned SDK's event union, but the runtime emits them (see
        // src/plugins/notify.ts): a session blocked on a prompt is alive, not hung.
        if (event.type === "permission.asked" || event.type === "question.asked") {
          noteLive(props.sessionID)
          return
        }

        if (event.type !== "message.updated") return
        const info = props.info as { role?: string; error?: unknown; providerID?: string; modelID?: string; sessionID?: string } | undefined
        if (!info || info.role !== "assistant" || !info.error) return
        // Shape-agnostic: the error surfaces under different keys depending on
        // whether it came from the AI SDK or the gateway, so scan the whole
        // object rather than assuming data.message.
        const haystack = fullErrorText(info.error)
        const status = typeof (info.error as { data?: { statusCode?: number } }).data?.statusCode === "number"
          ? (info.error as { data: { statusCode: number } }).data.statusCode
          : undefined
        const auth = pool.isAuthFailureText(haystack) || status === 401 || status === 403
        const limited = pool.isLimitText(haystack) || status === 429
        // A gateway 5xx, a queue budget, or a stalled request aborted on timeout
        // is a transient fault: the gateway is saying it cannot serve the request
        // right now, not that the key is out of quota.
        const gateway5xx = status !== undefined && status >= 500 && status <= 599
        const transientGateway = gateway5xx || pool.isTransientGatewayText(haystack)
        const missing = pool.isModelMissingText(haystack)
        // The `reasoning_display` 400 is an upstream flake: a retry clears it, so
        // it takes the short flat cooling path, never the capability-mismatch bench.
        const transientUpstream =
          status === 400 && pool.isTransientUpstreamText(haystack) && !auth && !limited && !transientGateway
        // A non-retryable 400 naming an unsupported parameter is a capability
        // mismatch, not a transient fault. Bench the model so the next spawn
        // routes elsewhere instead of repeating a request that cannot succeed.
        const unsupported =
          status === 400 &&
          (info.error as { data?: { isRetryable?: boolean } }).data?.isRetryable === false &&
          pool.isUnsupportedParameterText(haystack) &&
          !transientUpstream &&
          !auth &&
          !limited &&
          !transientGateway
        const model = `${info.providerID ?? "?"}/${info.modelID ?? "?"}`
        const ownMsg = claimFor(info.sessionID)
        const isTpm = pool.isRequestTooLargeText(haystack)
        const statedLimit = isTpm ? pool.parseStatedTokenLimit(haystack) : undefined
        const headers = (info.error as { data?: { responseHeaders?: unknown } })?.data?.responseHeaders
        const observedTpm = isTpm ? (statedLimit ?? pool.parseRateLimitHeaders(headers)) : undefined
        const belowMin = observedTpm !== undefined && observedTpm < pool.MIN_SLOT_TPM
        if ((pool.isContextOverflowText(haystack) || isTpm) && !auth && (!limited || isTpm)) {
          const cooldown = belowMin ? pool.BELOW_MIN_CONTEXT_COOLDOWN_MS : pool.CONTEXT_OVERFLOW_COOLDOWN_MS
          if (ownMsg) {
            pool.recordStrike(s, model, "context overflow", cooldown)
            if (observedTpm !== undefined) pool.noteTpm(s, model, observedTpm)
            const message = belowMin
              ? `tpm below minimum on ${model}: stated ${observedTpm} < ${pool.MIN_SLOT_TPM}; dropping it for ${Math.round(cooldown / 1000)}s and failing over`
              : `context overflow on ${model}; cooling it for ${Math.round(cooldown / 1000)}s and failing over`
            await log("warn", message, {
              model,
              slot: ownMsg.claim.k,
              session: info.sessionID,
              reason: haystack.slice(0, 400),
            })
          }
          await failOver(info.sessionID, model, "context overflow", { cool: false })
          return
        }
        if (!limited && !transientGateway && !auth && !missing) {
          const ownMsgUnclassified = ownMsg
          if (ownMsgUnclassified) {
            const aborted = pool.isAbortText(haystack)
            if (!aborted) {
              const protocol = pool.isProtocolErrorText(haystack)
              const crossProtocol = pool.isCrossProtocolText(haystack)
              const reason = crossProtocol ? pool.CROSS_PROTOCOL_REASON : protocol ? pool.PROTOCOL_FAILURE_REASON : "provider error"
              pool.recordFailure(s, {
                ts: Date.now(),
                source: "observed",
                base: ownMsgUnclassified.claim.v,
                slot: ownMsgUnclassified.claim.k,
                model: ownMsgUnclassified.claim.m,
                session: info.sessionID,
                reason,
                elapsedMs: Date.now() - ownMsgUnclassified.claim.t,
                released: true,
                detail: haystack.slice(0, 400),
              })
              noteObservedError(ownMsgUnclassified.key, reason, haystack.slice(0, 400), info.sessionID)
              // An unclassified terminal error is still evidence about the model.
              // Bench it rather than logging it and routing to the same slot again;
              // release the claim so `session.error` cannot count the same failure
              // a second time.
              const strike = crossProtocol
                ? undefined
                : pool.recordStrike(
                    s,
                    ownMsgUnclassified.claim.m,
                    reason,
                    undefined,
                    undefined,
                    protocol ? Date.now() + pool.PROTOCOL_FAILURE_COOLDOWN_MS : undefined,
                    haystack,
                  )
              if (strike) {
                await log(
                  "warn",
                  `bench ${ownMsgUnclassified.claim.m} (provider error, strike ${strike.strikes}) after an unclassified terminal error`,
                  { model: ownMsgUnclassified.claim.m, slot: ownMsgUnclassified.claim.k, session: info.sessionID, reason: haystack.slice(0, 400) },
                )
              } else if (crossProtocol) {
                recordCrossPair(await parentModelOf(ownMsgUnclassified.claim.s), ownMsgUnclassified.claim.m)
                await log(
                  "warn",
                  `released ${ownMsgUnclassified.claim.v} claim on ${ownMsgUnclassified.claim.m} after a cross-protocol reasoning error (not benched)`,
                  { base: ownMsgUnclassified.claim.v, model: ownMsgUnclassified.claim.m, slot: ownMsgUnclassified.claim.k, session: info.sessionID, reason: haystack.slice(0, 400) },
                )
              }
              pool.release(s, ownMsgUnclassified.key)
            }
          } else if (info.sessionID && !pool.isAbortText(haystack)) {
            // without an owned claim there is nothing to release or bench, so the warning is the only trace; do not strike.
            const pooled = await identifyPooledSession(info.sessionID)
            if (pooled) {
              await warnOnce(
                `unclassified provider error on ${pooled.model} (slot ${pooled.slot}) with no bound claim; not benched (session ${info.sessionID})`,
              )
            }
          }
          return
        }
        // A probe is a QUESTION about a model, not work on it. Counting its failure
        // would re-cool the model a little further on every check, until the window
        // sat at the six-hour cap and no probe could ever pass — the prober would
        // guarantee the outcome it exists to detect. The probe settles its own
        // model's cooldown instead (src/lib/probe.ts), so this is only about real
        // work failing.
        if (info.sessionID && pool.isProbe(s, info.sessionID)) {
          probe.noteProbeError(info.sessionID, haystack)
          await log("debug", `probe of ${model} hit a limit (${pool.isLimitText(haystack) ? "limit" : "transient"}); leaving the cooldown to the probe`)
          return
        }
        // A transient upstream outage is not a limit: it lifts on its own, so it
        // gets a short, flat cooldown and is never counted as a strike (which
        // would escalate the cooldown past the outage -- see pool.coolUnavailable).
        // A gateway 5xx, a queue budget, or a timeout is the same kind of fault
        // and takes the same flat path; a real limit still escalates below.
        if (missing) {
          const ownMsgMissing = ownMsg
          const missingModel = ownMsgMissing?.claim.m ?? model
          if (missingModel !== "?/?") {
            const strike = pool.recordStrike(s, missingModel, pool.MODEL_MISSING_REASON, pool.MODEL_MISSING_COOLDOWN_MS)
            if (strike) {
              await log("warn", `bench ${missingModel} (${pool.MODEL_MISSING_REASON}, strike ${strike.strikes}) after a model-not-found error`, {
                model: missingModel,
                slot: ownMsgMissing?.claim.k,
                session: info.sessionID,
              })
            }
          }
          if (ownMsgMissing) {
            noteObservedError(ownMsgMissing.key, pool.MODEL_MISSING_REASON, haystack.slice(0, 400))
            pool.release(s, ownMsgMissing.key)
            await log("warn", `released ${ownMsgMissing.claim.v} claim on ${ownMsgMissing.claim.m} after a model-not-found error`, {
              base: ownMsgMissing.claim.v,
              model: ownMsgMissing.claim.m,
              slot: ownMsgMissing.claim.k,
              session: info.sessionID,
            })
          }
          const refresh = requestQuickRefresh({ dir: s.dir })
          if (refresh.spawned) void log("info", "spawned quick pool refresh after model-missing")
          else void log("debug", "quick pool refresh skipped", { reason: refresh.reason })
          if (info.sessionID && !terminalAborted.has(info.sessionID)) {
            terminalAborted.add(info.sessionID)
            const kill = await abortSession(info.sessionID)
            if (kill.ok) void log("warn", `aborted in-flight session ${info.sessionID} stuck on a model the provider does not serve`)
            else void log("warn", `could not abort session ${info.sessionID} stuck on a missing model: ${kill.why}`)
          }
          return
        }
        if (unsupported) {
          // Bench only while the claim is still held. opencode can report the
          // same terminal failure through both `session.error` and
          // `message.updated`; whichever runs first releases the claim, so the
          // other sees no claim and must not count a second strike.
          const ownUnsupported = ownMsg
          if (ownUnsupported) {
            const strike = pool.recordStrike(s, ownUnsupported.claim.m, pool.INVALID_REQUEST_REASON, pool.INVALID_REQUEST_COOLDOWN_MS)
            if (strike) {
              await log(
                "warn",
                `bench ${ownUnsupported.claim.m} (${pool.INVALID_REQUEST_REASON}, ${Math.round((strike.until - Date.now()) / 1000)}s) after a non-retryable unsupported-parameter error`,
                { model: ownUnsupported.claim.m, slot: ownUnsupported.claim.k, session: info.sessionID, reason: haystack.slice(0, 400) },
              )
            }
            pool.recordFailure(s, {
              ts: Date.now(),
              source: "observed",
              base: ownUnsupported.claim.v,
              slot: ownUnsupported.claim.k,
              model: ownUnsupported.claim.m,
              session: info.sessionID,
              reason: pool.INVALID_REQUEST_REASON,
              elapsedMs: Date.now() - ownUnsupported.claim.t,
              released: true,
              detail: haystack.slice(0, 400),
            })
            noteObservedError(ownUnsupported.key, pool.INVALID_REQUEST_REASON, haystack.slice(0, 400))
            pool.release(s, ownUnsupported.key)
            await log("warn", `released ${ownUnsupported.claim.v} claim on ${ownUnsupported.claim.m} after an unsupported-parameter error`, {
              base: ownUnsupported.claim.v,
              model: ownUnsupported.claim.m,
              slot: ownUnsupported.claim.k,
              session: info.sessionID,
            })
          }
          return
        }
        if (pool.isUnavailableText(haystack) || (!limited && !auth && transientGateway)) {
          const transient = pool.coolUnavailable(s, model)
          if (transient) await log("warn", `cooling ${model} for ${Math.round((transient.until - Date.now()) / 1000)}s (${transient.reason})`)
          await markProviderDegradation(log, model, "endpoint-unavailable")
          // The caller already cooled the model, so only the abort/release side
          // of failover applies; a stuck session must not keep retrying it.
          await failOver(info.sessionID, model, transient?.reason ?? pool.UNAVAILABLE_REASON, { cool: false })
          return
        }
        const reason = auth ? pool.AUTH_FAILURE_REASON : pool.limitReason(haystack)
        const stated = auth ? pool.AUTH_FAILURE_COOLDOWN_MS : ((status === 429 ? pool.statedCooldown(haystack, pool.MAX_QUOTA_COOLDOWN_MS) : pool.statedCooldown(haystack)) ?? pool.retryAfterMs((info.error as { data?: { responseHeaders?: Record<string, string> } }).data?.responseHeaders, status === 429 ? pool.MAX_QUOTA_COOLDOWN_MS : undefined))
        const strike = pool.recordStrike(s, model, reason ?? "rate-limited", stated, status === 429 ? "quota" : undefined, undefined, haystack)
        if (strike) await log("warn", `cooling ${model} for ${Math.round((strike.until - Date.now()) / 1000)}s (${reason ?? "rate-limited"}, strike ${strike.strikes})`)
        if (strike && isAccountQuotaProvider(pool.providerOf(model), reason ?? "rate-limited", haystack)) {
          pool.coolProvider(s, pool.providerOf(model), strike.until, reason ?? "rate-limited", new Set([model]))
        }
        // The model is benched; the task already in flight on it is not. Abort it
        // so the caller re-routes now instead of after the ~5-minute hang reaper.
        // The strike above already cooled `model`, so failOver must not record a
        // second strike when the child has no bound claim (that doubled the
        // cooldown and filed it under a stale model).
        await failOver(info.sessionID, model, reason ?? "rate-limited", { stated, cool: false, rawText: haystack })
      } catch (error) {
        await log("error", `limit detection failed: ${String(error)}`)
      }
    },

    "tool.execute.before": async (input, output) => {
      try {
        await noteToolCall(input.sessionID, input.tool, input.callID, output.args as Record<string, unknown> | undefined)
      } catch (error) {
        await log("error", "loop guard tool.execute.before failed: " + String(error))
      }
      if (input.tool !== "task") return
      const taskId = output.args?.task_id
      if (typeof taskId === "string" && taskId.length > 0) {
        try {
          if (findPause(taskId)) markResumed(taskId)
        } catch (error) {
          // Degrade: a ledger failure must never throw into the hook.
          reportDebug("agent-pool.resume-ledger", "could not mark a paused task resumed; spawn proceeds unchanged", { error })
        }
      }
      // A resumed task reuses its existing child session, so session.created
      // never fires and bindChild cannot attach the claim. Bind it directly
      // from the task id (opencode's child session id) so a limit reported on
      // that session takes the owned-claim path instead of guessing the slot
      // from stale session history.
      const resumedChild = typeof taskId === "string" && taskId.startsWith("ses_") ? taskId : undefined
      let requested = output.args?.subagent_type
      if (typeof requested !== "string") {
        // A task spawn with no subagent_type never reaches the routing below:
        // opencode runs the default subagent, which carries no pool model, so
        // the spawn silently inherits the caller's model. That is the one way a
        // delegated read can cost a primary-model turn without the pool ever
        // seeing it, so it is worth saying even though the spawn cannot be fixed
        // after the fact. Pass the base name ("explore" / "implement") instead.
        await warnOnce(
          'task spawn has no subagent_type, so the pool cannot route it -- it will run on the caller\'s own model. Pass subagent_type "explore" or "implement" to use a slot.',
        )
        return
      }

      // Enforce the spawner contract: only bare base names are accepted. A
      // hand-named slot variant (`explore-3`, `implement-paid2`) is rejected,
      // never coerced into a working spawn, so the spawner cannot pin a slot
      // and cannot learn a variant from a successful call. Validation sits
      // outside the routing catch so the error reaches the caller unchanged.
      const variantBase = pool.pooledVariantBase(requested)
      const prefixedBase =
        !variantBase && (requested.startsWith("explore-") || requested.startsWith("implement-"))
          ? requested.slice(0, requested.indexOf("-"))
          : undefined
      const badPoolBase = variantBase ?? prefixedBase
      if (badPoolBase) {
        const target = badPoolBase === "context" ? `"explore" or "implement"` : `"${badPoolBase}"`
        throw new Error(
          `pool subagents must be called by the bare base name ${target} only; do not use slot or reserve variant names. LaCode chooses the slot and model automatically.`,
        )
      }

      try {
        await reapStuck()
        await refreshProviders()
        pool.refreshCatalog(s, serverUrl)

        if (pool.BASES.includes(requested)) {
          metrics.attempted++
          const neededContext = estimateContextTokens(output.args?.prompt)
          const parentModel = await parentModelOf(input.sessionID)
          const exclude = parentModel ? s.crossPairs.get(parentModel) : undefined
          await withRouteMutex(async () => {
            // Snapshot inside the mutex so each spawn sees claims acquired by
            // the previous serialized spawn.
            const snap = pool.snapshot(s)
            let slot = await pickWorkingSlot(snap, neededContext, exclude)
            if (!slot) throw new NoRoutableSlotError(noRoutableSlotMessage(s, pool.snapshot(s)))

            const slotStillValid = (candidate: pool.Slot, fresh: pool.Snapshot) =>
              pool.isAvailable(s, candidate.model, fresh.cooling) && pool.underCeiling(candidate, fresh.counts)

            // Compare-and-acquire: a slot can go stale during preflight/probe
            // awaits. Re-snapshot immediately before claiming and re-pick ONCE
            // (excluding the stale model) if it is no longer routable.
            const revalidateOrRepick = async (candidate: pool.Slot): Promise<pool.Slot> => {
              const fresh = pool.snapshot(s)
              if (slotStillValid(candidate, fresh)) return candidate
              const blocked = new Set<string>(exclude ?? [])
              blocked.add(candidate.model)
              const repicked = await pickWorkingSlot(fresh, neededContext, blocked)
              if (repicked) return repicked
              // No alternative. Don't dead-end a still-available slot that is only
              // over ceiling (overflow pick); only fail when the slot is unavailable.
              if (pool.isAvailable(s, candidate.model, fresh.cooling)) return candidate
              throw new NoRoutableSlotError(noRoutableSlotMessage(s, fresh))
            }

            slot = await revalidateOrRepick(slot)

            if (slot.lastResort) {
              // The paid tier is reached only after every free primary and standby
              // is unusable. It is auto-allowed — the gate is the rolling-hour cash
              // budget, not a dialog — and paidReserve: 0 disables it.
              if (paidCentsPerSlot <= 0) {
                throw new NoRoutableSlotError(`paid reserve is disabled (paidReserve=0); ${noRoutableSlotMessage(s, pool.snapshot(s))}`)
              }
              // Re-snapshot immediately before acquire (compare-and-acquire).
              const preAcquire = await revalidateOrRepick(slot)
              slot = preAcquire.lastResort ? preAcquire : preAcquire
              // If re-pick switched away from lastResort, handle as normal below.
              if (!slot.lastResort) {
                // fall through to normal path after paid-branch check
              } else {
                const claimSnap = pool.snapshot(s)
                const reserveSlots = s.slots.filter((sl) => sl.lastResort)
                const paidBudget = pool.paidBudgetCents(paidCentsPerSlot, reserveSlots.length)
                const paidSpent = pool.readPaidSpend(s).cents
                // Reserve one slot-unit per in-flight paid claim, so concurrent
                // spawns cannot all pass the same post-hoc `spent < budget` check.
                const paidSlotIndexes = new Set(reserveSlots.map((sl) => sl.index))
                const inFlightPaid = [...claimSnap.own.values(), ...claimSnap.siblings.flatMap((sib) => sib.claims)].filter((claim) =>
                  paidSlotIndexes.has(claim.k),
                ).length
                const reservation = pool.paidReservationCents(paidCentsPerSlot, slot, neededContext)
                if (paidSpent + inFlightPaid * paidCentsPerSlot + Math.max(0, reservation - paidCentsPerSlot) >= paidBudget) {
                  throw new NoRoutableSlotError(
                    `paid reserve hourly budget (${paidBudget}¢) reached (${paidSpent.toFixed(2)}¢ used, ${inFlightPaid} in flight); wait for it to roll over or raise paidReserve`,
                  )
                }
                const ordinal = Math.max(0, reserveSlots.findIndex((sl) => sl.index === slot.index))
                const paidVariant = `${requested}-${ordinal === 0 ? "paid" : `paid${ordinal + 1}`}`
                if (s.known.size > 0 && !s.known.has(paidVariant)) {
                  await warnOnce(`paid last-resort variant ${paidVariant} is missing from config; spawn left unchanged`)
                  return
                }
                await log("info", `routing ${requested} to the paid last resort ${slot.model} (${paidSpent.toFixed(2)}/${paidBudget}¢ this hour)`, {
                  slot: slot.index,
                  model: slot.model,
                  lastResort: true,
                })
                output.args.subagent_type = paidVariant
                const paidKey = pool.claimKey(input.sessionID, input.callID)
                pool.acquire(s, requested, slot, input.sessionID, paidKey, resumedChild)
                metrics.routed++
                spawns.set(paidKey, {
                  base: requested,
                  slot: slot.index,
                  model: slot.model,
                  t: Date.now(),
                  paid: true,
                  price: { input: slot.paidInput, output: slot.paidOutput },
                })
                return
              }
            }
            // Re-snapshot immediately before acquire (compare-and-acquire) for normal path.
            slot = await revalidateOrRepick(slot)
            if (slot.lastResort) {
              // A re-pick switched to a paid slot; re-run paid gate logic.
              if (paidCentsPerSlot <= 0) {
                throw new NoRoutableSlotError(`paid reserve is disabled (paidReserve=0); ${noRoutableSlotMessage(s, pool.snapshot(s))}`)
              }
              const claimSnap = pool.snapshot(s)
              const reserveSlots = s.slots.filter((sl) => sl.lastResort)
              const paidBudget = pool.paidBudgetCents(paidCentsPerSlot, reserveSlots.length)
              const paidSpent = pool.readPaidSpend(s).cents
              const paidSlotIndexes = new Set(reserveSlots.map((sl) => sl.index))
              const inFlightPaid = [...claimSnap.own.values(), ...claimSnap.siblings.flatMap((sib) => sib.claims)].filter((claim) =>
                paidSlotIndexes.has(claim.k),
              ).length
              const reservation = pool.paidReservationCents(paidCentsPerSlot, slot, neededContext)
              if (paidSpent + inFlightPaid * paidCentsPerSlot + Math.max(0, reservation - paidCentsPerSlot) >= paidBudget) {
                throw new NoRoutableSlotError(
                  `paid reserve hourly budget (${paidBudget}¢) reached (${paidSpent.toFixed(2)}¢ used, ${inFlightPaid} in flight); wait for it to roll over or raise paidReserve`,
                )
              }
              const ordinal = Math.max(0, reserveSlots.findIndex((sl) => sl.index === slot.index))
              const paidVariant = `${requested}-${ordinal === 0 ? "paid" : `paid${ordinal + 1}`}`
              if (s.known.size > 0 && !s.known.has(paidVariant)) {
                await warnOnce(`paid last-resort variant ${paidVariant} is missing from config; spawn left unchanged`)
                return
              }
              await log("info", `routing ${requested} to the paid last resort ${slot.model} (${paidSpent.toFixed(2)}/${paidBudget}¢ this hour)`, {
                slot: slot.index,
                model: slot.model,
                lastResort: true,
              })
              output.args.subagent_type = paidVariant
              const paidKey = pool.claimKey(input.sessionID, input.callID)
              pool.acquire(s, requested, slot, input.sessionID, paidKey, resumedChild)
              metrics.routed++
                spawns.set(paidKey, {
                base: requested,
                slot: slot.index,
                model: slot.model,
                t: Date.now(),
                paid: true,
                price: { input: slot.paidInput, output: slot.paidOutput },
              })
              return
            }
            const claimSnap = pool.snapshot(s)
            const variant = pool.agentFor(requested, slot.index)
            if (s.known.size > 0 && !s.known.has(variant)) {
              await warnOnce(`variant ${variant} missing from config; spawn left unchanged`)
              return
            }
            // The variant's NAME is deliberately absent from this line.
            //
            // This log is read by the very agent it routes. Printing "routed explore
            // -> explore" hands the model a valid-looking agent name in the exact
            // place it is deciding what to spawn, and a model that sees one copies
            // it straight back: `implement` 23 times, `implement` 20,
            // `explore` 12 -- one occurrence per routed spawn.
            // The slot index and the model say everything an operator needs and give
            // the model nothing to echo.
            await log("info", `routed ${requested} to slot ${slot.index} on ${slot.model}`, {
              slot: slot.index,
              weight: slot.weight,
              model: slot.model,
              ceiling: pool.slotCeiling(slot),
              load: (claimSnap.counts.get(slot.index) ?? 0) + 1,
            })
            output.args.subagent_type = variant
            // Invariant: a claim is held only for a rout that completes.
            const routeKey = pool.claimKey(input.sessionID, input.callID)
            pool.acquire(s, requested, slot, input.sessionID, routeKey, resumedChild)
            metrics.routed++
            spawns.set(routeKey, { base: requested, slot: slot.index, model: slot.model, t: Date.now() })
          })
          return
        }

        // A spawn the pool does NOT own (basic, expert -- anything with its own
        // hard-coded model) falls through here with nothing logged, because the
        // pool neither routed it nor claimed a slot. So when that pinned model
        // is cooling, the spawn is going to fail and the log says nothing about
        // why: the escalation agent simply "cancelled". Naming the model and the
        // reason is the difference between "expert is broken" and "expert's
        // provider is benched", and it is the only signal available -- a pinned
        // agent gets no cooldown-driven failover, so the bench is not survivable.
        const pinned = s.models.get(requested)
        const bench = pinned ? snap.cooling.get(pinned) : undefined
        if (pinned && bench) {
          await warnOnce(
            `${requested} runs ${pinned}, which is cooling (${bench.reason}, strike ${bench.strikes}) -- it cannot fail over, because only ${pool.BASES.join("/")} are pooled. Drop the model line from ${requested} to route it through the pool, or wait out the cooldown.`,
          )
        }
      } catch (error) {
        if (error instanceof NoRoutableSlotError) {
          metrics.noSlot++
          throw error
        }
        await log("error", `routing failed, spawn unchanged: ${String(error)}`)
      }
    },

    "tool.execute.after": async (input, output) => {
      // Edit-success reset is driven by the authoritative message.part.updated
      // completed/error status. The after-hook output has no failure indicator,
      // and passing true unconditionally let failed edits reset the step ceiling.
      if (input.tool !== "task") return
      scrubSlotNamesDeep(output)
      const key = pool.claimKey(input.sessionID, input.callID)
      const spawn = spawns.get(key)
      const claim = s.own.get(key)
      pool.release(s, key)
      if (claim) await log("info", `released ${claim.v} claim on ${claim.m} after task completion`, {
        base: claim.v,
        model: claim.m,
        slot: claim.k,
        session: input.sessionID,
      })
      // Paid spend is charged after the session, from the tokens it actually used
      // and the model's per-1M price carried on the lastresort line. If either is
      // unavailable, charge one slot-unit so the cash budget still bounds use.
      if (spawn?.paid) {
        try {
          const child = claim?.g
          const price = spawn.price ?? {}
          let msgs: unknown
          if (child) {
            try {
              msgs = await client.session
                .messages({ path: { id: child }, query: { directory } })
                .then((r) => r.data)
                .catch(() => undefined)
            } catch (error) {
              reportDebug("agent-pool.paid-usage", "could not read child messages for paid-spend accounting; charging the slot unit", { error })
              msgs = undefined
            }
          }
          const usage = pool.assistantUsage(
            Array.isArray(msgs)
              ? (msgs as Array<{
                  info?: { role?: string; providerID?: string; modelID?: string; tokens?: { input?: number; output?: number; reasoning?: number } }
                }>)
              : [],
          )
          // A claim can bind the wrong child under concurrent spawns; only charge
          // paid prices when the charged session's model matches the paid slot.
          const matched = usage.models.size === 0 || usage.models.has(spawn.model)
          const cost =
            matched && (usage.input > 0 || usage.output > 0)
              ? pool.paidCostCents({
                  inputTokens: usage.input,
                  outputTokens: usage.output,
                  inputPrice: Number(price.input),
                  outputPrice: Number(price.output),
                })
              : undefined
          const cents = cost === undefined || !Number.isFinite(cost) ? paidCentsPerSlot : cost
          const budget = pool.paidBudgetCents(paidCentsPerSlot, s.slots.filter((sl) => sl.lastResort).length)
          const spent = pool.recordPaidSpend(s, cents)
          await log("info", `paid spend ${cents.toFixed(2)}¢ (${spent.cents.toFixed(2)}/${budget}¢ this hour)`, {
            model: spawn.model,
            slot: spawn.slot,
            tokens: { input: usage.input, output: usage.output },
            matched,
          })
        } catch (error) {
          // Accounting must never break the hook or leak the claim (already released).
          await log("warn", `paid spend accounting failed: ${String(error)}`)
        }
      }
      const text = typeof output.output === "string" ? output.output : ""
      const { state, body } = taskResultBody(text)
      // A completed task result wraps the subagent's prose in <task_result>. That
      // prose can mention a cancellation ("Task cancelled", "task aborted") while
      // answering — about the pool, a log, or a report — so only a bare or
      // error-shaped output can be a cancellation signal; a completed envelope
      // never is. Reading the prose as one would mislabel a good answer as a
      // cancelled spawn and replace it with the no-cause message.
      const cancelledText = state !== "completed" && isCancelledText(text)
      const cancelled = abortReports.has(key) || cancelledText
      // A completed task with no text is a model failure, not a success. The
      // answer is wrapped in `<task …><task_result>…</task_result></task>`, so
      // check the BODY, not the raw string -- a blank answer is a full wrapper,
      // never "". Without this the slot keeps winning every small task and every
      // caller gets an empty result: the exact "routed only to slot N, and it
      // returns nothing" symptom. Bench the model so the next spawn takes
      // another slot; the strike backoff lengthens the window if it keeps
      // happening. Only `completed` counts: an `error` state is opencode's own
      // failure (a DB or transport fault) and must not bench a healthy model.
      const emptyResult = body.trim() === "" && (state === undefined || state === "completed")
      if (!cancelled && spawn && typeof output.output === "string" && emptyResult) {
        const strike = pool.recordStrike(s, spawn.model, "empty response")
        pool.recordFailure(s, {
          ts: Date.now(),
          source: "pool",
          base: undefined,
          slot: spawn.slot,
          model: spawn.model,
          session: input.sessionID,
          reason: "empty response",
          elapsedMs: Date.now() - spawn.t,
          released: true,
          detail: "task completed with an empty <task_result> body",
        })
        const seconds = strike ? Math.max(1, Math.round((strike.until - Date.now()) / 1000)) : 0
        await log("warn", `empty response from ${spawn.model} on slot ${spawn.slot}; benched ${seconds}s`)
        await markProviderDegradation(log, spawn.model, "empty response")
        output.output = `Task returned an empty response from ${spawn.model} (slot ${spawn.slot}); the model has been benched for ${seconds}s so the next spawn uses another slot.`
      }
      // Real text is the strongest proof a slot works: trust it for the preflight
      // TTL so the next spawn need not ask the same model again, and lift a
      // quarantine left by earlier failures. A recorded failure deletes the
      // verified entry, so this can only ever suppress a probe.
      if (!cancelled && spawn && body.trim() !== "") {
        s.verifiedAt.set(spawn.model, Date.now())
        const lifted = pool.clearQuarantine(s, [spawn.model])
        if (lifted.length > 0) {
          await log("info", `quarantine lifted for ${spawn.model} after a clean real task`, { model: spawn.model, slot: spawn.slot })
        }
      }
      const abortReport = abortReports.get(key)
      const report = abortReport ?? (cancelledText && observedErrors.has(key) ? observedAbortReport(key) : undefined)
      spawns.delete(key)
      if (!report) {
        if (cancelledText && !text.startsWith(cancelledPrefix)) {
          recordNoCause(key, input.sessionID, input.callID, spawn, text)
          output.output = fallbackCancelledMessage(input.sessionID, input.callID, spawn)
        }
        return
      }
      if (abortReport) abortReports.delete(key)
      pool.recordFailure(s, {
        ts: Date.now(),
        source: "pool",
        base: undefined,
        slot: report.slot,
        model: report.model,
        session: input.sessionID,
        reason: report.kind,
        elapsedMs: report.elapsedMs,
        released: report.released,
        detail: report.message,
      })
      const detail = [
        `Task Cancelled by LaCode: ${report.message}`,
        `slot ${report.slot}; model ${report.model}; elapsed ${report.elapsedMs}ms; failure ${report.kind}; claim ${report.released ? "released" : "held"}`,
      ].join("\n")
      // Replace opencode's dead end rather than appending to it, so a plain
      // "Task cancelled" is not reachable for an abort this plugin caused. This
      // only covers a spawn that completed before the abort landed; cancelled
      // spawns are handled by the event hook.
      output.output = cancelledText ? detail : text ? `${text}\n\n${detail}` : detail
    },

    tool: {
      pool_recheck: tool({
        description:
          "Probe the models the pool has benched and re-admit the ones that answer. Each probe is a real request on that exact model, so it settles what a cooldown can only guess: if the model replies, its cooldown is cleared and it is back in the pool; if it is still limited, the existing cooldown stands; if the provider does not serve it at all, it is benched so routing stops choosing it. Pass `models` to validate those even when they are not cooling. Call it after editing the pool, after resetting a quota in the provider's own console, when the pool feels short of capacity, or to check now instead of waiting for the next automatic pass.",
        args: {
          models: tool.schema
            .array(tool.schema.string())
            .optional()
            .describe("Model ids to validate, as provider/model-id. Omit to probe only the models that are cooling."),
        },
        async execute(args) {
          await refreshProviders(true)
          const models = args?.models
          const report = models && models.length > 0 ? await runValidation(models) : await runProbe(undefined, { force: true })
          return { title: `agent-pool: ${reportTitle(report)}`, output: reportText(report) }
        },
      }),

      pool_status: tool({
        description:
          "Internal pool diagnostics: live load across every opencode process, per free model and per agent type, each slot's load against its ceiling, the next slot, and cooling/quarantine state. Internal-only (not registered for model/tool exposure).",
        args: {},
        async execute() {
          await refreshProviders(true)
          pool.refreshCatalog(s, serverUrl)
          const slots = pool.ensureSlots(s, (m) => void warnOnce(m))
          const snap = pool.snapshot(s)
          const pass = pool.poolPass(s, snap)
          const usability = pool.poolUsability(s, snap)
          const now = Date.now()
          // Load is per SLOT, not per model: the same model may occupy two lines
          // with independent budgets, and grouping by model would merge them.
          const bySlot = new Map<number, { total: number; bases: Map<string, number> }>()
          const add = (k: number, base: string) => {
            const entry = bySlot.get(k) ?? { total: 0, bases: new Map() }
            entry.total++
            entry.bases.set(base, (entry.bases.get(base) ?? 0) + 1)
            bySlot.set(k, entry)
          }
          for (const claim of snap.own.values()) add(claim.k, claim.v)
          for (const sibling of snap.siblings) for (const claim of sibling.claims) add(claim.k, claim.v)

          // Which slot the next pooled spawn would actually take, so a surprising routing
          // decision can be read off the status instead of guessed at from load alone.
          const next = pool.pickSlot(s, snap)
          const line = (slot: pool.Slot) => {
            const entry = bySlot.get(slot.index)
            const users = entry && entry.bases.size > 0 ? [...entry.bases].map(([b, n]) => `${b}x${n}`).join(" ") : "idle"
            const strike = snap.cooling.get(slot.model)
            const status = s.catalog.get(slot.model)
            const untilClock = strike ? new Date(strike.until).toISOString().slice(11, 19) + "Z" : ""
            const notes = [
              strike ? `UNAVAILABLE (COOLING ${Math.ceil((strike.until - now) / 1000)}s left, until ${untilClock}, ${strike.reason}, strike ${strike.strikes})` : "",
              !pool.providerReady(s, slot.model)
                ? `UNAVAILABLE (provider-unconfigured: ${pool.providerOf(slot.model)}; run \`opencode auth login ${pool.providerOf(slot.model)}\`)`
                : "",
              status && status !== "active" && status !== "unknown" ? `catalog:${status}` : "",
            ].filter(Boolean)
            const marker = next && slot.index === next.index ? " <- next" : ""
            // load/ceiling: the ceiling is the slot's max parallel sessions (its
            // weight unless a larger ceiling is configured). A FULL slot is only
            // used again once no other slot is both available and under its ceiling.
            const load = entry?.total ?? 0
            const ceiling = pool.slotCeiling(slot)
            const atCeiling = !pool.underCeiling(slot, snap.counts)
            const cap = ceiling === slot.weight ? `w${slot.weight}` : `w${slot.weight} c${ceiling}`
            const tier = slot.lastResort ? " [last-resort]" : slot.standby ? " [standby]" : ""
            return `  slot ${slot.index} ${cap}  ${slot.model}${tier}  load=${load}/${ceiling}${atCeiling ? " FULL" : ""}${marker}  [${users}${notes.length ? "; " + notes.join("; ") : ""}]`
          }

          const total = [...snap.counts.values()].reduce((sum, n) => sum + n, 0)
          const reserveSlots = slots.filter((slot) => slot.lastResort)
          const standbySlots = slots.filter((slot) => slot.standby)
          // Structure/contract health is about the primary pool only. Standby and
          // last-resort are separate tiers (excluded by the refresher/selector too),
          // so they must not inflate the slot count or break head/tail checks.
          const normalSlots = slots.filter((slot) => !slot.lastResort && !slot.standby)
          const activeStandbys = standbySlots.filter((slot) => !snap.cooling.has(slot.model) && !s.quarantine.has(slot.model)).length
          const quarantinedNow = [...s.quarantine.values()]
          const coolingNow = [...snap.cooling.entries()].filter(([, st]) => st.until > now)
          const degradedProviders = [...new Set(coolingNow.filter(([, st]) => st.reason === pool.PROVIDER_DEGRADED_REASON).map(([model]) => pool.providerOf(model)))]
          // Effective capacity per shared quota group. A bucket with one slot is
          // just that model and is not repeated here.
          const buckets = new Map<string, { seats: number; slots: number; cooling: boolean }>()
          for (const slot of slots) {
            const name = pool.slotBucket(slot)
            const entry = buckets.get(name) ?? { seats: 0, slots: 0, cooling: false }
            entry.seats += pool.slotCeiling(slot)
            entry.slots++
            if (snap.cooling.has(slot.model)) entry.cooling = true
            buckets.set(name, entry)
          }
          const sharedBuckets = [...buckets].filter(([, entry]) => entry.slots > 1)
          // Judged by the reaper's own rule, not a restatement of it: the status
          // and the sweep must describe the same rule, or a claim the status
          // calls healthy is one the reaper is about to condemn.
          const verdicts = [...snap.own.values()].map((claim) => pool.condemnReason(s, claim, now))
          const hung = verdicts.filter((verdict) => verdict === "hung").length
          const overran = verdicts.filter((verdict) => verdict === "overran").length
          const stalled = verdicts.filter((verdict) => verdict === "stalled").length

          return {
            title: `agent-pool: ${total} task(s) in flight, ${coolingNow.length} model(s) cooling`,
            output: [
              `shared pool over ${normalSlots.length} slot(s)${reserveSlots.length ? ` + ${reserveSlots.length} paid last-resort` : ""} from ${s.origin}; state ${pass}; bases: ${pool.BASES.join(", ")}\nordered fill in declaration order: a later slot is the implicit fallback for the ones before it and is used only when every earlier usable slot is at its weight (its per-pass budget); when all are at their ceiling the overflow goes to the least-loaded usable slot, preferring a different provider. Saturated primaries also admit standbys for the overflow. The paid last-resort tier is offered only when zero free slot is routable and the mode is on; it is auto-allowed and bounded by the rolling-hour cash budget. Capacity is the sum of the ceilings; weight alone is the per-pass budget (FULL = at ceiling).`,
              ...(reserveSlots.length
                ? [
                    `paid last resort: ${reserveSlots.map((slot) => `${slot.model} (w${slot.weight})`).join(", ")} — ${
                      paidCentsPerSlot > 0 ? `auto-allow, budget ${pool.paidBudgetCents(paidCentsPerSlot, reserveSlots.length)}¢/h (${pool.readPaidSpend(s).cents.toFixed(2)}¢ used), after standbys` : "disabled (paidReserve=0), after standbys"
                    }`,
                  ]
                : []),
              ...(standbySlots.length
                ? [`standby: ${standbySlots.length} declared, ${activeStandbys} available (used only to replace trigger-blocked primary capacity)`]
                : []),
              `usable: ${usability.usable}/${usability.total} free slot(s) (${Math.round(usability.ratio * 100)}%)${s.survival ? " — SURVIVAL MODE" : ""}; spawns attempted ${metrics.attempted}, routed ${metrics.routed}, no-slot ${metrics.noSlot}, limit failovers ${metrics.limitFailovers}, cancelled no-cause ${metrics.cancelledNoCause}`,
              ...(quarantinedNow.length
                ? [`quarantined: ${quarantinedNow.map((q) => `${q.model} (${q.strikes} strikes, ${q.reason})`).join("; ")} — retried by the next refresh`]
                : []),
              ...(injectedSlotCount !== undefined && s.slots.length > injectedSlotCount
                ? [`restart required: ${s.slots.length - injectedSlotCount} slot(s) declared but not routable until opencode restarts`]
                : []),
              ...(next
                ? []
                : ["next: none - no routable slot; every slot is cooling, catalog-retired, or provider-unconfigured. A spawn will fail explicitly instead of routing."]),
              ...(sharedBuckets.length
                ? [`buckets: ${sharedBuckets.map(([name, entry]) => `${name} ${entry.seats} seat(s)${entry.cooling ? " COOLING" : ""}`).join("; ")}`]
                : []),
              ...(degradedProviders.length
                ? [`provider degraded: ${degradedProviders.join(", ")} (flat window; a probe re-admits a model when it answers)`]
                : []),
              ...slots.map(line),
              (() => {
                const goContract = pool.providerAvailable(s, "opencode-go") && slots.some((slot) => slot.model.startsWith("opencode-go/"))
                return poolHealthLines(normalSlots, now, goContract, configDir, lastRefreshStatus)
              })(),
              "",
              "by process:",
              `  ${s.id} (this process): ${snap.own.size} claim(s)`,
              ...snap.siblings.map((sibling) => `  ${sibling.id}: ${sibling.claims.length} claim(s)`),
              "",
              `${total} claim(s) in flight across ${snap.siblings.length + 1} process(es).`,
              `hung past ${Math.round(pool.STUCK_MIN_AGE_MS / 60000)}min with ${Math.round(pool.STUCK_IDLE_MS / 60000)}min silence: ${hung} (auto-aborted); reaped total: ${s.reaped}.`,
              `stalled with no meaningful progress for ${Math.round(pool.STALL_PROGRESS_MS / 60000)}min: ${stalled} (auto-aborted).`,
              `overran past ${Math.round(pool.MAX_CLAIM_AGE_MS / 60000)}min: ${overran} (auto-aborted).`,
              `watchdog alive: last sweep ${s.lastSweep ? `${Math.max(0, Math.round((now - s.lastSweep) / 1000))}s ago` : "never"} (every ${Math.round(reapMs / 1000)}s).`,
              // When the cooled models were last USED rather than inferred, because
              // "still cooling" and "nobody has actually asked it lately" are
              // different situations and this is the line that tells them apart.
              probeMs > 0
                ? `cooldown probe: last ${
                    s.lastProbe
                      ? `${Math.max(0, Math.round((now - s.lastProbe) / 1000))}s ago`
                      : coolingNow.length > 0
                        ? "never in this process (cooldowns came from disk)"
                        : "never (nothing has been cooling)"
                  }, every ${Math.round(probeMs / 60000)}m while a session was active in the last ${Math.round(idleGateMs / 60000)}m.`
                : "cooldown probe: off (probeMs: 0).",
              watchMs > 0
                ? `pool config watch: ${sources.join(", ")} every ${watchMs}ms; a change reloads the slot table and validates every slot.`
                : "pool config watch: off (watchMs: 0).",
              coolingNow.length === 0
                ? "no models cooling down."
                : `unavailable/cooling: ${coolingNow.map(([m, st]) => `${m} for ${Math.ceil((st.until - now) / 1000)}s`).join(", ")}`,
              (() => {
                const recent = pool.readFailures(s, 5)
                if (recent.length === 0) {
                  return "recent failures: none recorded"
                }
                const all = pool.readFailures(s, 1000)
                const total = all.length
                const fmtAge = (ts: number) => {
                  const diff = Math.max(0, Date.now() - ts)
                  const sAge = Math.floor(diff / 1000)
                  if (sAge < 60) return `${sAge}s`
                  const mAge = Math.floor(sAge / 60)
                  if (mAge < 60) return `${mAge}m`
                  const hAge = Math.floor(mAge / 60)
                  if (hAge < 24) return `${hAge}h`
                  const dAge = Math.floor(hAge / 24)
                  return `${dAge}d`
                }
                const lines = [`recent failures: ${total} recorded in ${s.dir}/failures.jsonl`]
                const ordered = [...recent].reverse()
                for (const rec of ordered) {
                  const age = fmtAge(rec.ts)
                  const slot = rec.slot === undefined || rec.slot === null ? "-" : rec.slot
                  const model = rec.model
                  const reason = rec.reason
                  const source = rec.source
                  const suffix = source === "observed" ? " (unclassified)" : ""
                  lines.push(`  ${age} ago  slot ${slot} ${model}  ${reason}  [${source}]${suffix}`)
                }
                return lines.join("\n")
              })(),
            ].join("\n"),
          }
        },
      }),
    },

    dispose: async () => {
      clearInterval(timer)
      if (probeTimer) clearInterval(probeTimer)
      if (expiryTimer) clearInterval(expiryTimer)
      if (survivalTimer) clearInterval(survivalTimer)
      if (refreshStatusTimer) clearInterval(refreshStatusTimer)
      if (reloadTimer) clearTimeout(reloadTimer)
      for (const t of fallbackTimers.values()) clearTimeout(t)
      fallbackTimers.clear()
      pendingCancelledParts.clear()
      for (const source of sources) unwatchFile(source, scheduleReload)
      s.own.clear()
      // Drop the per-session bookkeeping with the claims: nothing can be running
      // once the hooks are gone, and these are the two maps that would otherwise
      // be the last to be released. See pool.pruneSessions.
      s.activity.clear()
      s.progress.clear()
      s.children.clear()
      // Publish the empty set so this process's claims stop counting as load for
      // every sibling the moment it exits. Clearing memory alone left the claims
      // in `claims.<id>.json`, so a dead process's "locks" outlived it until the
      // TTL -- the pool reported slots as busy that nobody was using.
      pool.publish(s)
    },
  }
})