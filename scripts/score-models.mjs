#!/usr/bin/env node
// LaCode free-model scorer — MEASURE, DO NOT FABRICATE.
//
// The pool is for mechanical work: reading files, grepping, mechanical edits,
// cartography. What matters for that is not "the smartest model" but a model that
// is (a) free, (b) awake, (c) fast, and (d) has enough context and output room.
// This script measures those four things and ranks the candidates.
//
//   npm run score                       all configured free providers
//   npm run score -- --providers opencode,openrouter
//   npm run score -- --max 6            probe at most 6 models per provider
//   npm run score -- --no-write         print only, touch nothing
//
// WHAT IT MEASURES
//   context      limit.context from `opencode models --verbose`; a known limit
//                below --min-context is excluded from ranking, not scored low
//   output       limit.output  (the token ceiling for one reply)
//   speed        wall-clock ms for one tiny completion, one request per model
//   reliability  did the model actually answer? A 429/401/404 is recorded as the
//                named failure it is, never as a slow success.
//
// WHAT IT DOES NOT DO
//   * It never invents a latency or a score. A model it could not reach is shown
//     as unreachable with the reason and is NOT ranked.
//   * It never ranks a model whose known context is below --min-context, or whose
//     measured score is below --min-score: those are listed as excluded instead.
//   * It never writes pool.txt. It prints a SUGGESTED table for you to paste; the
//     pool stays yours to decide.
//   * opencode and opencode-go stay free-only. Every other provider is probed
//     even when its catalogue lists a price, because provider credits cover it;
//     --free-only restores the cost-0 rule everywhere. Non-chat/media/safety/
//     meta-router models are always skipped.
//
// OUTPUT
//   a per-provider ranked table, an overall ranking, a suggested pool.txt block,
//   and (unless --no-write) the raw rows in ~/.config/lacode/model-scores.json so
//   a later run can compare.

import { execFileSync, spawn } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { pathToFileURL } from "node:url"
import {
  MIN_CONTEXT,
  MIN_SCORE,
  classifyFailure,
  isTransientFailure,
  isTransientKind,
  observedHardFailureModels,
  parsePoolDirectives,
  parsePoolSlots,
  providerRank,
  restrictAliasCatalogues,
  retryAfterMs,
  selectPool,
} from "./pool-selection.mjs"
import { hasDirectAnswer, hasSessionAnswer } from "./probe-result.mjs"
import { c, symbols, createProgress, humanMs, formatTable } from "./cli-display.mjs"
import {
  FREE_ONLY_PROVIDERS,
  PROVIDER_HEADERS,
  RESERVE_PROVIDER as MANIFEST_RESERVE_PROVIDER,
  SESSION_PROVIDERS,
} from "./provider-manifest.mjs"

const AUTH = join(homedir(), ".local", "share", "opencode", "auth.json")
const DEFAULT_OUT = join(homedir(), ".config", "lacode", "model-scores.json")
// No default provider list: `opencode models --verbose` with no argument returns
// every provider opencode knows about, and that is what we scan by default.

// ── scoring weights ─────────────────────────────────────────────────────────
// Mechanical work prizes speed and availability over raw capability. Context is
// scored on a log curve so 256k vs 1M is a difference, not a cliff.
const W = { speed: 0.35, context: 0.3, output: 0.15, reliability: 0.2 }
const MAX_CONTEXT = 1_000_000
const FAST_MS = 300 // at or below this, speed scores 1.0
const SLOW_MS = 8_000 // at or above this, speed scores 0
const PROMPT = "Reply with the single word: ok"
const MAX_TOKENS = 8
const PROBE_ATTEMPTS = 2 // one retry for a timeout or a dropped connection
// Three consecutive provider-level timeouts/network errors is enough evidence
// that the provider is degraded. Stop spending the scan budget on the rest of
// its catalogue; the previous rows are retained and a retry is scheduled.
const PROVIDER_BREAKER_AFTER = 3

// ── E6: score scan quota budget ─────────────────────────────────────────────
// Providers whose account is shared across the whole scan: cap probed
// candidates so one provider cannot burn the budget on a large catalogue.
export const ACCOUNT_WINDOW_CAP = 12
export const ACCOUNT_WINDOW_PROVIDERS = new Set([
  "openrouter",
  "console-openrouter",
  "cloudflare-workers-ai",
])
// A paid-model credit/billing failure on a provider means the rest of that
// provider's paid candidates will not recover this run; skip them.
export const isPaidCreditKind = (kind) => kind === "credit"

// Runtime limit records live next to the agent-pool state, honoring the same
// HOME/XDG resolution the rest of the script uses for learned-tpm / failures.
const limitStateDir = () =>
  join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "opencode", "agent-pool")

// Models with an active daily-exhausted record: until > now and
// (cause === "daily-quota" || daily === true). Missing/unreadable files are
// ignored; expired or other-cause records do not skip.
export function readDailyExhaustedModels(dir = limitStateDir(), now = Date.now()) {
  const exhausted = new Set()
  let names
  try {
    names = readdirSync(dir)
  } catch {
    return exhausted
  }
  for (const name of names) {
    if (!name.startsWith("limit.") || !name.endsWith(".json")) continue
    const path = join(dir, name)
    let rec
    try {
      rec = JSON.parse(readFileSync(path, "utf8"))
    } catch {
      continue
    }
    if (!rec || typeof rec.model !== "string") continue
    const until = typeof rec.until === "number" ? rec.until : Date.parse(rec.until)
    if (!Number.isFinite(until) || until <= now) continue
    if (rec.cause === "daily-quota" || rec.daily === true) exhausted.add(rec.model)
  }
  return exhausted
}

