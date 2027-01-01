#!/usr/bin/env node
// Refreshable pool builder; the installed systemd timer runs it every 12 hours.
//
// Reads the scorer's output (~/.config/lacode/model-scores.json) and proposes a
// rewritten ~/.config/lacode/pool.txt. It never partially writes and never
// writes on a fail-closed condition.
//
// Layout:
//   1. opencode-go head, up to 3 models, weights 4/3/3, sorted by score
//   2. provider-diverse T2 middle: best model from each provider first, then a
//      second slot only for per-model providers (shared max 1 slot); weights
//      w2 only for normal quota class score >= 70 else w1, second slot always w1
//   3. opencode free tail, up to 2 models, weight 3, with b:opencode, last
//
// Total primary slots <= POOL_SIZE (10). Shared/unknown T2 providers carry a
// b:<provider> token so one quota death benches all sibling slots together.
//
// This file ships as source and must run with plain `node` (ESM, no TS).

import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import { execFileSync, spawn } from "node:child_process"
import { createRequire } from "node:module"
import { homedir, tmpdir, userInfo } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { c, createSpinner, isTTY, symbols } from "./cli-display.mjs"
import { fetchProviderStatus, statusDeprioritizedProviders } from "./provider-status.mjs"
import {
  POOL_SIZE,
  bucketToWriteFor,
  isTransientFailure,
  observedHardFailureModels,
  parsePoolSlots,
  poolStructureValid,
  providerOf,
  selectStandbys,
  applyProviderDiversity,
} from "./pool-selection.mjs"

const HOME = homedir()
const PACKAGE_ROOT = dirname(dirname(fileURLToPath(import.meta.url)))

/**
 * Models with a recent observed hard failure in the agent-pool failure log.
 * The plain scan cannot see an agent-only protocol rejection, so this is the
 * signal that keeps such a model from being selected again.
 */
export function observedExclusions(home = HOME, now = Date.now()) {
  try {
    const dataHome = process.env.XDG_DATA_HOME || join(home, ".local", "share")
    const path = join(dataHome, "opencode", "agent-pool", "failures.jsonl")
    return observedHardFailureModels(existsSync(path) ? readFileSync(path, "utf8").split("\n") : [], now)
  } catch {
    return new Set()
  }
}
export const DEFAULT_SCORES_PATH = join(HOME, ".config", "lacode", "model-scores.json")
export const DEFAULT_POOL_PATH = join(HOME, ".config", "lacode", "pool.txt")
export const SYSTEMD_USER_DIR = (home = HOME) => join(home, ".config", "systemd", "user")
export const STABLE_LIB_DIR = (home = HOME) => join(home, ".local", "lib", "lacode")
export const STABLE_SCRIPT = (home = HOME) => join(STABLE_LIB_DIR(home), "refresh-pool.mjs")
export const STABLE_SCORER = (home = HOME) => join(STABLE_LIB_DIR(home), "score-models.mjs")
export const STABLE_SELECTION = (home = HOME) => join(STABLE_LIB_DIR(home), "pool-selection.mjs")
export const STABLE_STATUS = (home = HOME) => join(STABLE_LIB_DIR(home), "provider-status.mjs")
export const STABLE_DISPLAY = (home = HOME) => join(STABLE_LIB_DIR(home), "cli-display.mjs")
export const STABLE_PROBE_RESULT = (home = HOME) => join(STABLE_LIB_DIR(home), "probe-result.mjs")
export const STABLE_PROVIDER_MANIFEST = (home = HOME) => join(STABLE_LIB_DIR(home), "provider-manifest.mjs")
export const STABLE_PROVIDER_MANIFEST_JSON = (home = HOME) => join(STABLE_LIB_DIR(home), "provider-manifest.json")
export const REFRESH_SERVICE_NAME = "lacode-refresh-pool.service"
export const REFRESH_TIMER_NAME = "lacode-refresh-pool.timer"

/**
 * A refresh must never replace a working pool with a degenerate one. When the
 * new selection falls below the keep threshold, the previous pool.txt is left
 * untouched, the failure is logged loudly, and a fast retry is scheduled.
 * The threshold is half the previous pool (rounded down), with a floor of
 * MIN_POOL_SLOTS so a thin-but-real pool is still protected.
 */
export const MIN_POOL_SLOTS = 4
/** Degraded recheck cadence. Long enough not to hammer; short enough that a
 * model which recovers before its stated window is still noticed. */
export const DEGRADED_RETRY_S = 15 * 60
/** Absolute ceiling for a scheduled retry (also guards jitter). */
export const MAX_RETRY_DELAY_S = 24 * 60 * 60

const REFRESH_LOCK_DIR = join(HOME, ".config", "lacode", "refresh.lock")
const REFRESH_LOCK_STALE_MS = 60 * 60 * 1000

const REFRESH_STATUS_FILE = (home = HOME) => join(home, ".config", "lacode", "refresh.status.json")

// Mirrors src/lib/desktop-notify.ts helper resolution/argv (minimal, standalone).
// Kept in refresh-pool.mjs so this script runs with plain node (no TS import).
function notifyHelperArgv(helper, title, message, urgency = "normal", icon = "utilities-terminal", sound = "none") {
  const name = basename(helper)
  return name === "lacode" || name === "lacode.js"
    ? ["notify", title, message, urgency, icon, sound]
    : [title, message, urgency, icon, sound]
}

function findNotifyHelper() {
  const home = process.env.HOME ?? HOME
  const candidates = [
    process.env.OC_NOTIFY_HELPER,
    join(home, "bin", "lacode"),
    join(PACKAGE_ROOT, "dist", "lacode.js"),
    join(PACKAGE_ROOT, "bin", "lacode"),
    join(home, "bin", "oc-notify"),
    join(PACKAGE_ROOT, "bin", "oc-notify"),
  ].filter((candidate) => typeof candidate === "string" && candidate.length > 0)
  for (const candidate of candidates) {
    try {
      if (existsSync(candidate)) return candidate
    } catch {}
  }
  return undefined
}

export const desktopNotifySuppressed = (env = process.env) => Boolean(env.NODE_TEST_CONTEXT) && !env.OC_NOTIFY_HELPER

function notifyDesktop(title, message) {
  if (desktopNotifySuppressed()) return false
  try {
    const helper = findNotifyHelper()
    if (!helper) return false
    const argv = notifyHelperArgv(helper, title, message)
    // Fire-and-forget: match desktop-notify.ts (spawn helper directly, detached, unref'd).
    const child = spawn(helper, argv, { stdio: "ignore", detached: true, env: process.env })
    child.unref()
    return true
  } catch {
    return false
  }
}

function readStatusSummary(poolPath) {
  try {
    const current = poolSlotCount(readTextFile(poolPath))
    return { currentSlots: current }
  } catch {
    return {}
  }
}

export function truncateReason(reason, max = 120) {
  const text = String(reason ?? "unknown reason").replace(/\s+/g, " ").trim()
  if (!text) return "unknown reason"
  if (text.length <= max) return text
  return text.slice(0, Math.max(0, max - 1)).trimEnd() + "…"
}

export function compactRefreshSummary({
  kind, // "done" | "unchanged" | "failed"
  oldSlots,
  newSlots,
  limitedCount = 0,
  retrySeconds,
  warningCount = 0,
  reason,
  failKind, // "scorer" | "refused"
} = {}) {
  const limited = Math.max(0, Number(limitedCount) || 0)
  const warnings = Math.max(0, Number(warningCount) || 0)
  const retryMin = Number.isFinite(retrySeconds) && retrySeconds > 0 ? Math.max(1, Math.round(retrySeconds / 60)) : undefined
  const retryScheduled = Number.isFinite(retrySeconds) && retrySeconds > 0

  if (kind === "failed") {
    const short = truncateReason(reason, 120)
    const prefix =
      failKind === "scorer"
        ? `Pool refresh failed: scorer failed (${short}).`
        : `Pool refresh failed: refresh refused (${short}).`
    if (retryScheduled) return `${prefix} Previous pool kept; retry scheduled.`
    return `${prefix} Previous pool kept.`
  }

  const head = kind === "unchanged" ? `Pool unchanged: ${newSlots} slots` : `Pool updated: ${oldSlots} → ${newSlots} slots`
  const parts = [head]
  if (limited > 0) parts.push(`${limited} model(s) limited`)
  if (retryMin) parts.push(`retry in ${retryMin} min`)
  if (warnings > 0) parts.push(`${warnings} warning(s)`)
  return parts[0] + (parts.length > 1 ? `; ${parts.slice(1).join("; ")}` : "") + "."
}