// Cap to apply to a provider's candidates before probing. null means no cap
// (use --max). Explicit --probe-models targeting opts a provider out of the cap.
export const candidateCapFor = (provider, probeModels) => {
  if (probeModels && probeModels.size > 0) return null
  if (ACCOUNT_WINDOW_PROVIDERS.has(provider)) return ACCOUNT_WINDOW_CAP
  return null
}
/**
 * Retry the same probe only when the next attempt has a chance. A known
 * exhausted balance or a permanent 401/403/404 will not recover in 300ms; the
 * selector schedules those with retryAfter instead. A bare gateway 402 is
 * retried once, because that is often a transient edge, not a real balance.
 */
const retryableProbe = (outcome) => {
  if (!outcome || outcome.ok) return false
  const kind = outcome.kind ?? classifyFailure({ status: outcome.status, reason: outcome.reason })
  if (kind === "credit") {
    return !/insufficient credits|out of credits|payment required|billing|purchase/i.test(String(outcome.reason ?? ""))
  }
  return isTransientKind(kind)
}

// ── args ────────────────────────────────────────────────────────────────────
const argv = process.argv.slice(2)
const has = (flag) => argv.includes(flag)
const value = (flag, fallback) => {
  const hit = argv.find((a) => a === flag || a.startsWith(`${flag}=`))
  if (!hit) return fallback
  return hit.includes("=") ? hit.slice(hit.indexOf("=") + 1) : argv[argv.indexOf(hit) + 1]
}

  if (has("--help") || has("-h")) {
    console.log(`Usage: npm run score -- [options]

  --providers a,b   restrict the scan to these providers (default: all configured)
  --probe-models a,b probe exactly these provider/model ids (canary: skips the
                    catalogue scan for everything else; unscanned providers keep
                    their previous rows)
  --deprioritize-providers a,b probe these providers last (a live status hint;
                    never excludes anything, ordering only)
  --current-pool PATH feed pool.txt as the current pool so selection retains
                    members this run could not reach (default: no retention)
  --max N           probe at most N candidate models per provider (default: 50)
  --min-context N   exclude models whose context limit is below N (default: ${MIN_CONTEXT})
  --min-score N     do not rank models scoring below N (default: ${MIN_SCORE})
  --free-only        only probe catalogue cost 0/0 models on every provider
  --timeout MS      per-request deadline in ms (default: 12000)
  --delay MS        pause between requests in ms (default: 300)
  --budget-min N    stop starting new probes after N minutes and write what was
                    measured; providers not scanned keep their previous rows
                    (default: 30)
  --no-write        do not write ~/.config/lacode/model-scores.json
  -h, --help        this message

opencode and opencode-go stay free-only; every other provider is probed even
when its catalogue lists a price, because provider credits cover it. Use
--free-only to apply the cost-0 rule everywhere. Non-chat/media generators,
safety classifiers, and OpenRouter meta-routers are always skipped.
Credentials come from ~/.local/share/opencode/auth.json; a provider with no
entry falls back to the "opencode" key (which is how the console-openrouter
connection authenticates).
opencode/opencode-go models are probed through a temporary local opencode serve --pure session, while the other providers are probed directly.
Providers with no direct HTTP endpoint (or an unexpanded \${...} URL) are probed through the same local opencode session as opencode/opencode-go.`)
    process.exit(0)
  }

const providerArg = value("--providers", null)
const providers = providerArg ? String(providerArg).split(",").map((s) => s.trim()).filter(Boolean) : null
const probeModelsArg = value("--probe-models", null)
const probeModels = probeModelsArg ? new Set(String(probeModelsArg).split(",").map((s) => s.trim()).filter(Boolean)) : null
const deprioritizeArg = value("--deprioritize-providers", null)
  const deprioritizedProviders = new Set(
    deprioritizeArg ? String(deprioritizeArg).split(",").map((s) => s.trim()).filter(Boolean) : [],
  )
  // probe --probe-models ids absent from every catalogue. Filled during the
  // catalogue filter above; emitted as synthetic not-served rows after probing.
  const missingProbeModels = []
const currentPoolPath = value("--current-pool", null)
const maxPerProvider = Math.max(1, Number(value("--max", "50")) || 50)
const minContext = Math.max(0, Number(value("--min-context", String(MIN_CONTEXT))) || MIN_CONTEXT)
const minScore = Math.max(0, Number(value("--min-score", String(MIN_SCORE))) || MIN_SCORE)
const timeoutMs = Math.max(1_000, Number(value("--timeout", "12000")) || 12_000)
const delayMs = Math.max(0, Number(value("--delay", "300")) || 300)
const budgetMin = Math.max(1, Number(value("--budget-min", "30")) || 30)
const budgetMs = budgetMin * 60_000
  const OUT = value("--out", DEFAULT_OUT)
  const writeResults = !has("--no-write")
  // module-level OUT/writeResults are used as defaults for main() options
const freeOnlyFlag = has("--free-only")

// ── discovery ───────────────────────────────────────────────────────────────
/** Parse `opencode models --verbose <provider>`: alternating id line + JSON block. */
function parseVerbose(text) {
  const rows = []
  let id = null
  let buf = []
  const flush = () => {
    if (!id || buf.length === 0) return false
    try {
      const parsed = JSON.parse(buf.join("\n"))
      rows.push({ id, model: parsed })
      id = null
      buf = []
      return true
    } catch {
      return false
    }
  }
  for (const line of text.split(/\r?\n/)) {
    const isId = /^\S/.test(line) && !/^[{}]/.test(line)
    if (isId) {
      if (id) flush()
      if (line.startsWith("provider/") || line.includes("/")) {
        id = line.trim()
        buf = []
      }
      continue
    }
    if (id) {
      buf.push(line)
      const trimmed = line.trim()
      if (trimmed === "}" || trimmed === "},") flush()
    }
  }
  flush()
  return rows
}

/** True for concrete text-in/text-out chat models, not media generators, classifiers, or OpenRouter meta-routers. */
function isChatModel(model) {
  const input = model?.capabilities?.input
  const output = model?.capabilities?.output
  if (input?.text === false) return false
  if (output?.text === false) return false
  if (output?.audio || output?.image || output?.video || output?.pdf) return false
  const apiId = String(model?.api?.id ?? "").toLowerCase()
  if (apiId.startsWith("openrouter/")) return false
  if (/content[-_]safety|moderation|classifier/.test(apiId)) return false
  return true
}

function buildProviderEntry(provider, rows) {
  const freeOnly = freeOnlyFlag || FREE_ONLY_PROVIDERS.has(provider)
  const isFree = (model) => (model?.cost?.input ?? 1) === 0 && (model?.cost?.output ?? 1) === 0
  const models = rows
    .filter(({ model }) => model?.api?.id)
    .filter(({ model }) => !freeOnly || isFree(model))
    .filter(({ model }) => !model.status || model.status === "active")
    .filter(({ model }) => isChatModel(model))
    .map(({ id, model }) => ({
      model: id,
      url: model.api.url,
      apiId: model.api.id,
      context: model.limit?.context ?? null,
      output: model.limit?.output ?? null,
      name: model.name ?? id,
      // Ordering only: a zero-cost model is probed before a paid one, so a scan
      // budget is spent on the models the pool is most likely to keep. It never
      // excludes a paid model.
      free: isFree(model),
    }))
  const excluded = models
    .filter((m) => m.context != null && m.context < minContext)
    .map((m) => ({
      model: m.model,
      context: m.context,
      output: m.output,
      reason: `context ${m.context} < minimum ${minContext}`,
    }))
  return {
    provider,
    error: null,
    models: models
      .filter((m) => m.context == null || m.context >= minContext)
      .sort((a, b) => Number(b.free) - Number(a.free)),
    excluded,
  }
}

function freeModels(provider, exec = execFileSync) {
  let text
  try {
    text = exec("opencode", ["models", "--verbose", provider], {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    })
  } catch (error) {
    return { provider, error: `opencode models failed: ${String(error?.message ?? error)}`, models: [], excluded: [] }
  }
  return buildProviderEntry(provider, parseVerbose(text))
}

// ── paid last-resort candidate ──────────────────────────────────────────────
// The pool's ordinary rows stay free-only. This separate block records the
// cheapest PAID opencode-go model so the writer can offer it as an explicit,
// approval-gated last resort. Metric: blended input+output per 1M.
export const RESERVE_PROVIDER = MANIFEST_RESERVE_PROVIDER
export const MIN_RESERVE_CONTEXT = 100_000
export function paidReserveCandidate(provider = RESERVE_PROVIDER, now = Date.now()) {
  let text
  try {
    text = execFileSync("opencode", ["models", "--verbose", provider], {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    })
  } catch {
    return null
  }
  const rows = parseVerbose(text)
    .filter(({ model }) => model?.api?.id)
    .filter(({ model }) => !model.status || model.status === "active")
    .filter(({ model }) => isChatModel(model))
    .filter(({ model }) => (model.cost?.input ?? 0) > 0 || (model.cost?.output ?? 0) > 0)
    .filter(({ model }) => model?.capabilities?.toolcall === true)
    .filter(({ model }) => model?.capabilities?.input?.text !== false && model?.capabilities?.output?.text !== false)
    .filter(({ model }) => (model.limit?.context ?? 0) >= MIN_RESERVE_CONTEXT)
    .map(({ id, model }) => ({
      model: id,
      input: model.cost.input,
      output: model.cost.output,
      blended: Number((model.cost.input + model.cost.output).toFixed(6)),
      context: model.limit.context,
      release: String(model.release_date ?? ""),
    }))
    .sort((a, b) => a.blended - b.blended || b.release.localeCompare(a.release) || a.model.localeCompare(b.model))
  if (rows.length === 0) return null
  const computedAt = new Date(now).toISOString()
  return {
    winner: { ...rows[0], computedAt },
    winners: rows.slice(0, 2).map((row) => ({ ...row, computedAt })),
    top: rows.slice(0, 3),
  }
}

function freeModelsAll(exec = execFileSync) {
  let text
  try {
    text = execFileSync("opencode", ["models", "--verbose"], {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    })
  } catch (error) {
    return [{ provider: "all", error: `opencode models failed: ${String(error?.message ?? error)}`, models: [], excluded: [] }]
  }
  const groups = new Map()
  for (const row of parseVerbose(text)) {
    const provider = String(row.model?.providerID ?? row.id.split("/")[0] ?? "")
    if (!provider) continue
    if (!groups.has(provider)) groups.set(provider, [])
    groups.get(provider).push(row)
  }
  return [...groups.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([provider, rows]) => buildProviderEntry(provider, rows))
}

// ── credentials ─────────────────────────────────────────────────────────────
function loadAuth() {
  if (!existsSync(AUTH)) return {}
  try {
    return JSON.parse(readFileSync(AUTH, "utf8"))
  } catch {
    return {}
  }
}
const auth = loadAuth()
const keyFor = (provider) => auth[provider]?.key ?? auth.opencode?.key ?? null
// The Zen gateways reject a request that does not name a session; the value does
// not need to be a real opencode session, it only has to be present.
const runSession = `score-${Date.now().toString(36)}`
const sessionHeader = (provider) => (SESSION_PROVIDERS.has(provider) ? { "x-opencode-session": runSession } : {})