function refreshTerminalBody(reason, context = {}) {
  const retrySeconds = Number.isFinite(context?.retrySeconds) ? context.retrySeconds : undefined
  return compactRefreshSummary({
    kind: "failed",
    reason,
    failKind: context?.kind === "scorer" ? "scorer" : "refused",
    retrySeconds,
  })
}

export function writeRefreshStatus(phase, summary, home = HOME) {
  const statusPath = REFRESH_STATUS_FILE(home)
  const payload = {
    phase,
    at: new Date().toISOString(),
    pid: process.pid,
    ...(summary ? { summary } : {}),
  }
  try {
    atomicWriteSimple(statusPath, `${JSON.stringify(payload, null, 2)}\n`)
  } catch {
    // Status reporting must never affect refresh.
  }
}

export function emitRefreshEvent(phase, { title, body, summary, notify = true, home = HOME } = {}) {
  writeRefreshStatus(phase, summary ?? body ?? "", home)
  if (!notify) return
  notifyDesktop(title, body)
}

/**
 * One refresh at a time. The 12-hourly service and a transient retry timer can
 * otherwise overlap and race on model-scores.json. A killed run leaves the lock
 * behind, so a live PID keeps it only for an hour; a dead PID or a stale lock is
 * reclaimed by the next run.
 */
function acquireRefreshLock() {
  const take = () => {
    // Ensure the parent exists (a fresh HOME, or the stable systemd copy before
    // the plugin has ever started) but keep the lock directory's own creation
    // non-recursive: mkdir with `recursive` succeeds on an existing directory,
    // which would let two refreshes run at once.
    mkdirSync(dirname(REFRESH_LOCK_DIR), { recursive: true })
    mkdirSync(REFRESH_LOCK_DIR)
    writeFileSync(join(REFRESH_LOCK_DIR, "pid"), String(process.pid))
    return true
  }
  try {
    return take()
  } catch {}
  try {
    const stat = statSync(REFRESH_LOCK_DIR)
    let pid = 0
    try {
      pid = Number(readFileSync(join(REFRESH_LOCK_DIR, "pid"), "utf8"))
    } catch {}
    let alive = false
    if (Number.isFinite(pid) && pid > 0) {
      try {
        process.kill(pid, 0)
        alive = true
      } catch {}
    }
    if (alive && Date.now() - stat.mtimeMs < REFRESH_LOCK_STALE_MS) return false
    rmSync(REFRESH_LOCK_DIR, { recursive: true, force: true })
    return take()
  } catch {
    return false
  }
}

function releaseRefreshLock() {
  try {
    rmSync(REFRESH_LOCK_DIR, { recursive: true, force: true })
  } catch {}
}

function phaseHeading(text) {
  if (!isTTY) return
  console.error(c.bold(c.cyan(symbols.arrow + " " + text)))
}

const isSlotLine = (line) => {
  const stripped = String(line).split("#")[0].trim()
  return stripped.length > 0 && stripped.includes("/")
}

/** The marker that starts the legacy fallback section; still recognised by the
 * runtime parser, which folds its entries into the single ordered slot list. */
export const FALLBACK_MARKER = "# --- fallback ---"

function splitHeaderAndSlots(text) {
  const lines = String(text ?? "").split(/\r?\n/)
  // Drop a single trailing empty element produced by a final newline so we can
  // reason about the file's logical lines; we re-add a final newline on output.
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop()
  let first = -1
  for (let i = 0; i < lines.length; i++) {
    if (isSlotLine(lines[i])) { first = i; break }
  }
  if (first === -1) return { header: lines, slots: [] }
  return { header: lines.slice(0, first), slots: lines.slice(first) }
}

function refreshComment(now, scoresGeneratedAt, goMode) {
  const when = now instanceof Date ? now.toISOString() : String(now)
  const gen = scoresGeneratedAt ? ` (scores generated ${scoresGeneratedAt})` : ""
  const layout = goMode
    ? "opencode-go head first (w4/w3/w3), provider-diverse middle (w1/w2), opencode tail last (up to 2, w3)."
    : "score-ranked provider-diverse models (w1/w2), opencode tail last (up to 2, w3)."
  return `# Refreshed ${when} from model-scores.json${gen}: ${layout}`
}