// ── probing ─────────────────────────────────────────────────────────────────
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function failureText(error) {
  if (!error) return "error"
  if (typeof error === "string") return error
  if (error?.data?.message) return error.data.message
  if (error?.message) return error.message
  if (error?.name) return error.name
  try {
    return JSON.stringify(error).slice(0, 240)
  } catch {
    return "error"
  }
}

let sessionServerPromise = null
let sessionServerProc = null

function startSessionServer() {
  if (sessionServerPromise) return sessionServerPromise
  sessionServerPromise = new Promise((resolve, reject) => {
    let resolved = false
    let output = ""
    let proc
    try {
      proc = spawn("opencode", ["serve", "--hostname=127.0.0.1", "--port=0", "--pure"], {
        stdio: ["ignore", "pipe", "pipe"],
      })
    } catch (error) {
      sessionServerPromise = null
      sessionServerProc = null
      reject(error)
      return
    }
    sessionServerProc = proc

    const timer = setTimeout(() => {
      if (resolved) return
      resolved = true
      try {
        proc.kill()
      } catch {}
      sessionServerPromise = null
      sessionServerProc = null
      reject(new Error("opencode serve timeout"))
    }, 15000)

    const onData = (chunk) => {
      if (resolved) return
      output += chunk.toString()
      const match = output.match(/opencode server listening on (https?:\/\/\S+)/)
      if (match) {
        resolved = true
        clearTimeout(timer)
        const url = match[1].replace(/\/+$/, "")
        resolve({ url, proc })
      }
    }
    proc.stdout.on("data", onData)
    proc.stderr.on("data", onData)

    proc.on("error", (error) => {
      if (resolved) return
      resolved = true
      clearTimeout(timer)
      sessionServerPromise = null
      sessionServerProc = null
      reject(error)
    })

    proc.on("exit", () => {
      if (sessionServerProc === proc) {
        sessionServerProc = null
        sessionServerPromise = null
      }
      if (resolved) return
      resolved = true
      clearTimeout(timer)
      reject(new Error("opencode serve exited before ready"))
    })
  })
  return sessionServerPromise
}

function stopSessionServer() {
  if (sessionServerProc) {
    try {
      sessionServerProc.kill()
    } catch {}
    sessionServerProc = null
  }
  sessionServerPromise = null
}
process.on("exit", stopSessionServer)

/**
 * One real request. Returns {ok, ms, reason}. A failure is named, never rounded
 * into a success, and `ms` is only reported for a request that actually ran.
 */
async function probeDirect(candidate, provider, fetchFn = fetch) {
  const key = keyFor(provider)
  if (!key) return { ok: false, ms: null, reason: "no credential in auth.json" }

  const url = `${String(candidate.url).replace(/\/+$/, "")}/chat/completions`
  const started = performance.now()
  try {
    const response = await fetchFn(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${key}`,
        ...sessionHeader(provider),
        ...(PROVIDER_HEADERS[provider] || {}),
      },
      body: JSON.stringify({
        model: candidate.apiId,
        messages: [{ role: "user", content: PROMPT }],
        max_tokens: MAX_TOKENS,
        temperature: 0,
        stream: false,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    })
    const ms = Math.round(performance.now() - started)
    const body = await response.text()
    let parsed = null
    try {
      parsed = JSON.parse(body)
    } catch {}

    if (!response.ok) {
      const detail = parsed?.error?.message ?? body.slice(0, 160)
      const kind = classifyFailure({ status: response.status, reason: detail })
      // Only a true rate limit carries a retry window; credit/timeout/network
      // failures must not become long-lived rate-limit exclusions.
      const retryAfter = kind === "rate-limited" ? retryAfterMs(body, response.headers.get("retry-after")) : undefined
      return { ok: false, ms, reason: `${kind}: ${detail}`, status: response.status, kind, retryAfter }
    }
    // A 200 can still carry an error object (OpenRouter does this).
    if (parsed?.error) {
      const reason = `${parsed.error.message ?? "error"} `.trim()
      const kind = classifyFailure({ status: response.status, reason })
      return { ok: false, ms, reason, status: response.status, kind, retryAfter: kind === "rate-limited" ? retryAfterMs(reason) : undefined }
    }
    if (!Array.isArray(parsed?.choices) || parsed.choices.length === 0) {
      return { ok: false, ms, reason: "no choices in response", status: response.status, kind: "unknown" }
    }
    if (!hasDirectAnswer(parsed)) {
      return { ok: false, ms, reason: "empty completion", status: response.status, kind: "unknown" }
    }
    return { ok: true, ms, reason: "answered", status: response.status, kind: null }
  } catch (error) {
    const ms = Math.round(performance.now() - started)
    const name = error?.name === "TimeoutError" ? "timeout" : String(error?.message ?? error)
    return { ok: false, ms, reason: name, kind: classifyFailure({ reason: name }) }
  }
}

async function probeViaSession(candidate, provider, fetchFn = fetch) {
  const started = performance.now()
  let promptStarted = null
  const directory = encodeURIComponent(process.cwd())
  let id = null
  let server = null
  try {
    server = await startSessionServer()
    const createRes = await fetchFn(`${server.url}/session?directory=${directory}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: `score probe ${candidate.model}` }),
      signal: AbortSignal.timeout(timeoutMs),
    })
    const createText = await createRes.text()
    let createdJson = null
    try {
      createdJson = JSON.parse(createText)
    } catch {}
    if (!createRes.ok) {
      const detail = createdJson?.error?.message ?? createdJson?.message ?? createText.slice(0, 160)
      const ms = Math.round(performance.now() - started)
      const kind = classifyFailure({ status: createRes.status, reason: detail })
      return {
        ok: false,
        ms,
        reason: `session create http ${createRes.status}: ${detail}`,
        status: createRes.status,
        kind,
        retryAfter: kind === "rate-limited" ? retryAfterMs(detail) : undefined,
      }
    }
    id = createdJson?.id ?? createdJson?.data?.id ?? null
    if (!id) {
      const ms = Math.round(performance.now() - started)
      return { ok: false, ms, reason: `no session id: ${createText.slice(0, 160)}`, status: createRes.status, kind: "unknown" }
    }
    promptStarted = performance.now()
    const msgRes = await fetchFn(`${server.url}/session/${id}/message?directory=${directory}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: { providerID: provider, modelID: candidate.apiId },
        system: "You are a connection health check. Reply with the single word: ok",
        parts: [{ type: "text", text: "ok" }],
      }),
      signal: AbortSignal.timeout(timeoutMs),
    })
    const msgText = await msgRes.text()
    let parsed = null
    try {
      parsed = JSON.parse(msgText)
    } catch {}
    const ms = Math.round(performance.now() - (promptStarted ?? started))
    if (!msgRes.ok) {
      const detail = parsed?.error?.message ?? parsed?.message ?? msgText.slice(0, 160)
      const kind = classifyFailure({ status: msgRes.status, reason: detail })
      return {
        ok: false,
        ms,
        reason: `http ${msgRes.status}: ${detail}`,
        status: msgRes.status,
        kind,
        retryAfter: kind === "rate-limited" ? retryAfterMs(detail) : undefined,
      }
    }
    const failure = parsed?.error ?? parsed?.info?.error
    if (failure) {
      const reason = failureText(failure).slice(0, 240)
      const kind = classifyFailure({ status: msgRes.status, reason })
      return {
        ok: false,
        ms,
        reason,
        status: msgRes.status,
        kind,
        retryAfter: kind === "rate-limited" ? retryAfterMs(reason) : undefined,
      }
    }
    if (!parsed?.info) {
      return { ok: false, ms, reason: "no response", status: msgRes.status, kind: "unknown" }
    }
    if (!hasSessionAnswer(parsed)) {
      return { ok: false, ms, reason: "empty completion", status: msgRes.status, kind: "unknown" }
    }
    return { ok: true, ms, reason: "answered", status: msgRes.status, kind: null }
  } catch (error) {
    const ms = Math.round(performance.now() - (promptStarted ?? started))
    if (error?.name === "TimeoutError") {
      return { ok: false, ms, reason: `timeout after ${timeoutMs}ms`, kind: "timeout" }
    }
    const reason = failureText(error).slice(0, 240)
    const kind = classifyFailure({ reason })
    return { ok: false, ms, reason, kind, retryAfter: kind === "rate-limited" ? retryAfterMs(reason) : undefined }
  } finally {
    if (id && server) {
      try {
         await fetchFn(`${server.url}/session/${id}?directory=${directory}`, { method: "DELETE" })
      } catch {}
    }
  }
}

function usesSession(provider, candidate) {
  if (SESSION_PROVIDERS.has(provider)) return true
  const url = String(candidate.url ?? "")
  return url.length === 0 || url.includes("${")
}

async function probe(candidate, provider, fetchFn = fetch) {
  if (usesSession(provider, candidate)) return probeViaSession(candidate, provider, fetchFn)
  const outcome = await probeDirect(candidate, provider, fetchFn)
  if (outcome.ok) return outcome
  // A provider whose direct URL is misconfigured can still be reachable
  // through opencode's own provider resolution. A real 401/404 is worth the
  // second path; a permanent agreement/credit refusal is not retried here.
  if (
    outcome.kind === "credential" ||
    outcome.kind === "not-served" ||
    /invalid request path|could not route/i.test(String(outcome.reason ?? ""))
  ) {
    return probeViaSession(candidate, provider, fetchFn)
  }
  return outcome
}

// ── scoring ─────────────────────────────────────────────────────────────────
const clamp01 = (n) => Math.max(0, Math.min(1, n))
const logScore = (n, max) => (n && n > 0 ? clamp01(Math.log2(1 + n) / Math.log2(1 + max)) : 0)
const speedScore = (ms) => (ms == null ? 0 : clamp01((SLOW_MS - ms) / (SLOW_MS - FAST_MS)))

function score(row) {
  if (!row.ok) return null
  const parts = {
    speed: speedScore(row.ms),
    context: logScore(row.context, MAX_CONTEXT),
    output: logScore(row.output, 262_144),
    reliability: 1,
  }
  const value = 100 * (Object.entries(W).reduce((sum, [k, w]) => sum + w * parts[k], 0) / Object.values(W).reduce((a, b) => a + b, 0))
  return { value: Math.round(value * 10) / 10, parts }
}

const pad = (s, n) => String(s).padEnd(n)
const padL = (s, n) => String(s).padStart(n)

export async function main({
  exec = execFileSync,
  fetchFn = fetch,
  limitDir = null,
  now = Date.now(),
  out = OUT,
  write = writeResults,
} = {}) {
  const resolvedLimitDir = limitDir ?? limitStateDir()
  const currentPoolText = (() => {
    if (!currentPoolPath) return ""
    try {
      return readFileSync(currentPoolPath, "utf8")
    } catch {
      return ""
    }
  })()
  const excludedProviders = parsePoolDirectives(currentPoolText)
  let scanned = providers ? providers.map((provider) => freeModels(provider, exec)) : freeModelsAll(exec)
  if (excludedProviders.size > 0) {
    scanned = scanned.filter((entry) => !excludedProviders.has(entry.provider))
    if (scanned.length === 0) console.log(c.yellow(`every provider was excluded by pool.txt directives; nothing to probe`))
  }
  // Core providers first, then the free-only middle tier, then the slow paid
  // catalogues — and explicitly deprioritized providers last. Ordering only;
  // every provider is still probed if time allows.
  scanned.sort(
    (a, b) =>
      Number(deprioritizedProviders.has(a.provider)) - Number(deprioritizedProviders.has(b.provider)) ||
      providerRank(a.provider) - providerRank(b.provider) ||
      String(a.provider).localeCompare(String(b.provider)),
  )
  const currentSlots = parsePoolSlots(currentPoolText).filter(
    (slot) => !excludedProviders.has(String(slot.model).split("/")[0]),
  )
  // Gateway aliases probe the same upstream catalogue as openrouter. Scanning
  // all of them is pure duplication (and cost); only verify the ones that are
  // actually in the pool. `openrouter` keeps the full catalogue scan.
  const currentSlotModels = new Set(currentSlots.map((slot) => slot.model))
  scanned = restrictAliasCatalogues(scanned, currentSlotModels)
  if (probeModels && probeModels.size > 0) {
    const seen = new Set()
    scanned = scanned.flatMap((entry) => {
      if (entry.error) return []
      const models = (entry.models ?? []).filter((candidate) => probeModels.has(candidate.model))
      models.forEach((candidate) => seen.add(candidate.model))
      if (models.length === 0) return []
      return [{ ...entry, models }]
    })
    missingProbeModels.push(...[...probeModels].filter((model) => !seen.has(model)))
  }
  const results = []
  const deadline = Date.now() + budgetMs
  const skippedProviders = []
  let budgetHit = false
  // E6: once a paid credit/billing failure lands on a provider, skip its
  // remaining paid candidates this run (free candidates are unaffected).
  const paidCreditSkippedProviders = new Set()
  let paidCreditSkipped = 0

  for (const entry of scanned) {
    if (Date.now() >= deadline) {
      budgetHit = true
      skippedProviders.push(entry.provider)
      console.log(c.yellow(`\n${entry.provider}: skipped (scan budget of ${budgetMin}m reached)`))
      continue
    }
    if (entry.error) {
      console.log(c.red(`\n${entry.provider}: ${entry.error}`))
      results.push({ provider: entry.provider, error: entry.error, rows: [], excluded: [] })
      continue
    }
    const cap = candidateCapFor(entry.provider, probeModels)
    const capped = cap != null ? entry.models.slice(0, cap) : entry.models
    if (cap != null && entry.models.length > cap) {
      console.log(c.grey(`  account-window cap: ${entry.models.length} -> ${cap} candidate(s) for ${entry.provider}`))
    }
    const dailyExhausted = readDailyExhaustedModels(resolvedLimitDir, now)
    const candidates = capped
      .filter((candidate) => !dailyExhausted.has(candidate.model))
      .slice(0, maxPerProvider)
    const dailySkipped = capped.length - candidates.length
    console.log(`\n${c.bold(c.cyan(`${symbols.arrow} ${entry.provider} — ${candidates.length} candidate(s)`))}`)
    const scopeNotes = []
    if (entry.models.length > candidates.length) scopeNotes.push(`of ${entry.models.length}`)
    if (dailySkipped) scopeNotes.push(`${dailySkipped} skipped (daily-exhausted)`)
    if (entry.excluded.length) scopeNotes.push(`${entry.excluded.length} excluded (context < ${minContext})`)
    if (scopeNotes.length) console.log(c.grey(`  ${scopeNotes.join(", ")}`))
    if (entry.excluded.length) {
      console.log(c.yellow(`  excluded — context below ${minContext}:`))
      for (const x of entry.excluded) console.log(c.grey(`    ${pad(x.model.replace(`${entry.provider}/`, ""), 52)} ${padL(x.context, 9)}`))
    }
    if (candidates.length === 0) {
      results.push({ provider: entry.provider, error: null, rows: [], excluded: entry.excluded })
      continue
    }
    const rows = []
    let consecutiveTransient = 0
    const progress = createProgress({ total: candidates.length, label: entry.provider })
    let progressBudgetReached = false
    let progressFailed = false
    try {
      for (let index = 0; index < candidates.length; index++) {
        const candidate = candidates[index]
        if (Date.now() >= deadline) {
          budgetHit = true
          entry.truncated = true
          console.log(c.yellow(`  scan budget reached; stopped ${entry.provider} after ${rows.length}/${candidates.length}`))
          progressBudgetReached = true
          break
        }
        progress.update(index, candidate.model)
        // E6: skip remaining paid candidates on a provider that already had a
        // paid credit/billing failure this run. Free candidates are unaffected.
        if (!candidate.free && paidCreditSkippedProviders.has(entry.provider)) {
          paidCreditSkipped++
          console.log(c.grey(`  ${symbols.warn} skipping paid ${candidate.model.replace(`${entry.provider}/`, "")} — ${entry.provider} already had a paid credit failure this run`))
          continue
        }
        let outcome = await probe(candidate, entry.provider, fetchFn)
        for (let attempt = 1; attempt < PROBE_ATTEMPTS && !outcome.ok && retryableProbe(outcome); attempt++) {
          console.log(c.yellow(`  ${symbols.warn} retrying ${candidate.model.replace(`${entry.provider}/`, "")} after ${String(outcome.reason).slice(0, 60)}`))
          await sleep(delayMs)
          progress.update(index, candidate.model)
          outcome = await probe(candidate, entry.provider, fetchFn)
        }
        const kind = outcome.kind ?? classifyFailure({ status: outcome.status, reason: outcome.reason })
        // E6: a paid credit/billing failure on this provider means its remaining
        // paid candidates will not recover this run; skip them (free ones stay).
        if (!outcome.ok && candidate.free === false && isPaidCreditKind(kind)) {
          paidCreditSkippedProviders.add(entry.provider)
        }
        // Only cheap-failure kinds that also stall the scan count toward the
        // breaker. A rate limit is deliberately NOT included: a 429 answers in
        // milliseconds, so truncating on it saves little, and it would leave the
        // provider's pool members unscanned -- which means no current failure row,
        // so their consecutive-failure streak could never advance and they could
        // never retire. Probe every model and record the evidence instead.
        const providerFault = !outcome.ok && ["timeout", "network", "server"].includes(kind)
        consecutiveTransient = providerFault ? consecutiveTransient + 1 : 0
        const row = { provider: entry.provider, ...candidate, ...outcome, score: null }
        row.score = score(row)
        if (row.score && row.score.value < minScore) {
          entry.excluded.push({
            model: row.model,
            context: row.context,
            output: row.output,
            score: row.score.value,
            reason: `score ${row.score.value} < minimum ${minScore}`,
          })
        }
        rows.push(row)
        const verdict = outcome.ok ? humanMs(outcome.ms) : outcome.reason.slice(0, 60)
        const model = candidate.model.replace(`${entry.provider}/`, "")
        if (outcome.ok) console.log(`  ${c.green(`${symbols.ok} ${model} ${verdict}`)}`)
        else console.log(`  ${c.red(`${symbols.fail} ${model} ${verdict}`)}`)
        progress.tick()
        if (consecutiveTransient >= PROVIDER_BREAKER_AFTER) {
          entry.truncated = true
          entry.degraded = true
          console.log(c.red(
            `  ${symbols.warn} provider degraded: ${consecutiveTransient} consecutive ${kind} failures; stopped ${entry.provider} after ${rows.length}/${candidates.length}`,
          ))
          progressFailed = true
          break
        }
        await sleep(delayMs)
      }
    } catch (error) {
      progressFailed = true
      throw error
    } finally {
      if (progressFailed) progress.fail()
      else if (progressBudgetReached) progress.done(c.yellow("budget reached"))
      else progress.done()
    }
    results.push({ provider: entry.provider, error: null, rows, excluded: entry.excluded, truncated: !!entry.truncated, degraded: !!entry.degraded })
  }
  if (budgetHit) {
    console.log(c.yellow(
      `\nscan budget of ${budgetMin}m reached; ${skippedProviders.length} provider(s) skipped and any truncated provider keeps its previous rows.`,
    ))
  }
  stopSessionServer()

  // A canary model absent from every catalogue is not "unscanned" — it is
  // gone. A synthetic not-served row makes the selector drop it (hard-dead)
  // instead of retaining it blindly.
  for (const model of missingProbeModels) {
    const slash = model.indexOf("/")
    const provider = slash === -1 ? "unknown" : model.slice(0, slash)
    const row = {
      provider,
      model,
      url: "",
      apiId: slash === -1 ? model : model.slice(slash + 1),
      context: null,
      output: null,
      ok: false,
      ms: null,
      reason: "not in provider catalogue (model-missing)",
      status: 404,
      kind: "not-served",
      score: null,
      retryAfter: null,
    }
    const entry = results.find((candidate) => candidate.provider === provider)
    if (entry) entry.rows.push(row)
    else results.push({ provider, error: null, rows: [row], excluded: [], truncated: false, degraded: false })
  }

  // Per-provider ranked tables.
  for (const entry of results) {
    if (entry.error || entry.rows.length === 0) continue
    console.log(c.bold(c.cyan(`\n${entry.provider} — ranked`)))
    const ranked = [...entry.rows].filter((r) => r.score && r.score.value >= minScore).sort((a, b) => b.score.value - a.score.value)
    console.log(formatTable({
      headers: ["#", "model", "ctx", "out", "ms", "score"].map((header) => c.bold(c.cyan(header))),
      rows: ranked.map((r, i) => [
        i + 1,
        r.model.replace(`${entry.provider}/`, ""),
        r.context ?? "?",
        r.output ?? "?",
        r.ms == null ? "?" : humanMs(r.ms),
        r.score.value,
      ]),
      align: ["right", "left", "right", "right", "right", "right"],
    }))
    const failed = entry.rows.filter((r) => !r.ok)
    if (failed.length) {
      console.log(c.bold(c.cyan("  unreachable (not ranked):")))
      console.log(formatTable({
        rows: failed.map((r) => [r.model.replace(`${entry.provider}/`, ""), r.reason.slice(0, 90)]),
        align: ["left", "left"],
      }))
    }
  }

  // Models dropped for a too-small context or a too-low score are reported, never ranked.
  const excluded = results.flatMap((e) => e.excluded ?? [])
  if (excluded.length) {
    console.log(c.yellow(`\nexcluded — below the context or score floor (not ranked)`))
    for (const x of excluded) console.log(c.grey(`  ${pad(x.model, 58)}${padL(x.context ?? "?", 9)}  ${x.reason}`))
  }

  // Overall ranking across providers.
  const all = results.flatMap((e) => e.rows).filter((r) => r.score && r.score.value >= minScore)
  all.sort((a, b) => b.score.value - a.score.value)
  if (all.length) {
    console.log(c.bold(c.cyan(`\noverall — best candidate models right now`)))
    console.log(formatTable({
      headers: ["#", "model", "ms", "score"].map((header) => c.bold(c.cyan(header))),
      rows: all.slice(0, 12).map((r, i) => [i + 1, r.model, r.ms == null ? "?" : humanMs(r.ms), r.score.value]),
      align: ["right", "left", "right", "right"],
    }))
  }

  // Previous scores let a transient outage keep the pool it had.
      const previousScores = (() => {
        try {
          return JSON.parse(readFileSync(out, "utf8"))
        } catch {
          return null
        }
      })()
  // The runtime's own learned tokens/minute floor (src/lib/pool.ts). A model
  // below it is dropped at load, so never select it: fill the slot with the next
  // candidate instead of promising a slot that disappears.
  const learnedTpm = (() => {
    try {
      const dataHome = process.env.XDG_DATA_HOME || join(homedir(), ".local", "share")
      return JSON.parse(readFileSync(join(dataHome, "opencode", "agent-pool", "learned-tpm.json"), "utf8"))
    } catch {
      return undefined
    }
  })()
  const observedFailures = (() => {
    try {
      const dataHome = process.env.XDG_DATA_HOME || join(homedir(), ".local", "share")
      return observedHardFailureModels(readFileSync(join(dataHome, "opencode", "agent-pool", "failures.jsonl"), "utf8").split("\n"))
    } catch {
      return new Set()
    }
  })()
  const { selection, warnings, retry } = selectPool({
    excludedModels: observedFailures,
    providers: results
      .filter((entry) => !excludedProviders.has(entry.provider))
      .map((entry) => ({
        provider: entry.provider,
        error: entry.error,
        truncated: entry.truncated,
        rows: entry.rows.map((row) => ({ ...row, score: row.score?.value ?? null })),
        excluded: entry.excluded,
      })),
    previousProviders: (previousScores?.providers ?? []).filter(
      (entry) => !excludedProviders.has(String(entry?.provider ?? "")),
    ),
    currentSlots,
    minContext,
    minScore,
    learnedTpm,
    enforceDiversity: true,
  })
  if (budgetHit) {
    warnings.push(`scan budget of ${budgetMin}m reached; providers not fully scanned keep their previous scores`)
  }

  if (selection.length) {
    console.log(`\nsuggested pool.txt (paste if it matches your judgement — nothing was changed)`)
    console.log(`# scored ${new Date().toISOString()} — opencode-go first (weight 4), small-context providers (weight 2), large-context providers (weight 1), opencode last (max 1)`)
    for (const entry of selection) {
      const ceiling = Number.isFinite(entry.ceiling) && entry.ceiling > entry.weight ? `  ceil:${entry.ceiling}` : ""
      const bucket = entry.bucket ? `  b:${entry.bucket}` : ""
      console.log(`${pad(entry.model, 60)}${entry.weight}${ceiling}${bucket}`)
    }
  }
  if (retry) console.log(`\nlimited: ${retry.models.length} model(s); retry after ${retry.after}`)

  const paidReserve =
    !probeModels || probeModels.size === 0
      ? excludedProviders.has(RESERVE_PROVIDER)
        ? null
        : paidReserveCandidate()
      : excludedProviders.has(RESERVE_PROVIDER)
        ? null
        : (previousScores?.paidReserve ?? null)
  if (paidReserve?.winner) {
    const keptOnProbe = probeModels && probeModels.size > 0
    console.log(
      `\npaid last resort (approval-gated, off unless enabled): ${paidReserve.winner.model} ` +
        `(in ${paidReserve.winner.input} / out ${paidReserve.winner.output} per 1M)` +
        (keptOnProbe ? " (kept from previous scores on probe-limited run)" : ""),
    )
  }

  if (write) {
    try {
      mkdirSync(dirname(out), { recursive: true })
      // A provider the budget skipped has no current rows. Carry its previous
      // entry forward verbatim so the next run still sees it and selectPool can
      // keep its rankable models.
      const scannedNames = new Set(results.map((e) => e.provider))
      const carried = (previousScores?.providers ?? []).filter(
        (p) => !scannedNames.has(String(p?.provider ?? "")) && !excludedProviders.has(String(p?.provider ?? "")),
      )
      const previousByModel = new Map()
      for (const provider of previousScores?.providers ?? []) {
        for (const row of provider?.rows ?? []) {
          if (row?.model) previousByModel.set(row.model, row)
        }
      }
      const payload = {
        generatedAt: new Date().toISOString(),
        weights: W,
        minContext,
        minScore,
        selection,
        warnings,
        retry,
        paidReserve,
        providers: [
          ...results.map((e) => ({
            provider: e.provider,
            error: e.error,
            truncated: !!e.truncated,
            degraded: !!e.degraded,
            excluded: e.excluded ?? [],
            rows: e.rows.flatMap((r) => {
              const current = {
                model: r.model,
                context: r.context,
                output: r.output,
                ok: r.ok,
                ms: r.ms,
                reason: r.reason,
                status: r.status ?? null,
                kind: r.kind ?? null,
                score: r.score?.value ?? null,
                retryAfter: r.retryAfter ?? null,
                failStreak: 0,
              }
              // A transient failure must not erase the last measured ranking:
              // the next run needs it to keep a previously-good model while a
              // gateway is down. But a model that keeps failing scan after scan
              // is not having a bad moment, and the selector must be able to see
              // that: carry a consecutive-failure count forward on both rows so
              // it can retire the slot after MAX_TRANSIENT_STREAK scans. A
              // successful scan emits a fresh row with a zero streak.
              if (r.ok === false && isTransientFailure(r)) {
                const prior = previousByModel.get(r.model)
                const failStreak = Number(prior?.failStreak ?? 0) + 1
                const failed = { ...current, failStreak }
                if (prior?.ok === true && typeof prior.score === "number") return [failed, { ...prior, failStreak }]
                return [failed]
              }
              return [current]
            }),
          })),
          ...carried,
        ],
      }
      writeFileSync(out, JSON.stringify(payload, null, 2) + "\n")
      console.log(`\n${c.green(`${symbols.ok} wrote ${out}`)}`)
    } catch (error) {
      console.error(`\ncould not write ${OUT}: ${String(error?.message ?? error)}`)
      process.exitCode = 1
    }
  }
}

// Run as a CLI only when executed directly; importing for tests does not start a scan.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(String(error?.stack ?? error))
    process.exitCode = 1
  })
}