function withRefreshComment(headerLines, comment) {
  const kept = headerLines.filter((line) => !/^#\s*Refreshed\b/.test(String(line)))
  // The header includes the blank separator before the slots, so trim trailing
  // blanks or every run would prepend one more and the file would grow an
  // unbounded run of empty lines.
  while (kept.length > 0 && String(kept[kept.length - 1]).trim() === "") kept.pop()
  return [...kept, comment]
}

function formatGeneratedLine(model, weight, bucket, context, ceiling, paidInput, paidOutput, warnings) {
  const provider = providerOf(model)
  const tierMax = provider === "opencode-go" || provider === "opencode" ? 4 : 2
  const raw = Number(weight)
  const rounded = Number.isFinite(raw) ? Math.round(raw) : 1
  const safeWeight = Math.max(1, Math.min(tierMax, rounded))
  if (Number.isFinite(raw) && safeWeight !== raw && Array.isArray(warnings)) {
    warnings.push(`clamped slot weight for ${model} from ${weight} to ${safeWeight}`)
  }
  const parts = [String(model), String(safeWeight)]
  // A ceiling equal to the weight is the default (one pass), so it is not printed.
  if (Number.isFinite(Number(ceiling)) && Number(ceiling) > safeWeight) parts.push(`ceil:${Math.round(Number(ceiling))}`)
  if (context != null && Number.isFinite(Number(context))) parts.push(`c:${Math.round(Number(context))}`)
  if (bucket) parts.push(`b:${bucket}`)
  // Paid-reserve price (per 1M tokens) travels with the line so the runtime can
  // charge the cash budget without reading model-scores.json.
  if (Number.isFinite(Number(paidInput))) parts.push(`in:${Number(paidInput)}`)
  if (Number.isFinite(Number(paidOutput))) parts.push(`out:${Number(paidOutput)}`)
  return parts.join("  ")
}

/**
 * The standby section of the current pool, verbatim (marker included), stopping
 * before the paid last-resort lines (which are regenerated from scores).
 *
 * Standbys are static capacity that the scan does not select, so a rewrite must
 * carry them forward or a scheduled refresh would silently delete the whole
 * standby tier.
 */
function extractStandbyBlock(text) {
  const lines = String(text ?? "").split(/\r?\n/)
  const start = lines.findIndex((line) => /^(?:#\s*-*\s*standby(?:\s+slots)?\s*-*|\[standby\])$/i.test(line.trim()))
  if (start < 0) return []
  const block = []
  for (let i = start; i < lines.length; i++) {
    const line = lines[i]
    if (/(?:^|\s)lastresort(?:\s|$)/i.test(line)) break
    block.push(line)
  }
  while (block.length > 0 && String(block[block.length - 1]).trim() === "") block.pop()
  return block
}

/**
 * Pure builder. Throws on every fail-closed condition; never touches the filesystem.
 *
 * @param {{ scores: any, currentPoolText: string, now?: Date|string }} input
 * @returns {{ text: string, slots: string[], warnings: string[], chosen: { selected: string[] } }}
 */
export function buildPool(input) {
  const scores = input?.scores
  if (!scores || typeof scores !== "object" || !Array.isArray(scores.providers) || !Array.isArray(scores.selection)) {
    throw new Error("score file is missing or invalid (expected { providers: [...], selection: [...] })")
  }
  const validSelection = (entry) =>
    entry &&
    typeof entry.model === "string" &&
    entry.model.includes("/") &&
    typeof entry.weight === "number" &&
    Number.isFinite(entry.weight) &&
    entry.weight > 0
  const excluded = new Set(input?.excludedModels ?? [])
  const enforceDiversity = input?.enforceDiversity === true
  let selection = scores.selection.filter((entry) => validSelection(entry) && !excluded.has(entry.model))
  if (selection.length === 0) {
    throw new Error("score file has no selected models; refusing to write pool.txt")
  }
  // Carry a configured ceiling forward. The pool is one ordered list now: there
  // is no secondary/fallback tier to emit or preserve.
  const currentSlots = parsePoolSlots(input?.currentPoolText ?? "")
  const currentByModel = new Map(currentSlots.map((slot) => [slot.model, slot]))
  const ceilingOf = (entry) => entry.ceiling ?? currentByModel.get(entry.model)?.ceiling
  const warnings = Array.isArray(scores.warnings) ? scores.warnings : []
  if (excluded.size > 0) {
    warnings.push(`excluded ${excluded.size} observed hard-failure model(s): ${[...excluded].join(", ")}`)
  }
  if (enforceDiversity) {
    const diverse = applyProviderDiversity(selection)
    if (diverse.removed.length > 0) {
      selection = diverse.selection
      warnings.push(
        `provider diversity cap removed ${diverse.removed.length} slot(s): ${diverse.removed.map((entry) => `${entry.model} (w${entry.weight})`).join(", ")}`,
      )
    }
  }
  if (selection.length > POOL_SIZE) {
    const removed = []
    for (let i = selection.length - 1; i >= 0 && selection.length > POOL_SIZE; i--) {
      const provider = providerOf(selection[i].model)
      if (provider === "opencode-go" || provider === "opencode") continue
      removed.push(selection[i].model)
      selection.splice(i, 1)
    }
    if (removed.length > 0) {
      warnings.push(`trimmed ${removed.length} excess primary slot(s) to fit ${POOL_SIZE}: ${removed.join(", ")}`)
    }
  }
  const primaryProviders = new Set(selection.map((entry) => providerOf(entry.model)))
  const primaryModels = new Set(selection.map((entry) => entry.model))
  // Paid last resort: up to two lines, after the standby block. Never part of
  // `selection`. Always written when the scan found winners so the tier stays
  // warm; `paidReserve` (the hourly cap) is a runtime gate, 0 = disabled.
  const paidWinners = (Array.isArray(scores?.paidReserve?.winners)
    ? scores.paidReserve.winners
    : scores?.paidReserve?.winner
      ? [scores.paidReserve.winner]
      : [])
    .filter((winner) => winner && typeof winner.model === "string" && winner.model.includes("/"))
    .filter((winner) => !enforceDiversity || !primaryProviders.has(providerOf(winner.model)))
    .slice(0, 2)
  const paidWinnerModels = new Set(paidWinners.map((winner) => winner.model))
  const paidWinnerProviders = new Set(enforceDiversity ? paidWinners.map((winner) => providerOf(winner.model)) : [])
  if (enforceDiversity) {
    const droppedPaid = (Array.isArray(scores?.paidReserve?.winners)
      ? scores.paidReserve.winners
      : scores?.paidReserve?.winner
        ? [scores.paidReserve.winner]
        : [])
      .filter((winner) => winner && typeof winner.model === "string" && winner.model.includes("/") && primaryProviders.has(providerOf(winner.model)))
    if (droppedPaid.length > 0) {
      warnings.push(`paid reserve shares a provider with the free pool (${droppedPaid.map((winner) => winner.model).join(", ")}); keeping it out of the regenerated reserve`)
    }
  }
  const { header } = splitHeaderAndSlots(input?.currentPoolText ?? "")
  const existingStandby = extractStandbyBlock(input?.currentPoolText ?? "")
  // Drop dead, duplicate, or reserved-provider standby entries before the
  // never-shrink comparison. Same-provider standbys are allowed; primary/paid
  // models and paid-winner providers are not.
  const existingStandbyFiltered = (() => {
    const kept = existingStandby.filter((line) => {
      const parsed = parsePoolSlots(line)
      if (parsed.length === 0) return true
      if (parsed.some((entry) => excluded.has(entry.model))) return false
      if (parsed.some((entry) => primaryModels.has(entry.model) || paidWinnerModels.has(entry.model))) return false
      if (enforceDiversity && parsed.some((entry) => paidWinnerProviders.has(providerOf(entry.model)))) return false
      return true
    })
    return kept.some((line) => parsePoolSlots(line).length > 0) ? kept : []
  })()
  const outSlots = selection.map((entry) =>
    formatGeneratedLine(
      entry.model,
      entry.weight,
      entry.bucket ?? bucketToWriteFor(entry.model),
      entry.context,
      ceilingOf(entry),
      undefined,
      undefined,
      warnings,
    ),
  )
  const reserve = paidWinners.map(
    (winner) =>
      `${formatGeneratedLine(winner.model, 2, undefined, winner.context, undefined, winner.input, winner.output, warnings)}  lastresort`,
  )
  // Populate the standby tier from the scan, excluding the primaries and paid
  // models. A scan that yields fewer standbys than the current file keeps the
  // current block (never shrink on a degraded scan), mirroring US-41.
  const excludeStandby = new Set([...selection.map((entry) => entry.model), ...paidWinners.map((winner) => winner.model), ...excluded])
  // Standbys may share a provider with primary slots: a spare model on the same
  // provider is still useful backup capacity (especially when the primary pool
  // already covers every eligible provider). Only paid winners remain disjoint.
  const excludeStandbyProviders = new Set([
    ...(enforceDiversity ? paidWinners.map((winner) => providerOf(winner.model)) : []),
  ])
  const computedStandby = selectStandbys(scores, {
    exclude: excludeStandby,
    ...(excludeStandbyProviders.size > 0 ? { excludeProviders: excludeStandbyProviders } : {}),
  })
  const computedBlock =
    computedStandby.length > 0
      ? [
          "# --- standby ---",
          ...computedStandby.map((entry) =>
            formatGeneratedLine(
              entry.model,
              1,
              bucketToWriteFor(entry.model),
              entry.context,
              undefined,
              undefined,
              undefined,
              warnings,
            ),
          ),
        ]
      : []
  const standbyBlock = computedBlock.length >= existingStandbyFiltered.length ? computedBlock : existingStandbyFiltered
  const goMode = parsePoolSlots(outSlots.join("\n")).some((slot) => providerOf(slot.model) === "opencode-go")
  const comment = refreshComment(input?.now ?? new Date(), scores.generatedAt, goMode)
  const outHeader = withRefreshComment(header, comment)
  const text = [
    ...outHeader,
    "",
    ...outSlots,
    ...(standbyBlock.length > 0 ? ["", ...standbyBlock] : []),
    ...(reserve.length > 0 ? ["", ...reserve] : []),
    "",
  ].join("\n")
  return {
    text,
    slots: outSlots,
    reserve,
    warnings,
    chosen: { selected: selection.map((entry) => entry.model) },
  }
}

function readJsonFile(path) {
  if (!existsSync(path)) throw new Error(`file not found: ${path}`)
  const raw = readFileSync(path, "utf8")
  try {
    return JSON.parse(raw)
  } catch (error) {
    throw new Error(`invalid JSON in ${path}: ${String(error?.message ?? error)}`)
  }
}

function readTextFile(path) {
  if (!existsSync(path)) return ""
  return readFileSync(path, "utf8")
}

function atomicWriteSimple(path, text) {
  const dir = dirname(path)
  const tmp = join(dir, `.pool.txt.tmp-${process.pid}-${Date.now()}`)
  writeFileSync(tmp, text, "utf8")
  renameSync(tmp, path)
}

function writeFileAtomic(path, text) {
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`
  writeFileSync(tmp, text, "utf8")
  renameSync(tmp, path)
}

function runScorer(max, extraArgs = [], printOnly = false) {
  const here = dirname(fileURLToPath(import.meta.url))
  const scorer = resolve(here, "score-models.mjs")
  if (!existsSync(scorer)) throw new Error(`scorer not found: ${scorer}`)
  const args = [scorer, "--max", String(max), ...extraArgs]
  execFileSync(process.execPath, args, { stdio: printOnly ? ["inherit", 2, "inherit"] : "inherit" })
}

/**
 * Cheap health check: probe exactly the current pool members (no catalogue
 * sweep). Every member answers → the pool stands as-is: no full scan, no
 * retry, back to the 12-hour cadence. Anything else → false, and the caller
 * runs a full scan to verify. Returns true when the pool stands.
 */
function runCanary({ currentPoolText, scorerArgs, max, printOnly = false, models }) {
  const poolMembers = parsePoolSlots(currentPoolText).filter((slot) => !slot.lastResort).map((slot) => slot.model)
  const members = Array.isArray(models) ? models.filter((model) => poolMembers.includes(model)) : poolMembers
  if (members.length === 0) {
    const message = c.green("canary: no cooling pool member to recheck; pool stands")
    if (printOnly) console.error(message)
    else console.log(message)
    return true
  }
  const report = (message) => {
    if (printOnly) console.error(message)
    else console.log(message)
  }
  const tmp = join(tmpdir(), `lacode-canary-${process.pid}.json`)
  try {
    runScorer(Math.max(max, members.length), [...scorerArgs, "--probe-models", members.join(","), "--out", tmp], printOnly)
    const payload = JSON.parse(readFileSync(tmp, "utf8"))
    const answered = new Set()
    for (const entry of payload?.providers ?? []) {
      for (const row of entry?.rows ?? []) {
        if (row?.model && row?.ok === true) answered.add(row.model)
      }
    }
    const missing = members.filter((model) => !answered.has(model))
    if (missing.length === 0) {
      report(c.green(`canary healthy: all ${members.length} cooling member(s) answered; pool stands`))
      return true
    }
    report(c.yellow(`canary: ${missing.length} cooling member(s) not answering (${missing.join(", ")}); rechecking later`))
    return false
  } finally {
    try {
      rmSync(tmp, { force: true })
    } catch {}
  }
}

/**
 * Count the usable model slots in a pool.txt text (comments and blanks ignored).
 */
export function poolSlotCount(text) {
  return parsePoolSlots(text).filter((slot) => !slot.lastResort && !slot.standby).length
}

/**
 * Bench-in-place file layout. Must match src/lib/pool.ts: the runtime treats
 * these files as flat cooling records (never strikes) and re-admits a model
 * the moment a probe watches it answer.
 */
export const SCAN_BENCH_REASON = "scan-kept"
// A scan-confirmed quota/rate limit with no stated reset is benched for this
// short fallback. A scan TIMEOUT or network error is not benched at all: at boot
// the scan's own 12s probe deadline is the slow thing, and turning that into a
// multi-hour "cooldown" is what made every slot look cooling after a night off.
export const SCAN_BENCH_WINDOW_MS = 15 * 60 * 1000
export const scanBenchDir = (home = HOME) => join(home, ".local", "share", "opencode", "agent-pool")
export const scanBenchFile = (model) => `limit.${String(model).replace(/[^a-zA-Z0-9._-]/g, "__")}.json`

/**
 * Quarantine files written by the runtime (trigger 2). The refresh is the only
 * clearer: it probes each model and deletes the file when the model answers, so
 * a model that recovered is re-admitted and one that did not stays out until the
 * next cycle. The plugin is still the only writer.
 */
export function quarantineEntries(dir = scanBenchDir()) {
  let entries
  try {
    entries = readdirSync(dir)
  } catch {
    return []
  }
  const out = []
  for (const name of entries) {
    if (!name.startsWith("quarantine.") || !name.endsWith(".json")) continue
    const path = join(dir, name)
    try {
      const rec = JSON.parse(readFileSync(path, "utf8"))
      if (rec && typeof rec.model === "string" && rec.model.includes("/")) out.push({ model: rec.model, path })
    } catch {
      /* an unreadable record is left for the runtime to rebuild */
    }
  }
  return out
}

/** Delete the quarantine file for every model that answered. Pure decision + unlink. */
export function clearAnsweredQuarantine(entries, answered, printOnly = false) {
  const cleared = []
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (!answered || typeof answered.has !== "function" || !answered.has(entry.model)) continue
    cleared.push(entry.model)
    if (printOnly) continue
    try {
      unlinkSync(entry.path)
    } catch {
      /* another process cleared it first */
    }
  }
  return cleared
}

/** Pool members that currently carry a cooling record. A recheck probes only
 * these: probing a healthy member would spend a working model for nothing.
 * A record whose `until` is still in the future is skipped (the model is still
 * cooling on its own clock); missing/invalid/past `until` means recheck it. */
export function coolingPoolMembers(poolText, dir = scanBenchDir(), now = Date.now()) {
  return parsePoolSlots(poolText)
    .filter((slot) => !slot.lastResort)
    .map((slot) => slot.model)
    .filter((model) => {
      const path = join(dir, scanBenchFile(model))
      if (!existsSync(path)) return false
      try {
        const rec = JSON.parse(readFileSync(path, "utf8"))
        const until = typeof rec?.until === "number" ? rec.until : Date.parse(rec?.until)
        if (!Number.isFinite(until)) return true
        return until <= now
      } catch {
        return true
      }
    })
}

/**
 * Pure bench plan for the current pool members. Only a scan-confirmed QUOTA
 * rate limit is benched (until its stated reset, else a short fallback). A
 * timeout or network error during a scan is weak evidence — at boot the scan's
 * own probe deadline is the slow thing — so it is left routable; the runtime
 * cools a model that actually fails a spawn and the cooling probe re-admits it.
 * An answered member has its stale bench cleared; a member with no row is left
 * alone. Only pool members are ever touched.
 */
export function computeScanBench({ selectionModels, providers, now = Date.now() }) {
  const currentByModel = new Map()
  for (const entry of Array.isArray(providers) ? providers : []) {
    for (const row of Array.isArray(entry?.rows) ? entry.rows : []) {
      if (row?.model && !currentByModel.has(row.model)) currentByModel.set(row.model, row)
    }
  }
  const bench = []
  const clear = []
  for (const model of selectionModels ?? []) {
    const row = currentByModel.get(model)
    if (!row) continue
    if (row.ok !== false) {
      clear.push(model)
      continue
    }
    if (!isTransientFailure(row)) continue
    // A timeout/network/server row is not a quota verdict. Leave it routable.
    if (row.kind !== "rate-limited") continue
    const at = Number(row.retryAfter)
    bench.push({
      model,
      until: Number.isFinite(at) && at > now ? at : now + SCAN_BENCH_WINDOW_MS,
      kind: "rate-limited",
    })
  }
  return { bench, clear }
}

/** Apply a bench plan with atomic writes; every failure is best-effort. */
export function applyScanBench({ dir, bench, clear }) {
  const applied = { benched: [], cleared: [] }
  try {
    mkdirSync(dir, { recursive: true })
  } catch {}
  for (const { model, until } of bench ?? []) {
    try {
      const record = { model, until, strikes: 1, reason: SCAN_BENCH_REASON, last: Date.now() }
      const tmp = join(dir, `${scanBenchFile(model)}.tmp-${process.pid}`)
      writeFileSync(tmp, JSON.stringify(record))
      renameSync(tmp, join(dir, scanBenchFile(model)))
      applied.benched.push(model)
    } catch {}
  }
  for (const model of clear ?? []) {
    const path = join(dir, scanBenchFile(model))
    try {
      // Clear only the bench THIS scan wrote. A runtime strike
      // (`rate-limited`, `no answer`, `provider error`, ...) is evidence from a
      // real spawn and carries the escalation count; deleting it because a
      // probe happened to answer would let a model that fails every real
      // request be re-admitted every refresh. The runtime owns that record.
      let reason
      try {
        reason = JSON.parse(readFileSync(path, "utf8"))?.reason
      } catch {
        continue // nothing on disk to clear
      }
      if (reason !== SCAN_BENCH_REASON) continue
      rmSync(path, { force: true })
      applied.cleared.push(model)
    } catch {}
  }
  return applied
}

/**
 * Pure fail-closed guard. A refresh must never break the pool's structure or
 * replace a working pool with a degenerate selection. In opencode-go mode the
 * new pool must keep the opencode-go head and the opencode tail and hold at
 * least half of POOL_SIZE; a provider-neutral pool is protected from an
 * empty/zero-slot selection but has no large keep threshold. The baseline is
 * the contract size, never the current file — a previously shrunk pool can
 * always grow back, but no write may shrink or behead it. There is no previous
 * pool on a first-ever run, so there is nothing to protect and the guard passes.
 * `--force-write` is the human override for a genuinely changed catalogue.
 */
export function shouldKeepPool({ currentPoolText, newSlots }) {
  const prev = poolSlotCount(currentPoolText ?? "")
  if (prev <= 0) return { keep: false, prev, threshold: 0, reason: "no previous pool to protect" }
  const slots = Array.isArray(newSlots) ? newSlots : []
  const proposedText = Array.isArray(newSlots) ? newSlots.join("\n") : String(newSlots ?? "")
  // Apply the opencode-go head/tail contract only when opencode-go is part of
  // the pool (present now or being introduced); a provider-neutral pool validates
  // generically and must not be refused forever for being below the Go size.
  const goMode =
    parsePoolSlots(currentPoolText).some((slot) => !slot.lastResort && !slot.standby && providerOf(slot.model) === "opencode-go") ||
    parsePoolSlots(proposedText).some((slot) => !slot.lastResort && !slot.standby && providerOf(slot.model) === "opencode-go")
  const threshold = goMode ? Math.max(MIN_POOL_SLOTS, Math.floor(POOL_SIZE / 2)) : 1
  // Never write a structurally broken pool, whatever the previous one looked like.
  const newCheck = poolStructureValid(slots, { go: goMode })
  if (!newCheck.valid) {
    return {
      keep: true,
      prev,
      threshold,
      reason: `new selection breaks the pool structure (${newCheck.problems.join("; ")}); keeping the previous pool`,
    }
  }
  const newCount = parsePoolSlots(slots.join("\n")).filter((slot) => !slot.lastResort && !slot.standby).length
  if (newCount > POOL_SIZE) {
    return {
      keep: true,
      prev,
      threshold,
      reason: `new selection has ${newCount} usable slot(s), exceeding the contract size ${POOL_SIZE}; keeping the previous pool`,
    }
  }
  // A refresh may always grow a thin pool: falling below the half-contract floor
  // is only a reason to keep the old pool when the new one is not even larger.
  if (newCount >= threshold || newCount >= prev) return { keep: false, prev, threshold, reason: "" }
  return {
    keep: true,
    prev,
    threshold,
    reason: `new selection has ${newCount} usable slot(s), below the keep threshold of ${threshold} (contract pool size ${POOL_SIZE}); refusing to shrink the pool`,
  }
}

/**
 * Reuse a recent score file instead of re-probing the whole catalogue.
 *
 * The full scan is the expensive part of a refresh (time and requests against
 * every provider). Recovery speed does NOT depend on it -- the plugin's own
 * cooldown probe and this script's canary are the targeted, 15-minute paths --
 * so a reactive refresh inside this window can safely rebuild from the cached
 * selection. The 12-hour scheduled run and an explicit manual run are longer
 * than any sane TTL and always scan; only reactive reasons (capacity/degraded)
 * are allowed to skip.
 *
 * `0` disables the cache (always scan). A missing, invalid or future
 * `generatedAt` is treated as stale on purpose: trusting bad metadata would
 * freeze the catalogue silently, which is worse than one extra scan.
 */
export const SCORES_TTL_MS = 3 * 60 * 60 * 1000
const SCORES_FUTURE_SKEW_MS = 5 * 60 * 1000

export function scoresFresh(scores, now = Date.now(), ttlMs = SCORES_TTL_MS) {
  if (!(ttlMs > 0)) return false
  const at = Date.parse(scores?.generatedAt ?? "")
  if (!Number.isFinite(at)) return false
  if (at > now + SCORES_FUTURE_SKEW_MS) return false
  if (now - at > ttlMs) return false
  // A degenerate or partial run must not be protected by the cache.
  return (Array.isArray(scores?.selection) ? scores.selection.length : 0) >= MIN_POOL_SLOTS
}

/**
 * Whether a refresh invocation should run the expensive full scan.
 *
 * `reason` is the provenance: "scheduled" and "manual" (and "model-missing",
 * a membership-correctness trigger) always scan; only "capacity" and
 * "degraded" may reuse fresh scores.
 */
export function refreshPlan({ scores, now = Date.now(), ttlMs = SCORES_TTL_MS, reason = "manual" } = {}) {
  const skipAllowed = reason === "capacity" || reason === "degraded"
  return { scan: !skipAllowed || !scoresFresh(scores, now, ttlMs) }
}

/**
 * What a degraded retry does after its canary pass.
 *
 * A healthy canary keeps the pool and arms nothing. A canary miss means a
 * current member stopped answering: reuse fresh scores when they are still
 * inside the TTL (the cheap reactive path), otherwise run the full scan the
 * canary exists to trigger. Stale scores must not be recycled forever on the
 * backoff timer.
 */
export function canaryFallbackPlan({
  canary = false,
  canaryStands = false,
  scores,
  now = Date.now(),
  ttlMs = SCORES_TTL_MS,
  reason = "degraded",
} = {}) {
  if (!canary) return { scan: true, reuse: false }
  if (canaryStands) return { scan: false, reuse: false }
  const plan = refreshPlan({ scores, now, ttlMs, reason })
  return plan.scan
    ? { scan: true, reuse: false }
    : { scan: false, reuse: true }
}

/**
 * Persistent canary attempt state. A failed canary backs off 15 -> 30 -> 60 ->
 * 120 minutes across retries; a healthy canary (or no retry) resets it. The
 * record lives in the scan bench dir so it survives between the 12-hourly
 * refresh and its degraded retries.
 */
export const canaryRetryFile = (dir = scanBenchDir()) => join(dir, "canary-retry.json")

export function readCanaryAttempts(dir = scanBenchDir()) {
  try {
    const rec = JSON.parse(readFileSync(canaryRetryFile(dir), "utf8"))
    const attempts = Number(rec?.attempts)
    return Number.isFinite(attempts) && attempts >= 0 ? Math.floor(attempts) : 0
  } catch {
    return 0
  }
}

export function bumpCanaryAttempts(dir = scanBenchDir()) {
  const attempts = readCanaryAttempts(dir) + 1
  const record = { attempts, updatedAt: Date.now() }
  try {
    mkdirSync(dir, { recursive: true })
  } catch {}
  writeFileSync(canaryRetryFile(dir), JSON.stringify(record), "utf8")
  return attempts
}

export function resetCanaryAttempts(dir = scanBenchDir()) {
  rmSync(canaryRetryFile(dir), { force: true })
}

export function updateCanaryAttempts(
  { canary = false, canaryStands = false, hasRetry = false, printOnly = false, noRetry = false } = {},
  dir = scanBenchDir(),
) {
  if (printOnly) return readCanaryAttempts(dir)
  if (canary) {
    if (canaryStands) {
      resetCanaryAttempts(dir)
      return 0
    }
    if (!noRetry && hasRetry) return bumpCanaryAttempts(dir)
    return readCanaryAttempts(dir)
  }
  if (!hasRetry) {
    resetCanaryAttempts(dir)
    return 0
  }
  return readCanaryAttempts(dir)
}

export function canaryBackoffSeconds(attempts, base = DEGRADED_RETRY_S, cap = 120 * 60) {
  return Math.min(base * 2 ** Math.min(Math.max(attempts, 1) - 1, 3), cap)
}

/**
 * How long until the next degraded look. A sooner provider-stated reset is
 * honoured, but the wait is otherwise the degraded cadence: models sometimes
 * recover before their stated window, so we keep looking — just not every five
 * minutes. A reset already in the past falls back to the cadence too. Rechecks
 * cost nothing against an exhausted quota; the token burn was probing healthy
 * members, which the canary no longer does.
 */
export function degradedRetryDelay(retry, now = Date.now(), cadence = DEGRADED_RETRY_S) {
  const at = Date.parse(retry?.after ?? "")
  if (!Number.isFinite(at)) return cadence
  const wait = Math.ceil((at - now) / 1000)
  return wait > 0 ? Math.min(wait, cadence) : cadence
}

export function scheduleRetryIn(seconds, options = {}) {
  if (!Number.isFinite(seconds) || seconds <= 0) return { scheduled: false, reason: "delay is not in the future" }
  if (seconds > 24 * 60 * 60) return { scheduled: false, reason: "delay is more than a day away" }
  const exec = options.exec ?? execFileSync
  const scriptPath = options.scriptPath ?? fileURLToPath(import.meta.url)
  const nodePath = options.nodePath ?? process.execPath
  const home = options.home ?? HOME
  const extraArgs = Array.isArray(options.args) ? options.args : []
  const nowMs = (options.now ?? Date.now)()
  const path = `${home}/.opencode/bin:/usr/local/bin:/usr/bin:/bin`
  const unit = `lacode-refresh-pool-retry-${Math.floor(nowMs / 1000).toString(36)}`
  try {
    exec(
      "systemd-run",
      [
        "--user",
        "--collect",
        `--unit=${unit}`,
        `--on-active=${seconds}`,
        `--setenv=HOME=${home}`,
        `--setenv=PATH=${path}`,
        nodePath,
        scriptPath,
        ...extraArgs,
      ],
      { stdio: "ignore" },
    )
    return { scheduled: true, seconds }
  } catch (error) {
    return { scheduled: false, reason: String(error?.message ?? error) }
  }
}

export function scheduleRetry(retry, options = {}) {
  const at = Date.parse(retry?.after ?? "")
  if (!Number.isFinite(at)) return { scheduled: false, reason: "no reset time" }
  const nowMs = (options.now ?? Date.now)()
  const seconds = Math.ceil((at - nowMs) / 1000)
  if (!Number.isFinite(seconds) || seconds <= 0) return { scheduled: false, reason: "reset is not in the future" }
  if (seconds > 24 * 60 * 60) return { scheduled: false, reason: "reset is more than a day away" }
  const scheduled = scheduleRetryIn(seconds, options)
  if (scheduled.scheduled) return { ...scheduled, after: retry.after }
  return scheduled
}

/** Schedule a recheck on the degraded cadence (default 15 minutes). Retries run
 * a cheap canary first and only fall back to a full scan when a pool member
 * stops answering. */
export function scheduleRetrySoon(seconds = DEGRADED_RETRY_S, options = {}) {
  return scheduleRetryIn(seconds, { ...options, args: [...(options.args ?? []), "--canary"] })
}

/**
 * Decide whether a degraded run should arm another canary. A healthy canary
 * means the pool stands: return to the 12-hour cadence instead of re-arming off
 * a stale `scores.retry`. A passed reset still rechecks on the bounded cadence
 * (a model can recover before its window), and the canary only probes cooling
 * members, so a healthy model is never spent.
 */
export function degradedRetryPlan({
  canary = false,
  canaryStands = false,
  retry,
  now = Date.now(),
  cadence = DEGRADED_RETRY_S,
  jitter = 0,
  printOnly = false,
  noRetry = false,
  attempts = 1,
} = {}) {
  if (printOnly || noRetry || !retry) return { schedule: false, reason: "no retry" }
  if (canary && canaryStands) return { schedule: false, reason: "canary healthy; back to the 12-hour cadence" }
  const extra = jitter > 0 ? Math.floor(Math.random() * (jitter + 1)) : 0
  // The canary backoff (15 -> 30 -> 60 -> 120 minutes) only applies to canary
  // rechecks; a plain refresh honours the provider reset / cadence directly.
  const backoff = canary ? canaryBackoffSeconds(attempts) : 0
  return {
    schedule: true,
    seconds: Math.min(Math.max(backoff, degradedRetryDelay(retry, now, cadence)) + extra, MAX_RETRY_DELAY_S),
  }
}

export function renderTimerUnits(input = {}) {
  const nodePath = input.nodePath || process.execPath
  const scriptPath = input.scriptPath || fileURLToPath(import.meta.url)
  const home = input.home || HOME
  const servicePath = join(SYSTEMD_USER_DIR(home), REFRESH_SERVICE_NAME)
  const timerPath = join(SYSTEMD_USER_DIR(home), REFRESH_TIMER_NAME)
  const service = `[Unit]
Description=Refresh the LaCode model pool from free-model scores
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
TimeoutStartSec=infinity
ExecStart=${nodePath} ${scriptPath}
Environment=PATH=${home}/.opencode/bin:/usr/local/bin:/usr/bin:/bin
Nice=10
`
  const timer = `[Unit]
Description=LaCode model pool refresh every 12 hours

[Timer]
OnCalendar=*-*-* 00/12:00:00
# Persistent=true catches a calendar slot missed while the machine was off.
# There is deliberately no startup trigger: a scan five minutes after boot ran on a
# cold network, timed out, and wrote those failures as long benches. A missed
# slot is still caught up, but a scan timeout is no longer turned into a bench.
Persistent=true
Unit=${REFRESH_SERVICE_NAME}

[Install]
WantedBy=timers.target
`
  return { service, timer, servicePath, timerPath }
}

function copyJsoncParser(stableDir) {
  const pkgJson = createRequire(import.meta.url).resolve("jsonc-parser/package.json")
  const srcDir = dirname(pkgJson)
  const destDir = join(stableDir, "node_modules", "jsonc-parser")
  if (resolve(srcDir) === resolve(destDir)) return
  rmSync(destDir, { recursive: true, force: true })
  mkdirSync(dirname(destDir), { recursive: true })
  cpSync(srcDir, destDir, { recursive: true })
}

function installTimerUnits(stable = false) {
  const live = fileURLToPath(import.meta.url)
  const scriptPath = stable ? STABLE_SCRIPT(HOME) : live
  const units = renderTimerUnits({ nodePath: process.execPath, scriptPath, home: HOME })
  try {
    if (stable) {
      mkdirSync(STABLE_LIB_DIR(HOME), { recursive: true })
      const copy = (source, target) => {
        if (resolve(source) === resolve(target)) return
        copyFileSync(source, target)
      }
      copy(live, scriptPath)
      copy(resolve(dirname(live), "score-models.mjs"), STABLE_SCORER(HOME))
      copy(resolve(dirname(live), "pool-selection.mjs"), STABLE_SELECTION(HOME))
      copy(resolve(dirname(live), "provider-status.mjs"), STABLE_STATUS(HOME))
      copy(resolve(dirname(live), "cli-display.mjs"), STABLE_DISPLAY(HOME))
      copy(resolve(dirname(live), "probe-result.mjs"), STABLE_PROBE_RESULT(HOME))
      copy(resolve(dirname(live), "provider-manifest.mjs"), STABLE_PROVIDER_MANIFEST(HOME))
      // A package checkout keeps the manifest under providers/; a stable copy
      // already has provider-manifest.json beside the script. Support both so
      // reinstalling from the stable script itself works.
      const manifestSource = existsSync(resolve(dirname(live), "..", "providers", "manifest.json"))
        ? resolve(dirname(live), "..", "providers", "manifest.json")
        : resolve(dirname(live), "provider-manifest.json")
      copy(manifestSource, STABLE_PROVIDER_MANIFEST_JSON(HOME))
      copyJsoncParser(STABLE_LIB_DIR(HOME))
    }
    mkdirSync(dirname(units.servicePath), { recursive: true })
    writeFileAtomic(units.servicePath, units.service)
    writeFileAtomic(units.timerPath, units.timer)
    execFileSync("systemctl", ["--user", "daemon-reload"], { stdio: "inherit" })
    execFileSync("systemctl", ["--user", "enable", "--now", REFRESH_TIMER_NAME], { stdio: "inherit" })
    try {
      execFileSync("loginctl", ["enable-linger", userInfo().username], { stdio: "ignore" })
    } catch (error) {
      console.error(`warning: could not enable linger for ${userInfo().username}; ${REFRESH_TIMER_NAME} only fires while the user manager is alive (${String(error?.message ?? error)})`)
    }
  } catch (error) {
    console.error(`failed to install systemd user timer: ${String(error?.message ?? error)}`)
    console.error(`unit files written:`)
    console.error(`  ${units.servicePath}`)
    console.error(`  ${units.timerPath}`)
    console.error(`manual commands:`)
    console.error(`  systemctl --user daemon-reload`)
    console.error(`  systemctl --user enable --now ${REFRESH_TIMER_NAME}`)
    process.exitCode = 1
    return false
  }
  if (stable) console.log(`copied ${live}, score-models.mjs, pool-selection.mjs, provider-status.mjs, cli-display.mjs, probe-result.mjs, provider-manifest.mjs, provider-manifest.json and jsonc-parser to ${STABLE_LIB_DIR(HOME)}`)
  console.log(`installed ${units.servicePath}`)
  console.log(`installed ${units.timerPath}`)
  console.log(`enabled ${REFRESH_TIMER_NAME}`)
  console.log(`refresh now: systemctl --user start ${REFRESH_SERVICE_NAME}`)
  return true
}

function usage() {
  console.log(`Usage: node scripts/refresh-pool.mjs [options]

  --from-scores     skip scoring, use the existing ~/.config/lacode/model-scores.json
  --no-retry        do not schedule a transient retry after a rate-limited run
  --install-timer   install and enable a user systemd oneshot service + 12-hourly
                    timer (add --stable to copy the script to ~/.local/lib/lacode
                    and point ExecStart there, so plugin-cache updates do not break
                    it). Refresh on demand with:
                    systemctl --user start lacode-refresh-pool.service
  --print           print the proposed pool.txt and make no changes (alias: --dry-run)
  --dry-run         same as --print
  --canary          probe only the current pool members; run a full scan only
                    when one stops answering (used by degraded rechecks)
  --max N           models per provider passed to the scorer (default: 50)
  --retry-interval <seconds>  degraded retry cadence in seconds (clamped to 60..86400, default ${DEGRADED_RETRY_S})
  --retry-jitter <seconds>    add random jitter in [0, N] seconds to retry cadence (clamped to 0..3600, default 0)
  --scores PATH     scores file (default: ${DEFAULT_SCORES_PATH})
  --pool PATH       pool file to read/compare/write (default: ${DEFAULT_POOL_PATH})
  --reason NAME     why this run was started (scheduled/manual/model-missing/
                    capacity/degraded). Only capacity/degraded may reuse fresh
                    scores; the rest always scan.
  --ttl MS          reuse a score file younger than this in ms for reactive runs
                    (default \${SCORES_TTL_MS}, env LACODE_SCORES_TTL_MS; 0 disables)
  --force-write   write the new selection even when the fail-closed guard would
                    keep the previous pool (human override for a changed catalogue)
  -h, --help        this message

Degradation behaviour: before scanning, the refresh reads
https://status.opencode.ai/api/status. The page is a hint, never a verdict:
sick providers are only probed last, and nothing is ever skipped or benched
because of it. A canary (--canary, used by every degraded recheck) probes only
the pool members that currently carry a cooling record, never a healthy one.
After a scan, a selection that breaks the pool structure or (when opencode-go
is available, the default layout) falls below half the contract pool size
(minimum ${MIN_POOL_SLOTS} slots) is never written; the previous pool is kept,
scan-confirmed rate limits are benched in place (scan timeouts and network
errors are left routable), and a canary recheck is scheduled on the degraded
cadence (default 15 minutes), honouring a sooner provider reset. Only cooling
members are probed, so a healthy model is never spent on a recheck.`)
}

async function main() {
  const argv = process.argv.slice(2)
  if (argv.includes("--help") || argv.includes("-h")) { usage(); return }
    if (argv.includes("--install-timer")) {
      installTimerUnits(argv.includes("--stable"))
      return
    }
  const fromScores = argv.includes("--from-scores")
  const printOnly = argv.includes("--print") || argv.includes("--dry-run")
  const noRetry = argv.includes("--no-retry")
  const forceWrite = argv.includes("--force-write")
  const value = (flag, fallback) => {
    const hit = argv.find((a) => a === flag || a.startsWith(`${flag}=`))
    if (!hit) return fallback
    return hit.includes("=") ? hit.slice(hit.indexOf("=") + 1) : argv[argv.indexOf(hit) + 1]
  }
  const max = Math.max(1, Number(value("--max", "50")) || 50)
  const scoresPath = value("--scores", DEFAULT_SCORES_PATH)
  const poolPath = value("--pool", DEFAULT_POOL_PATH)
  let retryInterval = Number(value("--retry-interval", String(DEGRADED_RETRY_S)))
  if (!Number.isFinite(retryInterval) || retryInterval < 60 || retryInterval > 86400) retryInterval = DEGRADED_RETRY_S
  let retryJitter = Number(value("--retry-jitter", "0"))
  if (!Number.isFinite(retryJitter)) retryJitter = 0
  retryJitter = Math.floor(retryJitter)
  if (retryJitter < 0) retryJitter = 0
  if (retryJitter > 3600) retryJitter = 3600

  if (!printOnly) {
    if (!acquireRefreshLock()) {
      console.log("another LaCode pool refresh is already running; skipping this run")
      return
    }
    process.once("exit", releaseRefreshLock)
    emitRefreshEvent("started", {
      notify: false,
      summary: "Refreshing model pool…",
    })
  }

  phaseHeading("Refreshing pool")
  const currentPoolText = readTextFile(poolPath)
  const canary = argv.includes("--canary")
  const reason = value("--reason", canary ? "degraded" : "manual")
  const ttlRaw = value("--ttl", process.env.LACODE_SCORES_TTL_MS ?? String(SCORES_TTL_MS))
  const ttlParsed = Number(ttlRaw)
  const ttlMs = Number.isFinite(ttlParsed) ? Math.max(0, ttlParsed) : SCORES_TTL_MS
  let canaryStands = false
  let canaryAttempts = 1

  // Live status is a hint, never a verdict. Gating services that report down
  // or degraded only reorder probes (sick providers last) so they cannot eat
  // the scan budget. Nothing is ever skipped or benched because of the page —
  // only real probe evidence benches a model, and the write guard below
  // protects the pool if the scan comes back degenerate.
  let deprioritized = []
  if (!printOnly && !fromScores) {
    const statusSpinner = createSpinner({ label: "checking provider status" })
    statusSpinner.start()
    try {
      deprioritized = statusDeprioritizedProviders(await fetchProviderStatus())
      if (isTTY) statusSpinner.succeed("provider status checked")
      else statusSpinner.stop()
    } catch (error) {
      statusSpinner.stop()
      console.log(`live status unreadable (${String(error?.message ?? error)}); scanning in default order`)
    }
    if (deprioritized.length > 0) {
      console.log(`status hint: probing ${deprioritized.join(", ")} last`)
    }
  }
  const scorerArgs = [`--current-pool`, poolPath]
  if (deprioritized.length > 0) scorerArgs.push(`--deprioritize-providers`, deprioritized.join(","))

  const runFullScan = () => runScorer(max, scorerArgs, printOnly)

  // Trigger-2 retry: probe quarantined models on EVERY invocation, including a
  // TTL-skipped or canary-only run. Answered -> delete the file (the runtime's
  // snapshot rebuild re-admits it); failed -> leave it for the next cycle.
  const retryQuarantine = () => {
    if (printOnly) return
    const entries = quarantineEntries()
    if (entries.length === 0) return
    const models = entries.map((entry) => entry.model)
    const tmp = join(tmpdir(), `lacode-quarantine-${process.pid}.json`)
    try {
      runScorer(Math.max(max, models.length), [...scorerArgs, "--probe-models", models.join(","), "--out", tmp], false)
      const payload = JSON.parse(readFileSync(tmp, "utf8"))
      const answered = new Set()
      for (const entry of payload?.providers ?? []) {
        for (const row of entry?.rows ?? []) if (row?.model && row?.ok === true) answered.add(row.model)
      }
      const cleared = clearAnsweredQuarantine(entries, answered, false)
      if (cleared.length > 0) console.log(c.green(`cleared quarantine for ${cleared.join(", ")}`))
    } catch (error) {
      console.error(c.yellow(`quarantine retry skipped: ${String(error?.message ?? error)}`))
    } finally {
      try {
        rmSync(tmp, { force: true })
      } catch {
        /* best effort */
      }
    }
  }

  // Reactive runs (capacity/degraded) may reuse a recent score file instead of
  // re-probing the whole catalogue. The 12-hour timer and a manual run default
  // to `manual`/`scheduled`, which always scan. The skip still rebuilds pool.txt
  // from the cached scores below (write-on-diff), so it never no-ops.
  let skipScan = false
  if (!fromScores && !canary) {
    let cached
    try {
      cached = readJsonFile(scoresPath)
    } catch {
      cached = undefined
    }
    if (cached && !refreshPlan({ scores: cached, now: Date.now(), ttlMs, reason }).scan) {
      skipScan = true
      const ageMin = Math.round((Date.now() - Date.parse(cached.generatedAt)) / 60000)
      console.log(c.green(`skip scan: scores are ${ageMin}m old (ttl ${Math.round(ttlMs / 60000)}m, reason ${reason})`))
    }
  }

  if (!fromScores) {
    try {
      if (canary) {
        phaseHeading("Running canary")
        canaryStands = runCanary({ currentPoolText, scorerArgs, max, printOnly, models: coolingPoolMembers(currentPoolText) })
        if (!canaryStands) {
          let cached
          try {
            cached = readJsonFile(scoresPath)
          } catch {
            cached = undefined
          }
          const fallback = canaryFallbackPlan({ canary: true, canaryStands, scores: cached, now: Date.now(), ttlMs, reason })
          if (fallback.reuse) {
            skipScan = true
            const ageMin = Math.round((Date.now() - Date.parse(cached.generatedAt)) / 60000)
            console.log(c.green(`canary missed; reusing ${ageMin}m-old scores (ttl ${Math.round(ttlMs / 60000)}m)`))
          } else {
            phaseHeading("Full model scan (canary failed)")
            runFullScan()
            if (isTTY) console.error(c.green(symbols.ok + " full model scan complete"))
          }
        }
      } else if (skipScan) {
        phaseHeading("Reusing recent scores")
      } else {
        phaseHeading("Full model scan")
        runFullScan()
        if (isTTY) console.error(c.green(symbols.ok + " full model scan complete"))
      }
    } catch (error) {
      const reason = String(error?.message ?? error)
      console.error(c.red(`scorer failed; pool.txt not written: ${reason}`))
      let scheduledRetrySeconds
      if (!printOnly && !noRetry) {
        const delay = retryInterval + (retryJitter > 0 ? Math.floor(Math.random() * (retryJitter + 1)) : 0)
        const scheduled = scheduleRetrySoon(delay)
        if (scheduled.scheduled) scheduledRetrySeconds = scheduled.seconds
        console.log(
          scheduled.scheduled
            ? c.yellow(`scheduled degraded recheck in ${scheduled.seconds}s`)
            : c.red(`degraded recheck not scheduled: ${scheduled.reason}`),
        )
      }
      if (!printOnly) {
        const compact = refreshTerminalBody(reason, { kind: "scorer", retrySeconds: scheduledRetrySeconds })
        emitRefreshEvent("failed", {
          title: "LaCode: pool refresh failed",
          body: compact,
          summary: compact,
        })
      }
      process.exitCode = 1
      return
    }
  }

  retryQuarantine()

  phaseHeading("Rebuilding pool from scores")
  let scores
  try {
    scores = readJsonFile(scoresPath)
  } catch (error) {
    console.error(String(error?.message ?? error))
    process.exitCode = 1
    return
  }

  let built
  try {
    built = buildPool({ scores, currentPoolText, now: new Date(), excludedModels: observedExclusions(), enforceDiversity: true })
  } catch (error) {
    const reason = String(error?.message ?? error)
    console.error(c.red(`refresh refused (fail closed): ${reason}`))
    let scheduledRetrySeconds
    if (!printOnly && !noRetry) {
      const delay = retryInterval + (retryJitter > 0 ? Math.floor(Math.random() * (retryJitter + 1)) : 0)
      const scheduled = scheduleRetrySoon(delay)
      if (scheduled.scheduled) scheduledRetrySeconds = scheduled.seconds
      console.log(
        scheduled.scheduled
          ? c.yellow(`scheduled degraded recheck in ${scheduled.seconds}s`)
          : c.red(`degraded recheck not scheduled: ${scheduled.reason}`),
      )
    }
    if (!printOnly) {
      const compact = refreshTerminalBody(reason, { retrySeconds: scheduledRetrySeconds })
      emitRefreshEvent("failed", {
        title: "LaCode: pool refresh failed",
        body: compact,
        summary: compact,
      })
    }
    process.exitCode = 1
    return
  }

  const oldSlotCount = poolSlotCount(currentPoolText)
  const newSlotCount = built.slots.filter(isSlotLine).length

  // Bench-in-place: a pool member this run failed transiently keeps its slot
  // and gets a flat cooling record the runtime already honours; a member that
  // answered has any stale bench cleared. Unscanned members are left alone.
  // Runs on the write path and the refusal path alike — a kept pool still
  // learns what the scan found.
  if (!printOnly) {
    const retainedModels = new Set(
      (Array.isArray(scores.selection) ? scores.selection : [])
        .filter((entry) => entry && entry.retained)
        .map((entry) => entry.model),
    )
    const degradedProviders = new Set(
      (Array.isArray(scores.providers) ? scores.providers : [])
        .filter((entry) => entry && entry.degraded)
        .map((entry) => String(entry.provider ?? "")),
    )
    const plan = computeScanBench({ selectionModels: built.chosen.selected, providers: scores.providers, retainedModels, degradedProviders })
    const applied = applyScanBench({ dir: scanBenchDir(), bench: plan.bench, clear: plan.clear })
    if (applied.benched.length > 0) {
      const detail = plan.bench.map((entry) => `${entry.model} (${entry.kind})`).join(", ")
      console.log(c.yellow(`scan benched in place: ${detail}`))
    }
    if (applied.cleared.length > 0) console.log(c.green(`scan cleared stale benches: ${applied.cleared.join(", ")}`))
  }
  const dropped = scores.providers.flatMap((entry) => (Array.isArray(entry?.excluded) ? entry.excluded : []))
  const summary = [
    `selected [${built.chosen.selected.join(", ")}]`,
    ...(dropped.length ? [`dropped ${dropped.length} model(s) below the context/score floor`] : []),
    ...(built.warnings.length ? [`warnings [${built.warnings.join("; ")}]`] : []),
  ].join(" | ")

  // Fail closed on a degenerate selection: keep the previous pool, say so
  // loudly, and recheck on the degraded cadence instead of waiting out a long reset.
  // --force-write is the human override for a genuinely changed catalogue.
  if (!printOnly && !forceWrite) {
    const kept = shouldKeepPool({ currentPoolText, newSlots: built.slots })
    if (kept.keep) {
      const reason = String(kept.reason)
      console.error(c.red(`refresh refused (fail closed): ${reason}`))
      let scheduledRetrySeconds
      if (!noRetry) {
        const delay = retryInterval + (retryJitter > 0 ? Math.floor(Math.random() * (retryJitter + 1)) : 0)
        const scheduled = scheduleRetrySoon(delay)
        if (scheduled.scheduled) scheduledRetrySeconds = scheduled.seconds
        console.log(
          scheduled.scheduled
            ? c.yellow(`scheduled degraded recheck in ${scheduled.seconds}s`)
            : c.red(`degraded recheck not scheduled: ${scheduled.reason}`),
        )
      }
      const compact = refreshTerminalBody(reason, { retrySeconds: scheduledRetrySeconds })
      emitRefreshEvent("failed", {
        title: "LaCode: pool refresh failed",
        body: compact,
        summary: compact,
      })
      process.exitCode = 1
      return
    }
  }

  // Canary backoff state: a healthy canary resets even when scores.retry is
  // absent, a healthy full scan resets stale state, and a failed canary bumps
  // only when a degraded retry is actually going to be scheduled.
  canaryAttempts = updateCanaryAttempts({
    canary,
    canaryStands,
    hasRetry: Boolean(scores.retry),
    printOnly,
    noRetry,
  })

  const retryPlan = degradedRetryPlan({
    canary,
    canaryStands,
    retry: scores.retry,
    now: Date.now(),
    cadence: retryInterval,
    jitter: retryJitter,
    printOnly,
    noRetry,
    attempts: canaryAttempts,
  })
  let scheduledRetrySeconds
  if (retryPlan.schedule) {
    const scheduled = scheduleRetrySoon(retryPlan.seconds)
    if (scheduled.scheduled) {
      scheduledRetrySeconds = scheduled.seconds
      console.log(c.yellow(`scheduled retry in ${scheduled.seconds}s for ${scores.retry.models.length} model(s) (reset ${scores.retry.after})`))
    } else {
      console.log(c.red(`retry not scheduled: ${scheduled.reason}`))
    }
  } else if (scores.retry) {
    console.log(c.green(`no fast recheck: ${retryPlan.reason}`))
  }

  const limitedCount = Array.isArray(scores?.retry?.models) ? scores.retry.models.length : 0
  const warningCount = Array.isArray(built?.warnings) ? built.warnings.length : 0
  const compact = compactRefreshSummary({
    kind: "done",
    oldSlots: oldSlotCount,
    newSlots: newSlotCount,
    limitedCount,
    retrySeconds: scheduledRetrySeconds,
    warningCount,
  })

  if (printOnly) {
    process.stdout.write(built.text)
    console.error(`--print: proposed ${oldSlotCount} -> ${newSlotCount} slots; no changes written. ${summary}`)
    return
  }

  if (existsSync(poolPath)) {
    try {
      const existing = readFileSync(poolPath, "utf8")
      if (existing === built.text) {
        const unchangedCompact = compactRefreshSummary({
          kind: "unchanged",
          newSlots: newSlotCount,
          limitedCount,
          retrySeconds: scheduledRetrySeconds,
          warningCount,
        })
        console.log(c.green(`unchanged: ${poolPath} (${newSlotCount} slots). ${summary}`))
        emitRefreshEvent("unchanged", { notify: false, summary: unchangedCompact })
        return
      }
    } catch {}
  }

  phaseHeading("Writing pool")
  try {
    atomicWriteSimple(poolPath, built.text)
  } catch (error) {
    console.error(c.red(`failed to write ${poolPath}: ${String(error?.message ?? error)}`))
    process.exitCode = 1
    return
  }
  console.log(c.green(`wrote ${poolPath}: ${oldSlotCount} -> ${newSlotCount} slots. ${summary}`))
  emitRefreshEvent("done", {
    title: "LaCode: pool refreshed",
    body: compact,
    summary: compact,
  })
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  main().catch((error) => {
    console.error(String(error?.stack ?? error?.message ?? error))
    process.exitCode = 1
  })
}
