import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { PACKAGE_ROOT } from "./package-root.ts"

// Shared model pool for every free-model agent type.
//
// One set of slots is shared by ALL pooled agent types (explore,
// implement, context). A slot is a model, not an agent: load is
// counted per SLOT across every agent type, so total pressure on each slot is
// balanced no matter which kind of work is running. Slot N of any base is the
// same slot, so `explore-2` and `context-2` share one load counter. Two slots may
// name the same model; each keeps its own counter, so listing a model twice gives
// it two independent budgets.
//
// Every slot carries a `weight` (the preset), and that is the only knob. A slot's
// weight is its active-session budget: routing walks the usable slots in
// declaration order and fills each to its weight. There is no second pass and no
// 2x ceiling. When every usable slot is at its weight the pool is at capacity
// (the sum of the weights); a burst past that degrades to even spreading over the
// least-loaded usable slot rather than blocking the caller.
//
// This module holds the state and the decision; src/plugins/agent-pool.ts owns
// the hooks (task routing, limit detection, hang reaping) and
// src/plugins/context-autoupdate.ts borrows a slot directly, because it spawns
// its agent through the session API rather than the task tool and so never
// passes through the task hook.
//
// Which models fill the slots comes from the preset resolution chain (see
// resolveModels), resolved into State.slots and shared by every hook in the
// process. A watcher in src/plugins/agent-pool.ts calls reloadSlots() when a
// source file changes, so an edit reaches the running process.
//
// COST IS THE USER'S CHOICE (US-7). Nothing here, and nothing in the preset
// loader, asks what a model costs or whether it is free: any provider/model-id
// string is accepted, paid or not. The bundled preset happens to be built from
// free models because that is a good default, not because the pool requires it.
// Validation below is STRUCTURAL ONLY -- shape of the models object, weights in
// range, repeats allowed, no slot cap.

export const CLAIM_TTL_MS = 10 * 60 * 1000
/**
 * Streaming fires noteActivity per chunk; the on-disk heartbeat only needs to
 * reach sibling processes well inside the 10-minute claim TTL, so heartbeat
 * publishes are throttled to one per 30s. The in-memory hb stays exact on every
 * event.
 */
export const HEARTBEAT_PUBLISH_MS = 30_000
export const UNBOUND_CLAIM_MS = 2 * 60 * 1000
export const DEAD_FILE_MS = 2 * CLAIM_TTL_MS
export const ORPHAN_TMP_MS = 60 * 1000
export const CATALOG_TTL_MS = 10 * 60 * 1000
export const PROVIDER_LIST_TTL_MS = 60 * 1000
export const STUCK_MIN_AGE_MS = 5 * 60 * 1000
export const STUCK_IDLE_MS = 3 * 60 * 1000
/**
 * Stall rule: past STALL_MIN_AGE_MS, a claim that records no MEANINGFUL progress
 * for STALL_PROGRESS_MS is wedged. Progress is a streaming delta, a completed
 * tool call, step-finish tokens, a completed assistant message, or todo/compaction
 * -- NOT a busy/retry status ping or a session.updated heartbeat. Those are the
 * chatty-hang signature this rule exists to catch, and the reason the absolute
 * ceiling below can stay generous without letting a silent-but-chatty task live.
 */
export const STALL_MIN_AGE_MS = 5 * 60 * 1000
export const STALL_PROGRESS_MS = 10 * 60 * 1000
/** Absolute ceiling on a claim's life. The silence check below can be reset by
 * any message event, so a task that hangs while still trickling output would
 * otherwise never be condemned. This bounds it regardless. */
export const MAX_CLAIM_AGE_MS = 30 * 60 * 1000
export const HANG_COOLDOWN_MS = 10 * 60 * 1000
// A transient upstream outage starts on a short window (60s) and escalates on
// repeats inside the decay window, counting toward quarantine. See coolUnavailable().
export const UNAVAILABLE_COOLDOWN_MS = 60 * 1000
export const RATE_LIMIT_MIN_COOLDOWN_MS = 2 * 60 * 1000
/**
 * The reason a transient outage is filed under.
 *
 * It starts on a short window (60s) and escalates on repeats inside the decay
 * window, and it counts toward quarantine like other repeated failures.
 */
export const UNAVAILABLE_REASON = "endpoint-unavailable"
/**
 * A provider is degraded when several of its models fail with a transient,
 * non-quota reason inside one short window. That is a provider-wide signal, not
 * N independent model bugs, so the whole provider is benched for one flat window
 * and every slot is re-probed together when it lapses. The window is longer than
 * a single-model outage (60s) because a status-site degradation outlives a
 * gateway hiccup, and short enough that a recovered provider returns without a
 * restart. This is never a strike: waiting did not fail the model, the provider
 * did.
 */
export const PROVIDER_DEGRADED_REASON = "provider-degraded"
export const PROVIDER_DEGRADED_COOLDOWN_MS = 30 * 60 * 1000
/**
 * The reason a refresh scan files under when it keeps a transiently failed
 * pool member in place. Written by scripts/refresh-pool.mjs (which cannot call
 * into this module), honoured exactly like a flat outage: the slot is benched,
 * never strike-counted, and re-admitted by the first probe that watches it
 * answer.
 */
export const SCAN_KEPT_REASON = "scan-kept"
/**
 * A route-preflight probe that ran out its short deadline.
 *
 * Preflight asks a candidate one word under a deadline measured in seconds, far
 * shorter than a slow free model needs to answer and shorter than a rate-limited
 * provider hangs inside opencode's upstream retries before surfacing the error.
 * A timeout is not evidence the model is dead or rate-limited: it is skipped for
 * the current routing attempt only and never persisted into shared cooling state
 * or strike memory. The next spawn tries the earlier slot again in declaration
 * order. A genuine limit that arrives inside the deadline is still classified and
 * recorded as quota.
 */
export const PREFLIGHT_TIMEOUT_REASON = "preflight-timeout"
const PROVIDER_DEGRADED_WINDOW_MS = 10 * 60 * 1000
const PROVIDER_DEGRADED_MIN_MODELS = 2
const TRANSIENT_DEGRADATION_REASONS =
  /^(?:no answer|no-answer|hang|timeout|timed out|endpoint-unavailable|provider-degraded|empty response|network|server)$/i
const FLAT_OUTAGE_REASONS = new Set([UNAVAILABLE_REASON, PROVIDER_DEGRADED_REASON, PREFLIGHT_TIMEOUT_REASON])
// A weight is a slot's active-session budget for ONE pass. A slot with a larger
// ceiling keeps accepting work on later passes, up to `ceiling` concurrent
// claims, so the pool's capacity is the sum of the ceilings, not the weights.
// Past MAX_WEIGHT the number stops describing concurrency and becomes a way to
// silence load balancing entirely, which is a config error rather than a value to
// honour.
export const MAX_WEIGHT = 100
// A ceiling is the hard concurrency cap (max parallel sessions) for a slot. It
// may exceed the weight; it may never be below it (a pass cannot fill past its
// own budget). Defaults to the weight, which preserves one-pass behaviour.
export const MAX_CEILING = MAX_WEIGHT
// Minimum usable model context, matching the scorer's floor `MIN_CONTEXT` in
// scripts/pool-selection.mjs. Slots whose recorded context is below this are
// dropped when the slot table is parsed.
export const MIN_SLOT_CONTEXT = 100_000
// The pool's smallest possible request is the 20k context headroom, so a model that cannot accept a single request that size can never serve a pooled task.
export const MIN_SLOT_TPM = 20_000
/** Hard concurrency cap (max parallel sessions) for a slot. A slot with no
 * explicit ceiling keeps the one-pass behaviour: its weight is also its cap. */
export const slotCeiling = (slot: Slot) => slot.ceiling ?? slot.weight

/** The quota group a slot belongs to. Default: the model is its own bucket. */
export const slotBucket = (slot: Slot) => slot.bucket ?? slot.model

export type NotifyPolicy = { mode: "all" | "none" | "set"; providers: Set<string> }
export const DEFAULT_NOTIFY_PROVIDERS = ["opencode", "opencode-go"]
const BUILTIN_NOTIFY_POLICY: NotifyPolicy = { mode: "set", providers: new Set(DEFAULT_NOTIFY_PROVIDERS) }

export const notifySignature = (raw: unknown): string => {
  if (raw === undefined) return ""
  if (raw === "all") return "all"
  if (raw === "none") return "none"
  if (Array.isArray(raw)) {
    const ids = [...new Set(raw.filter((v): v is string => typeof v === "string" && v.trim() !== "").map((v) => v.trim()))].sort()
    return `set:${ids.join(",")}`
  }
  return "invalid"
}

export const notifyPolicy = (raw: unknown, problems?: string[]): NotifyPolicy => {
  if (raw === undefined) return BUILTIN_NOTIFY_POLICY
  if (raw === "all") return { mode: "all", providers: new Set() }
  if (raw === "none") return { mode: "none", providers: new Set() }
  if (Array.isArray(raw)) {
    const ids = raw.filter((v): v is string => typeof v === "string" && v.trim() !== "").map((v) => v.trim())
    if (raw.length > 0 && ids.length === raw.length) return { mode: "set", providers: new Set(ids) }
  }
  problems?.push('notifyProviders must be "all", "none", or an array of provider ids; using the built-in default')
  return BUILTIN_NOTIFY_POLICY
}

/** opencode and opencode-go slots announce the reset notice by default; every other provider is quiet. */
export const notifyDefault = (model: string, policy: NotifyPolicy = BUILTIN_NOTIFY_POLICY): boolean => {
  if (policy.mode === "all") return true
  if (policy.mode === "none") return false
  const slash = model.indexOf("/")
  const provider = slash < 0 ? model : model.slice(0, slash)
  return policy.providers.has(provider)
}

/** The effective setting for one slot: an explicit boolean wins, otherwise the provider default. */
const slotNotify = (slot: Slot, policy: NotifyPolicy = BUILTIN_NOTIFY_POLICY): boolean =>
  typeof slot.notify === "boolean" ? slot.notify : notifyDefault(slot.model, policy)

/**
 * Whether a recovered model should raise the rate-limit-reset notice.
 *
 * opencode/opencode-go announce by default, other providers do not; an explicit
 * `notify` overrides. A model on several lines is announced if any of its slots
 * is effectively on; a model not in the table follows its provider default.
 */
export const announcesReset = (slots: Slot[], model: string, policy: NotifyPolicy = BUILTIN_NOTIFY_POLICY): boolean => {
  const matching = slots.filter((slot) => slot.model === model)
  return matching.length > 0 ? matching.some((slot) => slotNotify(slot, policy)) : notifyDefault(model, policy)
}
// The pool has no fixed slot count: src/agents.ts generates exactly one hidden
// variant per base per resolved slot, and the watcher creates a variant when the
// table grows. This is a loud sanity threshold, not a cap -- a malformed file
// that expands to hundreds of slots is reported but still honoured.
export const SLOTS_WARN_AT = 64
export const COOLDOWN_BASE_MS = 60 * 1000
const COOLDOWN_MAX_MS = 15 * 60 * 1000
// A blank answer is a model defect, not a momentary blip, so it must outlive the
// gap between two spawns.
export const EMPTY_RESPONSE_COOLDOWN_BASE_MS = 10 * 60 * 1000
export const EMPTY_RESPONSE_COOLDOWN_MAX_MS = 60 * 60 * 1000
// A provider quota/limit is not a transient blip: it reopens on the provider's
// own schedule, so a limit-shaped failure is cooled on a far longer curve than a
// generic rate-limit guess. Without this a daily quota produced a fresh 60s window
// every time the previous one lapsed, so the same dead model was re-admitted (and
// its 6 upstream retries re-burned) all day long. `stated` resets -- "Resets in
// 35min" -- still win outright, which is the exact "until the quota restores" case.
export const QUOTA_COOLDOWN_BASE_MS = 15 * 60 * 1000
export const QUOTA_COOLDOWN_MAX_MS = 6 * 60 * 60 * 1000
export const STRIKE_DECAY_MS = 30 * 60 * 1000

/**
 * Trigger 1 threshold: a primary slot cooling this long cannot come back soon,
 * so a standby slot may stand in for its capacity until it recovers. One hour is
 * the quota escalation step at strike 3, which matches the "1-2 hours" intent.
 */
export const LONG_COOLDOWN_MS = 60 * 60 * 1000

/**
 * Trigger 2 threshold: this many failures inside the strike-decay window means
 * a model repeatedly fails with short cooldowns. It is quarantined for the cycle
 * rather than re-admitted on its next 15-minute expiry.
 */
export const QUARANTINE_STRIKES = 4

/**
 * A quarantine is a recovery hint, not a permanent ban. After this long the
 * record expires even if the 12h refresh has not yet re-probed the model; the
 * 15m probe also clears it as soon as the model answers.
 */
export const QUARANTINE_TTL_MS = 6 * 60 * 60 * 1000
/** Accelerated quarantine expiry while survival mode is engaged. */
export const QUARANTINE_SURVIVAL_TTL_MS = 60 * 60 * 1000
/** Below this usable/active ratio the pool enters survival mode. */
export const SURVIVAL_USABLE_RATIO = 0.4
/** Faster cooldown-probe cadence while survival mode is engaged. */
export const SURVIVAL_PROBE_MS = 5 * 60 * 1000

/**
 * Ceiling on a provider-STATED reset ("retry in 45min"), whatever it claims.
 *
 * A stated window is still trusted over the computed backoff, because it is the
 * provider telling us when it reopens. But it is TEXT parsed out of an upstream
 * error, and an uncapped parse turns one bad number into a permanent bench: a
 * real `account_rate_limit` carrying "retry in 329917s" (~3.8 days) cooled a
 * slot for 91.6 hours, so a provider that had already recovered stayed excluded
 * for days while every delegated spawn queued behind the two survivors.
 *
 * The quota cap is the right ceiling: long enough to honour a genuine daily
 * reset, short enough that a malformed number cannot remove a model for days.
 * Beyond the cap the value is DISCARDED rather than clamped, so the caller falls
 * back to the ordinary strike backoff instead of treating "at least 6h" as fact.
 */
export const STATED_COOLDOWN_MAX_MS = QUOTA_COOLDOWN_MAX_MS
export const MAX_QUOTA_COOLDOWN_MS = 24 * 60 * 60 * 1000

/**
 * A failure reason that describes a provider quota/allowance rather than a
 * transient blip. Used to pick the longer cooldown curve; the scraper in
 * src/plugins/agent-pool.ts supplies reasons like `quota`, `usage-limit`,
 * `rate-limit`, `too-many-requests`, `overloaded` and `free_tier_limit`.
 * `hang` (the reaper) and `endpoint-unavailable` are deliberately NOT quota
 * reasons: neither is the provider saying "you are out of allowance".
 * `overloaded` is also NOT a quota reason: it is provider pressure, not an
 * allowance window, so it uses the generic cooldown curve.
 */
export const isQuotaReason = (reason: string) =>
  /quota|limit|rate|too-many|budget|429|daily|neurons?|per[\s_-]?day|midnight|tomorrow/i.test(reason)

export type StrikeCause = "quota" | "overload" | "other" | "daily-quota" | "per-minute-quota"

// Per-minute/TPM/RPM quota markers. Conservative: only explicit per-minute
// window wording. Daily wins when the text explicitly reports a daily/calendar
// limit, so this must never classify a daily limit as per-minute.
const PER_MINUTE_QUOTA_PATTERN =
  /\b(?:tokens?\s+per\s+minute|requests?\s+per\s+minute|per[\s_-]?minute|input\s+tokens?\s+per\s+minute|output\s+tokens?\s+per\s+minute|(?:\b|_)tpm\b|(?:\b|_)rpm\b)\b/i

export const isPerMinuteQuotaText = (text: string): boolean =>
  !isDailyQuotaText(text) && PER_MINUTE_QUOTA_PATTERN.test(text)

export const isPerMinuteQuotaReason = (reason: string): boolean =>
  reason === "per-minute-quota" || (isPerMinuteQuotaText(reason) && !isDailyQuotaReason(reason))

// Announcement-honest classifier: "quota" only for explicit rate-limit/quota
// causes. isQuotaReason above is the broad backoff/routing heuristic and is
// NOT the notice classifier. A daily quota is its own cause so callers can tell
// a calendar reset from a rolling rate limit without parsing the reason string.
export const strikeCause = (reason: string): StrikeCause =>
  isDailyQuotaReason(reason)
    ? "daily-quota"
    : isPerMinuteQuotaReason(reason)
      ? "per-minute-quota"
      : /quota|rate[\s_-]?limit|rate-limited|too-many|too many|usage[\s_-]?limit|\b429\b|budget|freelimiterror|free[\s_-]?tier|tier[\s_-]?limit|limits?[\s_-]?(?:reached|exceeded)/i.test(reason)
        ? "quota"
        : /overload|overcapacit/i.test(reason)
          ? "overload"
          : "other"

/**
 * The reason a model id the provider does not serve is filed under.
 *
 * A withdrawn or mistyped model is not a quota: it does not reopen on a
 * schedule, so re-probing it every few minutes only spends requests. It is
 * benched for the quota cap instead, and a later probe re-admits it if the
 * provider starts serving it again.
 */
export const MODEL_MISSING_REASON = "model-missing"
export const MODEL_MISSING_COOLDOWN_MS = QUOTA_COOLDOWN_MAX_MS
export const AUTH_FAILURE_REASON = "auth-failed"
export const AUTH_FAILURE_COOLDOWN_MS = QUOTA_COOLDOWN_MAX_MS
/**
 * Shared `b:` buckets only represent account-wide quota/credential windows.
 * Timeouts, hangs, empty responses, model-specific failures, context overflow,
 * invalid requests and unclassified errors stay per-slot; an unconfirmed
 * single-slot fault must never bench healthy siblings. New/unknown reasons
 * default to per-slot (allowlist, not denylist).
 */
export const BUCKET_WIDE_REASONS = new Set([AUTH_FAILURE_REASON])
export function isBucketWideReason(reason: string, cause?: StrikeCause): boolean {
  const resolved = cause ?? strikeCause(reason)
  if (resolved === "per-minute-quota") return false
  return (
    resolved === "quota" ||
    resolved === "daily-quota" ||
    BUCKET_WIDE_REASONS.has(reason) ||
    isQuotaReason(reason)
  )
}
// The wording opencode uses when a provider does not know a model id:
// "Model not found: provider/model. Did you mean: ...". Deliberately textual --
// a bare 404 can be a gateway route, and benching a healthy model for it would
// take a slot out over a missing endpoint.
const MODEL_MISSING_PATTERN = /(?:unknown|no\s+such)\s+model|model\s+(?:not\s+found|does\s+not\s+exist)|model\s+[^\n]{0,200}?\bis\s+not\s+available\b|not\s+available\s+on\s+the\s+[^\n]{0,80}plan|["']?code["']?\s*:\s*5035/i
export const isModelMissingText = (text: string) => MODEL_MISSING_PATTERN.test(text)

const AUTH_FAILURE_PATTERN =
  /\b401\b|\b403\b|unauthori[sz]ed|not\s+authori[sz]ed|invalid[\s_-]+(?:api[\s_-]?(?:key|token)|token|credential|bearer)|api[\s_-]?key\s+(?:is\s+)?(?:invalid|missing|expired|not\s+valid)|authentication\s+(?:failed|error|required)|incorrect[\s_-]+api[\s_-]?key/i

export const isAuthFailureText = (text: string) => AUTH_FAILURE_PATTERN.test(text)

/**
 * A request the caller cancelled (Escape in the TUI, or the pool aborting its
 * own in-flight session during failover).
 *
 * An abort says nothing about the model. Counting it as a provider failure both
 * pollutes the failure log and, once failures are benched, would cool a healthy
 * slot every time a user changed their mind. The pool's own aborts release the
 * claim before this event can reach a handler; this guard covers the user case.
 */
const ABORT_PATTERN = /MessageAbortedError|"name"\s*:\s*"[^"]*Abort/i
export const isAbortText = (text: string) => ABORT_PATTERN.test(text)

/**
 * The reason a model is filed under when it rejects a request parameter as
 * unsupported.
 *
 * This is a deterministic capability mismatch -- typically a model that
 * advertises reasoning but whose gateway rejects the parameter that goes with
 * it -- so waiting does not fix it and the same spawn would fail forever. It is
 * benched for the quota cap like a missing model, and a later probe re-admits
 * it the moment the same request answers.
 */
export const INVALID_REQUEST_REASON = "invalid-request"
export const INVALID_REQUEST_COOLDOWN_MS = MODEL_MISSING_COOLDOWN_MS

/**
 * A model that cannot accept the agent's assistant/tool turn is unusable for
 * pooled work, even when a plain text completion succeeds. It is not a quota and
 * will not fix itself, so bench it long enough for the refresh to stop selecting it.
 */
export const PROTOCOL_FAILURE_REASON = "protocol-incompatible"
export const PROTOCOL_FAILURE_COOLDOWN_MS = 7 * 24 * 60 * 60 * 1000
const PROTOCOL_FAILURE_PATTERN =
  /requests?\s+ending\s+with\s+a\s+model\s+turn\s+are\s+not\s+supported|model\s+turn[^\n]{0,80}not\s+supported|does\s+not\s+support\s+(?:assistant|model)\s+(?:prefill|turn)/i
export const isProtocolErrorText = (text: string) => PROTOCOL_FAILURE_PATTERN.test(text)

/**
 * A cross-protocol reasoning replay.
 *
 * A subagent replays the caller session's assistant history, including the
 * `reasoning_details` blocks its model produced. opencode refuses to carry those
 * blocks onto a model served by a different protocol, reporting a
 * `provider_metadata` mismatch. This is not evidence about the target model's
 * capability or quota -- it is evidence about the caller/target protocol pair --
 * so it must NOT be strike-counted or benched: on retry the pool would route to
 * another provider, fail the same way, and eventually bench every slot. The
 * caller instead fails over without cooling, and the failed parent/slot pair is
 * excluded for that caller on its next pick. Routing itself stays strict
 * declaration order.
 */
export const CROSS_PROTOCOL_REASON = "cross-protocol"
const CROSS_PROTOCOL_PATTERN =
  /cannot preserve this message field across protocols|stateful assistant history requires matching provider_metadata/i
export const isCrossProtocolText = (text: string) => CROSS_PROTOCOL_PATTERN.test(text)

// Deliberately narrow. A bare "invalid request" or a generic 400 may be our own
// malformed payload, which would fail on every model; benching all of them over
// that would take the pool down. Only a parameter/value-unsupported message is
// evidence about THIS model's contract. The caller additionally requires
// `statusCode === 400` AND `isRetryable === false`, so a transient edge error
// carrying similar words is not mistaken for a capability mismatch.
const UNSUPPORTED_PARAMETER_PATTERN =
  /not\s+a\s+supported\s+value|unsupported\s+(?:value|parameter|field)|(?:invalid|unknown)\s+(?:value|parameter)\s+for|is\s+not\s+supported/i
export const isUnsupportedParameterText = (text: string) => UNSUPPORTED_PARAMETER_PATTERN.test(text)

/**
 * A flaky upstream or transient infrastructure fault (5xx, DNS, socket).
 *
 * Measured against `opencode-go/iceman-contributor-free`, the SAME request
 * can fail or succeed nondeterministically (e.g. `reasoning_display`) and no
 * client field changes the rate; infrastructure faults such as 5xx/internal
 * server errors, streaming failures, DNS, connection reset/refused, timeouts,
 * socket hangups, and fetch failures are likewise transient. These are cooled
 * for one short flat window and re-probed -- never benched like a capability
 * mismatch and never strike-counted -- because retrying is what clears them.
 */
export const TRANSIENT_UPSTREAM_REASON = "upstream-transient"
export const TRANSIENT_UPSTREAM_COOLDOWN_MS = 60 * 1000
const TRANSIENT_UPSTREAM_PATTERN = /reasoning_display|internal[\s_-]?server[\s_-]?error|streaming response failed|EAI_AGAIN|ECONNRESET|ECONNREFUSED|ETIMEDOUT|socket hang up|fetch failed/i
export const isTransientUpstreamText = (text: string) => TRANSIENT_UPSTREAM_PATTERN.test(text)

/**
 * A pool slot. `notify` defaults to on for `opencode`/`opencode-go` models and
 * off for every other provider; an explicit value overrides.
 */
export type Slot = { index: number; model: string; weight: number; ceiling?: number; bucket?: string; notify?: boolean; context?: number; tpm?: number; lastResort?: boolean; standby?: boolean; paidInput?: number; paidOutput?: number }

export type Claim = {
  v: string
  k: number
  m: string
  /** When the claim was taken. Never moved, so hang-age stays anchored to the spawn. */
  t: number
  /**
   * Last proof the target session is alive, refreshed by every message event.
   * Abandonment (TTL) is measured from here, NOT from `t`: a long task that keeps
   * working must keep occupying its slot, otherwise the shared count silently
   * drops it mid-run and the slot oversubscribes.
   */
  hb?: number
  /** Failed abort attempts. The claim is held (not freed) until this gives up. */
  n?: number
  s?: string
  g?: string
  /**
   * Timestamp of the tool part currently running for this claim. While set, the
   * claim is suspended from hung/stalled judgment (a long tool call, or a child
   * waiting on a grandchild task, is work rather than a hang); the absolute
   * MAX_CLAIM_AGE_MS ceiling still applies above the suspension.
   */
  tr?: number
}
export type Strike = { model: string; until: number; strikes: number; reason: string; last: number; cause?: StrikeCause; daily?: boolean }
/** A model flagged by trigger 2 (repeated short failures). It stays out of
 * routing until the next scheduled refresh clears the flag. */
export type Quarantine = { model: string; at: number; strikes: number; reason: string }
export type Sibling = { id: string; claims: Claim[] }
export type Snapshot = {
  counts: Map<number, number>
  cooling: Map<string, Strike>
  siblings: Sibling[]
  own: Map<string, Claim>
  dirReady: boolean
}

export const BASES = ["explore", "implement", "context"]

export const LEARNED_TPM_FILE = "learned-tpm.json"

// ---------------------------------------------------------------------------
// Preset resolution chain
// ---------------------------------------------------------------------------
//
// The pool's slots are configuration, not code. Three sources are consulted in
// this order, and the first one that yields usable slots wins:
//
//   1. plugin options   ["@lawaty/lacode", { "models": { "slots": [...] } }]
//   2. user config      ~/.config/lacode/pool.txt (flat, preferred)
//   3. user config      ~/.config/lacode/pool.json
//   4. bundled preset   <package root>/presets/free-tier.json
//
// Anything missing or unusable falls through silently to the next link; the
// built-in FALLBACK_SLOTS below is the last resort so routing always works. A
// typo in a preset is a logged warning, never an exception -- a pool that cannot
// route takes every parallel spawn in the process down with it.
//
// The explicit `modelsFile` option (tests, and anyone pointing at one file
// explicitly) short-circuits the chain.

/**
 * Package root discovery lives in ./package-root.ts so lightweight consumers
 * (the CLI, the self-updater) can import the path without pulling in this whole
 * module. Re-exported here to keep the `./pool` public surface unchanged.
 */
export { PACKAGE_ROOT }
export const PRESETS_DIR = join(PACKAGE_ROOT, "presets")
export const DEFAULT_PRESET = join(PRESETS_DIR, "free-tier.json")
/** The user's own pool file. Absent is normal and never an error. */
export const USER_CONFIG_DIR = join(homedir(), ".config", "lacode")
export const USER_MODELS_PATH = join(USER_CONFIG_DIR, "pool.json")
/** The flat, hand-edited pool file: `model [weight]` per line. Preferred over pool.json. */
export const USER_MODELS_TXT = join(USER_CONFIG_DIR, "pool.txt")

export const isDefaultPoolOrigin = (origin: string): boolean =>
  origin === "presets/free-tier.json" || origin === "built-in defaults"

export const FALLBACK_SLOTS: Slot[] = [
  { index: 1, model: "opencode/big-pickle", weight: 3 },
  { index: 2, model: "opencode-go/beam-free", weight: 2 },
  { index: 3, model: "opencode/deepseek-v4.1-flash-free", weight: 1 },
  { index: 4, model: "opencode/glm-5.3-flash-free", weight: 1 },
]

export type SlotFile = { slots: Slot[]; problems: string[] }

/** Human-readable origin of a slot list, used in log lines and warnings. */
export type ModelsSource = { slots: Slot[]; problems: string[]; origin: string; policy: NotifyPolicy }

const coerceNotify = (raw: unknown, at: string, model: string, problems: string[], policy: NotifyPolicy = BUILTIN_NOTIFY_POLICY): boolean => {
  if (raw === undefined) return notifyDefault(model, policy)
  if (typeof raw === "boolean") return raw
  if (typeof raw === "string") {
    const s = raw.trim().toLowerCase()
    if (s === "true" || s === "1" || s === "on" || s === "yes") return true
    if (s === "false" || s === "0" || s === "off" || s === "no") return false
    problems.push(`${at} (${model}): notify must be a boolean or one of on/off, got ${JSON.stringify(raw)}; keeping the provider default`)
    return notifyDefault(model, policy)
  }
  problems.push(`${at} (${model}): notify must be a boolean or one of on/off, got ${JSON.stringify(raw)}; keeping the provider default`)
  return notifyDefault(model, policy)
}

// Slot indices are the array position, so the source is the only place a slot
// number exists; nothing downstream can disagree with it. Every entry is
// validated on its own: one bad slot is dropped with a warning, the rest still
// route, unless nothing survives and the built-in defaults take over.
//
// Weight is the slot's active-session budget, so a bad one warns and falls back to 1
// rather than dropping the slot -- losing a model because of a typo in a count would
// cost real capacity. A slot with no weight at all is weight 1.

// The legacy fallback-section marker (`# --- fallback ---` / `[fallback]`). The
// pool is now ONE ordered list: slots are tried in declaration order, so a later
// slot is the implicit fallback for the ones before it. The marker is still
// recognised only so an older hand-written file keeps working -- its entries are
// folded into that single ordered list and the marker itself is a no-op comment.
const FALLBACK_MARKER = /^(?:#\s*-*\s*fallback(?:\s+slots)?\s*-*|\[fallback\])$/i

/** Whether a raw `pool.txt` line is the legacy fallback-section marker. */
export const isFallbackMarker = (line: string): boolean => FALLBACK_MARKER.test(String(line).trim())

// Standby slots live after this marker. They carry real models but are NOT normal
// capacity: routing uses them only to replace primary capacity that a trigger
// took offline (a long cooldown, or a quarantine), and stops using them the
// moment the primary is usable again. This keeps a failed slot from shrinking the
// pool without rewriting pool.txt at runtime.
const STANDBY_MARKER = /^(?:#\s*-*\s*standby(?:\s+slots)?\s*-*|\[standby\])$/i
export const isStandbyMarker = (line: string): boolean => STANDBY_MARKER.test(String(line).trim())

function parseSlotEntry(entry: unknown, at: string, problems: string[], policy: NotifyPolicy = BUILTIN_NOTIFY_POLICY): Slot | undefined {
  const model = typeof (entry as { model?: unknown })?.model === "string" ? ((entry as { model: string }).model).trim() : ""
  // The only per-model rule there is: a slot must be addressable. Whether it
  // costs money is never inspected (US-7), and a model may appear on more than
  // one line: each line is its own slot with its own weight.
  if (!model.includes("/")) {
    problems.push(`${at}: model must be written provider/model-id, got "${model}"`)
    return undefined
  }
  const weight = readWeight(entry, at, model, problems)
  const ceiling = readCeiling(entry, weight, at, model, problems)
  const rawBucket = (entry as { bucket?: unknown })?.bucket
  const bucket = typeof rawBucket === "string" ? rawBucket.trim() : undefined
  if (rawBucket !== undefined && !bucket) {
    problems.push(`${at} (${model}): bucket must be a non-empty name; using the model id`)
  }
  const notify = coerceNotify((entry as { notify?: unknown }).notify, at, model, problems, policy)
  const rawContext = (entry as { context?: unknown })?.context
  let context: number | undefined
  if (rawContext !== undefined) {
    const parsedContext = typeof rawContext === "number" ? rawContext : Number(rawContext)
    if (Number.isFinite(parsedContext) && parsedContext > 0) context = parsedContext
    else problems.push(`${at} (${model}): context must be a positive number, got ${JSON.stringify(rawContext)}; ignoring it`)
  }
  if (context !== undefined && context < MIN_SLOT_CONTEXT) {
    problems.push(`${at} (${model}): context ${context} is below the ${MIN_SLOT_CONTEXT}-token minimum; dropping the slot`)
    return undefined
  }
  const rawTpm = (entry as { tpm?: unknown })?.tpm
  let tpm: number | undefined
  if (rawTpm !== undefined) {
    const parsedTpm = typeof rawTpm === "number" ? rawTpm : Number(rawTpm)
    if (Number.isFinite(parsedTpm) && parsedTpm > 0) tpm = parsedTpm
    else problems.push(`${at} (${model}): tpm must be a positive number, got ${JSON.stringify(rawTpm)}; ignoring it`)
  }
  if (tpm !== undefined && tpm < MIN_SLOT_TPM) {
    problems.push(`${at} (${model}): tpm ${tpm} is below the ${MIN_SLOT_TPM}-token/minute minimum; dropping the slot`)
    return undefined
  }
  const lastResort = (entry as { lastResort?: unknown })?.lastResort === true
  const standby = (entry as { standby?: unknown })?.standby === true
  const rawPaidInput = (entry as { paidInput?: unknown })?.paidInput
  const rawPaidOutput = (entry as { paidOutput?: unknown })?.paidOutput
  const paidInput = Number.isFinite(Number(rawPaidInput)) && Number(rawPaidInput) >= 0 ? Number(rawPaidInput) : undefined
  const paidOutput = Number.isFinite(Number(rawPaidOutput)) && Number(rawPaidOutput) >= 0 ? Number(rawPaidOutput) : undefined
  return { index: 0, model, weight, ...(ceiling === undefined ? {} : { ceiling }), ...(bucket ? { bucket } : {}), notify, ...(context === undefined ? {} : { context }), ...(tpm === undefined ? {} : { tpm }), ...(lastResort ? { lastResort: true } : {}), ...(standby ? { standby: true } : {}), ...(paidInput === undefined ? {} : { paidInput }), ...(paidOutput === undefined ? {} : { paidOutput }) }
}

export function parseSlots(parsed: unknown, origin: string, policy: NotifyPolicy = BUILTIN_NOTIFY_POLICY): SlotFile {
  const problems: string[] = []
  const primaryEntries = (parsed as { slots?: unknown })?.slots
  const fallbackEntries = (parsed as { fallbackSlots?: unknown })?.fallbackSlots
  const standbyEntries = (parsed as { standbySlots?: unknown })?.standbySlots
  const primaryList = Array.isArray(primaryEntries) ? primaryEntries : []
  const fallbackList = Array.isArray(fallbackEntries) ? fallbackEntries : []
  const standbyList = Array.isArray(standbyEntries) ? standbyEntries : []
  if (primaryList.length === 0 && fallbackList.length === 0 && standbyList.length === 0) {
    return { slots: FALLBACK_SLOTS, problems: [`${origin} has no non-empty "slots" array; using built-in defaults`] }
  }
  // The pool is ONE ordered list now. A legacy `fallbackSlots` array is folded
  // onto the tail in order: a later slot is the implicit fallback for the ones
  // before it, so there is no separate tier to keep disjoint.
  if (fallbackList.length > 0) {
    problems.push(`${origin}: "fallbackSlots" is deprecated; its entries are treated as trailing ordered slots`)
  }
  const parseList = (list: unknown[], label: string): Slot[] => {
    const out: Slot[] = []
    list.forEach((entry, i) => {
      const slot = parseSlotEntry(entry, `${label} ${i + 1}`, problems, policy)
      if (slot) out.push(slot)
    })
    return out
  }
  const slots = [...parseList(primaryList, "slot"), ...parseList(fallbackList, "fallback slot"), ...parseList(standbyList, "standby slot").map((slot) => ({ ...slot, standby: true }))].map((slot, i) => ({
    ...slot,
    index: i + 1,
  }))
  if (slots.length > SLOTS_WARN_AT) {
    problems.push(`${origin}: ${slots.length} slots is unusually large, but every entry is kept (the pool has no slot cap)`)
  }
  if (slots.length === 0) {
    problems.push(`${origin} yielded no usable slot; using built-in defaults`)
    return { slots: FALLBACK_SLOTS, problems }
  }
  return { slots, problems }
}

/**
 * Parse the flat, hand-edited pool file: one
 * `<provider>/<model-id> [weight] [ceil:<max-parallel>] [b:<bucket>] [notify:on|off]` per line. `#` starts a comment
 * (whole-line or trailing); blank lines are ignored; a missing weight is 1. A
 * `b:<bucket>` token declares a shared quota group: a confirmed quota/auth
 * failure on any line in the bucket benches every line in it; timeout/hang/model
 * failures remain per-slot. Without one, the model id is its own bucket.
 * The list is ONE ordered table: a later slot is the implicit fallback for the
 * ones before it, used only when every earlier usable slot is at its weight.
 * A legacy `# --- fallback ---` (or `[fallback]`) marker is a no-op comment that
 * folds its entries into the same ordered list. Entries go through the SAME
 * `parseSlots` validation as every other source, so the rules (first-slash
 * split, weight in range, repeats allowed, no slot cap) are identical everywhere.
 */
export function parseTextSlots(text: string, origin: string, policy: NotifyPolicy = BUILTIN_NOTIFY_POLICY): SlotFile {
  const entries: Array<{ model: string; weight?: string; ceiling?: number; bucket?: string; notify?: string; context?: number; tpm?: number; standby?: boolean; paidInput?: number; paidOutput?: number }> = []
  let sawLegacyFallback = false
  let inStandby = false
  for (const raw of text.split(/\r?\n/)) {
    if (isStandbyMarker(raw)) {
      inStandby = true
      continue
    }
    if (isFallbackMarker(raw)) {
      sawLegacyFallback = true
      continue
    }
    const line = raw.split("#")[0].trim()
    if (!line) continue
    const [model, ...rest] = line.split(/\s+/)
    let weight: string | undefined
    let ceiling: number | undefined
    let bucket: string | undefined
    let notify: string | undefined
    let context: number | undefined
    let tpm: number | undefined
    let paidInput: number | undefined
    let paidOutput: number | undefined
    let lastResort = false
    for (const token of rest) {
      if (token.startsWith("in:")) {
        const parsed = Number(token.slice(3))
        if (Number.isFinite(parsed) && parsed >= 0 && paidInput === undefined) paidInput = parsed
        continue
      }
      if (token.startsWith("out:")) {
        const parsed = Number(token.slice(4))
        if (Number.isFinite(parsed) && parsed >= 0 && paidOutput === undefined) paidOutput = parsed
        continue
      }
      if (token.toLowerCase() === "lastresort") {
        lastResort = true
        continue
      }
      if (token.startsWith("notify:")) {
        if (notify === undefined) notify = token.slice("notify:".length)
        continue
      }
      if (token.startsWith("ceil:")) {
        if (ceiling === undefined) {
          const parsedCeiling = Number(token.slice("ceil:".length))
          if (Number.isFinite(parsedCeiling) && parsedCeiling > 0) ceiling = parsedCeiling
        }
        continue
      }
      if (token.startsWith("c:")) {
        if (context === undefined) {
          const parsedContext = Number(token.slice(2))
          if (Number.isFinite(parsedContext) && parsedContext > 0) context = parsedContext
        }
        continue
      }
      if (token.startsWith("tpm:")) {
        if (tpm === undefined) {
          const parsedTpm = Number(token.slice(4))
          if (Number.isFinite(parsedTpm) && parsedTpm > 0) tpm = parsedTpm
        }
        continue
      }
      if (token.startsWith("b:")) {
        if (bucket === undefined) bucket = token.slice(2)
      } else if (weight === undefined) {
        weight = token
      }
    }
    const entry = { model, ...(weight === undefined ? {} : { weight }), ...(ceiling === undefined ? {} : { ceiling }), ...(bucket === undefined ? {} : { bucket }), ...(notify === undefined ? {} : { notify }), ...(context === undefined ? {} : { context }), ...(tpm === undefined ? {} : { tpm }), ...(lastResort ? { lastResort: true } : {}), ...(inStandby ? { standby: true } : {}), ...(paidInput === undefined ? {} : { paidInput }), ...(paidOutput === undefined ? {} : { paidOutput }) }
    entries.push(entry)
  }
  const out = parseSlots({ slots: entries }, origin, policy)
  if (sawLegacyFallback) {
    out.problems.push(`${origin}: "# --- fallback ---" is deprecated; every slot is one ordered list, so its entries are treated as trailing slots`)
  }
  return out
}

/**
 * Parse a slot file that may be JSON (a leading `{`) or the flat line format, so a
 * user can keep either shape in the same file without the loader caring which.
 */
export function parseSlotText(text: string, origin: string, policy: NotifyPolicy = BUILTIN_NOTIFY_POLICY): SlotFile {
  if (text.trimStart().startsWith("{")) {
    try {
      return parseSlots(JSON.parse(text), origin, policy)
    } catch (error) {
      return { slots: FALLBACK_SLOTS, problems: [`${origin} is not valid JSON (${String(error)}); using built-in defaults`] }
    }
  }
  return parseTextSlots(text, origin, policy)
}

const readJSON = (path: string): { ok: true; value: unknown } | { ok: false; error: string } => {
  try {
    return { ok: true, value: JSON.parse(readFileSync(path, "utf8")) }
  } catch (error) {
    return { ok: false, error: String(error) }
  }
}

// Present so a user who finds the preset loader surprising has one place to look.
// An absent user file is NOT a problem to report -- it is the normal case for
// everyone but the package author -- so only an unreadable/!JSON file warns.
function readOptional(path: string, origin: string, problems: string[]) {
  const result = readJSON(path)
  if (!result.ok) {
    if (existsSync(path)) problems.push(`${origin} unreadable (${result.error}); trying the next source`)
    return undefined
  }
  return result.value
}

/** Read a file as text; absent is undefined, unreadable warns once and is undefined. */
function readTextOptional(path: string, origin: string, problems: string[]): string | undefined {
  if (!existsSync(path)) return undefined
  try {
    return readFileSync(path, "utf8")
  } catch (error) {
    problems.push(`${origin} unreadable (${String(error)}); trying the next source`)
    return undefined
  }
}

/**
 * Resolve the slot list through the chain documented above.
 *
 * @param input.models     inline `{ slots: [...] }` from plugin options (highest priority)
 * @param input.modelsFile an explicit file, which short-circuits the chain
 * @param input.notifyProviders per-slot reset-notification provider policy
 */
export function resolveModels(input: { models?: unknown; modelsFile?: string; notifyProviders?: unknown } = {}): ModelsSource {
  const problems: string[] = []
  const policy = notifyPolicy(input.notifyProviders, problems)

  if (input.models !== undefined) {
    const origin = "plugin options"
    if (typeof input.models !== "object" || input.models === null || Array.isArray(input.models)) {
      return { slots: FALLBACK_SLOTS, problems: [...problems, `${origin}: "models" must be an object like {"slots":[...]}`], origin, policy }
    }
    const parsed = parseSlots(input.models, origin, policy)
    return { slots: parsed.slots, problems: [...problems, ...parsed.problems], origin, policy }
  }

  if (input.modelsFile) {
    const parsed = readSlotFile(input.modelsFile, policy)
    return { slots: parsed.slots, problems: [...problems, ...parsed.problems], origin: input.modelsFile, policy }
  }

  // 2. the user's own file — the flat pool.txt first, then the JSON pool.json —
  //    then 3. the bundled preset.
  const text = readTextOptional(USER_MODELS_TXT, USER_MODELS_TXT, problems)
  if (text !== undefined) {
    const parsed = parseSlotText(text, USER_MODELS_TXT, policy)
    if (parsed.slots !== FALLBACK_SLOTS) return { slots: parsed.slots, problems: [...problems, ...parsed.problems], origin: USER_MODELS_TXT, policy }
    problems.push(...parsed.problems)
  }

  const user = readOptional(USER_MODELS_PATH, USER_MODELS_PATH, problems)
  if (user !== undefined) {
    const parsed = parseSlots(user, USER_MODELS_PATH, policy)
    // parseSlots returns the FALLBACK_SLOTS array itself when it had to give up,
    // which is the honest signal that the user's file was structurally broken:
    // fall through to the bundled preset rather than leaving the pool on the
    // generic fallback while a real preset is sitting right there.
    if (parsed.slots !== FALLBACK_SLOTS) return { slots: parsed.slots, problems: [...problems, ...parsed.problems], origin: USER_MODELS_PATH, policy }
    problems.push(...parsed.problems)
  }

  const preset = readOptional(DEFAULT_PRESET, DEFAULT_PRESET, problems)
  if (preset !== undefined) {
    const parsed = parseSlots(preset, "presets/free-tier.json", policy)
    return { slots: parsed.slots, problems: [...problems, ...parsed.problems], origin: "presets/free-tier.json", policy }
  }

  return { slots: FALLBACK_SLOTS, problems: [...problems, `no pool source found (${USER_MODELS_TXT}, ${USER_MODELS_PATH}, ${DEFAULT_PRESET}); using built-in defaults`], origin: "built-in defaults", policy }
}

export function readSlotFile(path: string, policy: NotifyPolicy = BUILTIN_NOTIFY_POLICY): SlotFile {
  let text: string
  try {
    text = readFileSync(path, "utf8")
  } catch (error) {
    return { slots: FALLBACK_SLOTS, problems: [`${path} unreadable (${String(error)}); using built-in defaults`] }
  }
  return parseSlotText(text, path, policy)
}

/**
 * Make `~/.config/lacode/` exist so a user can drop a `pool.txt` (or `pool.json`) into it without
 * first having to `mkdir`. Called once at plugin startup, never during a read:
 * a library that creates directories as a side effect of being asked a question
 * is a library nobody trusts. Never throws -- an unwritable HOME just means the
 * bundled preset is used, which is the normal case anyway.
 */
export function ensureUserConfigDir(): boolean {
  try {
    mkdirSync(USER_CONFIG_DIR, { recursive: true })
    return true
  } catch {
    return false
  }
}

// `weight` is the slot's active-session budget; absent means 1. `tier` is the
// pre-weight spelling, accepted as a deprecated alias
// (primary -> 2, overflow -> 1) so a host that has not been re-deployed keeps two
// slots' worth of headroom instead of silently collapsing to a budget of one each.
function readWeight(entry: unknown, at: string, model: string, problems: string[]): number {
  const raw = (entry as { weight?: unknown })?.weight
  if (raw === undefined) {
    const legacy = (entry as { tier?: unknown })?.tier
    if (legacy !== undefined) {
      // One line per distinct value: warnOnce collapses the repeats, so a whole
      // legacy file logs once for "primary" and once for "overflow".
      problems.push(
        `weight: "tier" is deprecated; write "weight" instead (primary is weight 2, overflow is weight 1), got ${JSON.stringify(legacy)}`,
      )
      if (legacy === "primary" || legacy === "overflow") return legacy === "primary" ? 2 : 1
    }
    return 1
  }
  const weight = typeof raw === "number" ? raw : Number(raw)
  if (!Number.isFinite(weight) || weight <= 0 || weight > MAX_WEIGHT) {
    problems.push(`${at} (${model}): weight must be a number in (0, ${MAX_WEIGHT}], got ${JSON.stringify(raw)}; using weight 1`)
    return 1
  }
  return weight
}

// A ceiling is the slot's hard concurrency cap (max parallel sessions). Absent
// means "same as the weight", which keeps the historical one-pass behaviour.
// A value below the weight is impossible to honour (a pass fills to its own
// budget first), so it is reported and ignored rather than silently shrinking
// the slot. A value past MAX_CEILING is a config error, not a concurrency knob.
function readCeiling(entry: unknown, weight: number, at: string, model: string, problems: string[]): number | undefined {
  const raw = (entry as { ceiling?: unknown })?.ceiling
  if (raw === undefined) return undefined
  const ceiling = typeof raw === "number" ? raw : Number(raw)
  if (!Number.isFinite(ceiling) || ceiling <= 0 || ceiling > MAX_CEILING) {
    problems.push(`${at} (${model}): ceiling must be a number in (0, ${MAX_CEILING}], got ${JSON.stringify(raw)}; using the weight`)
    return undefined
  }
  if (ceiling < weight) {
    problems.push(`${at} (${model}): ceiling ${ceiling} is below weight ${weight}; using the weight as the ceiling`)
    return undefined
  }
  return Math.floor(ceiling)
}

// limit-shaped so it is not reported as an unrecognized failure, but handled by
// its own path: it lifts on its own, so it must not accumulate strikes.
const UNAVAILABLE_PATTERN = /endpoint\s+is\s+unavailable/i

const LIMIT_PATTERNS = [
  /rate[\s_-]?limit/i,
  /usage limit/i,
  /too many requests/i,
  /\b429\b/,
  /quota/i,
  /budget\s+exhausted|api\s+budget/i,
  /freelimiterror/i,
  /overloaded/i,
  UNAVAILABLE_PATTERN,
]

// A provider with its own limit vocabulary: "limit reached", "daily limit
// reached", "usage limit exceeded", "you have reached your limit".
//
// The CONTEXT family is excluded on purpose. "context limit reached" is a
// prompt that is too long, not a provider that has run out of allowance, and
// benching a model for it would take a healthy provider out of the pool over
// the user's own prompt.
const LIMIT_REACHED_PATTERN = /\blimits?[\s_-]?(?:reached|exceeded)\b|\breached\s+(?:your|the|its)\s+limit\b/i
const CONTEXT_LIMIT_PATTERN = /(?:context|token|length|window|prompt|char|character|byte|size)\s*(?:limit|length|size|window)/i

/**
 * How long a model that reported a context overflow is kept out of routing so the
 * retry lands on a larger slot; this is not a quota strike.
 */
export const CONTEXT_OVERFLOW_COOLDOWN_MS = 10 * 60 * 1000

const CONTEXT_OVERFLOW_PATTERNS = [
  /context[_\s-]*(?:length|window|limit|overflow|exceed)/i,
  /input\s+too\s+long/i,
  /prompt\s+is\s+too\s+long/i,
  /maximum\s+(?:context|prompt|token)/i,
  /reduce\s+the\s+length\s+of\s+(?:the\s+)?messages/i,
]

export const isContextOverflowText = (text: string): boolean =>
  CONTEXT_OVERFLOW_PATTERNS.some((re) => re.test(text))

/**
 * When a provider's stated request limit is below `MIN_SLOT_CONTEXT`, the model
 * is kept out of routing this long (effectively dropped, since LaCode's subagent
 * prompts cannot fit it); not a quota strike.
 */
export const BELOW_MIN_CONTEXT_COOLDOWN_MS = 6 * 60 * 60 * 1000

const REQUEST_TOO_LARGE_PATTERNS = [
  /request\s+too\s+large/i,
  /please\s+reduce\s+your\s+message\s+size/i,
  /limit\s+\d+\s*,\s*requested\s+\d+/i,
  /\(tpm\)/i,
]

export const isRequestTooLargeText = (text: string): boolean =>
  REQUEST_TOO_LARGE_PATTERNS.some((re) => re.test(text))

export const parseStatedTokenLimit = (text: string): number | undefined => {
  for (const re of [/limit\s+(\d+)\s*,\s*requested\s+\d+/i, /limit\s+is\s+(\d+)/i]) {
    const match = text.match(re)
    if (match) {
      const value = Number(match[1])
      if (Number.isFinite(value) && value > 0) return value
    }
  }
  return undefined
}

export function parseRateLimitHeaders(headers: unknown): number | undefined {
  if (typeof headers !== "object" || headers === null || Array.isArray(headers)) return undefined
  for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
    if (key.toLowerCase() !== "x-ratelimit-limit-tokens") continue
    const parsed = typeof value === "number" ? value : typeof value === "string" ? Number(value.trim()) : Number.NaN
    if (Number.isFinite(parsed) && parsed > 0 && Number.isInteger(parsed)) return parsed
    return undefined
  }
  return undefined
}

// The vocabulary a limit is NAMED by. The first alternative that matches
// anywhere in the text wins, so "rate limit reached" is named "rate-limit" and
// "daily limit reached" is named "limit-reached".
const LIMIT_REASON_PATTERN = /rate[\s_-]?limit|usage limit|too many requests|quota|budget\s+exhausted|freelimiterror|overloaded|limits?[\s_-]?(?:reached|exceeded)/i

// Daily provider quota markers. Conservative on purpose: "limit reached" alone is
// NOT daily (that is a generic limit). These markers mean the window reopens on a
// calendar boundary, so the cooldown must last until that reset, not 15m/6h backoff.
// "neurons" is Cloudflare Workers AI's unit ("used the 10,000 neurons daily limit").
const DAILY_QUOTA_PATTERN =
  /\b(?:daily[\s_-]?(?:limit|quota|cap|usage|allowance)|per[\s_-]?day|try\s+again\s+tomorrow)\b|\bneurons?\b|\bresets?\s+(?:at|in)\s+\d{1,2}:\d{2}(?::\d{2})?(?:\s*(?:am|pm|utc|gmt|z))?\b|\bmidnight\b/i

export const isDailyQuotaText = (text: string): boolean => DAILY_QUOTA_PATTERN.test(text)

export const isDailyQuotaReason = (reason: string): boolean => reason === "daily-quota" || isDailyQuotaText(reason)

const CLOCK_RESET_PATTERN = /\bresets?\s+(?:at|in)\s+(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*(am|pm))?(?:\s*(utc|gmt|z|[+-]\d{2}:?\d{2}))?\b/i

/**
 * The next calendar reset for a daily quota.
 *
 * A daily quota reopens on the provider's schedule, not after a guessed backoff.
 * We prefer an explicit clock time stated in the text (`reset at HH:MM`): UTC/GMT/Z
 * or a numeric offset is converted to UTC, and a time with no zone is treated as
 * UTC. When none is stated we fall back to the next UTC midnight. A 5-minute skew
 * is added so we do not re-probe the instant the boundary flips and hit the
 * still-closing window. The result is always in the future (>= now + skew).
 */
export const nextDailyReset = (textOrNow: string | number = "", nowArg = Date.now()): number => {
  const text = typeof textOrNow === "number" ? "" : textOrNow
  const now = typeof textOrNow === "number" ? textOrNow : nowArg
  const skewMs = 5 * 60 * 1000
  const match = CLOCK_RESET_PATTERN.exec(text)
  if (match) {
    let hour = Number(match[1])
    const minute = Number(match[2])
    const second = match[3] ? Number(match[3]) : 0
    const meridiem = match[4]?.toLowerCase()
    const zone = match[5]?.toLowerCase()
    let offsetMinutes = 0
    if (zone && zone !== "utc" && zone !== "gmt" && zone !== "z") {
      const offset = /^([+-])(\d{2}):?(\d{2})$/.exec(zone)
      if (offset) offsetMinutes = (offset[1] === "-" ? -1 : 1) * (Number(offset[2]) * 60 + Number(offset[3]))
    }
    if (hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59 && second >= 0 && second <= 59) {
      if (meridiem === "pm" && hour < 12) hour += 12
      if (meridiem === "am" && hour === 12) hour = 0
      if (hour <= 23) {
        const base = new Date(now)
        let target = Date.UTC(base.getUTCFullYear(), base.getUTCMonth(), base.getUTCDate(), hour, minute, second) - offsetMinutes * 60 * 1000
        if (target <= now) target += 24 * 60 * 60 * 1000
        return target + skewMs
      }
    }
  }
  const base = new Date(now)
  const nextMidnight = Date.UTC(base.getUTCFullYear(), base.getUTCMonth(), base.getUTCDate() + 1, 0, 0, 0)
  return nextMidnight + skewMs
}

export const isLimitText = (text: string) =>
  LIMIT_PATTERNS.some((re) => re.test(text)) ||
  (LIMIT_REACHED_PATTERN.test(text) && !CONTEXT_LIMIT_PATTERN.test(text)) ||
  isDailyQuotaText(text)

/**
 * The name of the limit a text reports, for a cooldown file's `reason`.
 *
 * One vocabulary, read from one place: the pool, the prober and the fail-over
 * path all take the reason from here, so a log line and a cooldown file never
 * spell the same fault two ways. Returns undefined when the text carries no
 * limit at all -- the caller decides what to call that.
 *
 * The SAME predicate that decides whether a text is a limit decides this, so
 * the two cannot disagree: a text the matcher excludes on purpose -- "context
 * limit reached", a prompt that is too long rather than a provider out of
 * allowance -- is given no reason at all, and neither a cooldown file nor the
 * prober's short reason ever calls it a limit.
 */
export const limitReason = (text: string): string | undefined => {
  if (!isLimitText(text)) return undefined
  if (isDailyQuotaText(text)) return "daily-quota"
  if (isPerMinuteQuotaText(text)) return "per-minute-quota"
  return text.match(LIMIT_REASON_PATTERN)?.[0]?.toLowerCase().replace(/[\s_]/g, "-")
}

export const isUnavailableText = (text: string) => UNAVAILABLE_PATTERN.test(text)

// A gateway that cannot serve the request right now: a queue budget exhausted,
// a request aborted on timeout. Like an unavailable endpoint it self-resolves,
// so it is cooled flat rather than escalated as a strike. Deliberately separate
// from LIMIT_PATTERNS: quota/limit semantics must stay untouched.
const TRANSIENT_GATEWAY_PATTERNS = [/queue budget/i, /exceeded queue/i, /aborted due to timeout/i, /timeout/i]

export const isTransientGatewayText = (text: string) => TRANSIENT_GATEWAY_PATTERNS.some((re) => re.test(text))

// Providers sometimes state exactly when the window reopens; prefer that over a
// guessed backoff. Handles "Resets in 35min", "Resets in 2hr 17min", "retry in 90s".
//
// Two things this must get right, and both were wrong at once:
//
//   * BOUNDED. Every branch is capped at STATED_COOLDOWN_MAX_MS, and a value
//     past the cap yields undefined rather than a clamped number -- see that
//     constant. A provider claiming a three-day window is not a source to be
//     believed, and "at least 6h" would be a guess dressed as a fact.
//   * COMPOUND AND DECIMAL SPELLINGS. Providers say "Resets in 2hr 17min",
//     "retry in 21.135242164s" and "Please retry in 1h27m32.036s". Reading
//     only the first integer silently dropped the rest (2h00 instead of 2h17)
//     or missed the window entirely (15m guess instead of 21s), so parse every
//     number+unit pair after `resets/retry in`.
export const statedCooldown = (text: string, maxMs?: number): number | undefined => {
  // A limit-shaped window may be honoured up to MAX_QUOTA_COOLDOWN_MS (24h), so a
  // provider-stated 12h rate limit is not treated as a 15m guess. The 6h cap is
  // only for unclassified/absurd windows. A caller that knows the reason may pass
  // an explicit cap.
  let cap = STATED_COOLDOWN_MAX_MS
  if (typeof maxMs === "number" && Number.isFinite(maxMs) && maxMs > 0) {
    cap = maxMs
  } else if (isLimitText(text)) {
    cap = MAX_QUOTA_COOLDOWN_MS
  }
  const bounded = (ms: number) =>
    Number.isFinite(ms) && ms > 0 && ms <= cap ? ms : undefined
  const lead = /(?:resets?|retry(?:\s+again)?)\s+in\s+([\s\S]{0,80})/i.exec(text)
  if (!lead) return undefined
  const tail = lead[1]
  const unitRe = /(\d+(?:\.\d+)?)\s*(hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)/gi
  let total = 0
  let matched = 0
  let cursor = 0
  let lastRank = Infinity
  for (const part of tail.matchAll(unitRe)) {
    const value = Number(part[1])
    if (!Number.isFinite(value)) break
    const unit = part[2].toLowerCase()
    const rank = unit.startsWith("h") ? 3 : unit.startsWith("m") ? 2 : 1
    // Only the first contiguous, strictly descending h -> m -> s run describes the
    // window; later numbers belong to unrelated text (ids, counts, other clauses).
    if (matched > 0) {
      const gap = tail.slice(cursor, part.index)
      if (gap.trim() !== "" || rank >= lastRank) break
    }
    const factor = rank === 3 ? 60 * 60 * 1000 : rank === 2 ? 60 * 1000 : 1000
    total += value * factor
    matched++
    cursor = part.index + part[0].length
    lastRank = rank
    if (matched >= 3) break
  }
  if (matched === 0) return undefined
  return bounded(Math.round(total))
}

export const retryAfterMs = (headers?: Record<string, string>, maxMs?: number): number | undefined => {
  const cap = typeof maxMs === "number" && Number.isFinite(maxMs) && maxMs > 0 ? maxMs : STATED_COOLDOWN_MAX_MS
  if (!headers) return undefined
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== "retry-after") continue
    const seconds = Number(value)
    if (Number.isFinite(seconds) && seconds > 0) {
      const ms = seconds * 1000
      if (ms > cap) return undefined
      return ms
    }
    const when = Date.parse(value)
    if (Number.isFinite(when)) {
      const delay = when - Date.now()
      if (delay > cap) return undefined
      return Math.max(delay, 1000)
    }
  }
  return undefined
}

export type State = {
  own: Map<string, Claim>
  models: Map<string, string>
  known: Set<string>
  warned: Set<string>
  initialized: boolean
  dirReady: boolean
  catalog: Map<string, string>
  catalogAt: number
  cooling: Map<string, Strike>
  /**
   * Every strike record still inside its decay window, INCLUDING a cooldown whose
   * `until` has already passed. `cooling` is the active subset the router excludes;
   * this is the memory that lets a repeat failure escalate instead of restarting at
   * strike 1. See readLimits.
   */
  strikes: Map<string, Strike>
  /** Models quarantined by trigger 2 until the next scheduled refresh. */
  quarantine: Map<string, Quarantine>
  /** True while pool usability is below the survival threshold (set by the plugin monitor). */
  survival?: boolean
  /**
   * Per-parent-model set of slot models that failed the stateful replay for that
   * parent (cross-protocol). Not a bench: the slot is fine for other parents, but
   * this parent must stop being routed to it or it re-picks the same failing pair
   * forever.
   */
  crossPairs: Map<string, Set<string>>
  activity: Map<string, number>
  /**
   * Last meaningful progress per child session: a message/text delta, a tool
   * completion, step-finish tokens, a completed assistant message, or todo/
   * compaction. Busy/retry pings and session.updated churn are deliberately
   * excluded -- they are the keepalive noise the stalled rule catches.
   */
  progress: Map<string, number>
  /**
   * Sessions this process opened to PROBE a cooled model (see ./probe.ts).
   *
   * A probe is a health check, not work, and three things must be able to tell the
   * difference. Limit detection must not count its failure as new evidence about
   * the provider, or a model that is still limited would be re-cooled a little
   * further every cycle until it could never come back however long it waited. The
   * provider-wide cooldown must not fire from it either — a probe that 429s is
   * evidence about one request, and letting it bench a whole provider turns the
   * prober into a denial of service against its own pool. And the cartographer's
   * idle trigger must skip it, because a probe is a root session like any other and
   * would otherwise start a context run nobody asked for.
   *
   * Held here because this is the one state object every plugin in a process
   * already shares; the probes themselves live in ./probe.ts.
   */
  probes: Set<string>
  /** True while a probe run is in flight, so two runs cannot overlap. */
  probing: boolean
  /** When a probe run last did anything, so the status can say when it last checked. */
  lastProbe: number
  /**
   * When a model last proved it answers (a successful probe, or a task that
   * returned real text). Route preflight trusts a model inside a short TTL, so a
   * healthy pool pays for one tiny probe per model per window instead of one on
   * every spawn. A recorded strike deletes the entry, so a failure is never
   * second-hand proof of health.
   */
  verifiedAt: Map<string, number>
  /**
   * Recently seen `session.created` children, newest last, per parent session.
   * `bindChild` only matches a claim that already exists, so a child that is
   * created before its claim is taken is never bound and the claim can never be
   * aborted. This ring lets the reaper recover that binding later without
   * guessing at unrelated sessions: only children of the claim's own parent,
   * created at or after the claim, are eligible.
   */
  children: Map<string, { id: string; t: number }[]>
  reaped: number
  reaping: boolean
  lastSweep: number
  /** When the shared state directory was last swept of stale files. */
  lastDirSweep: number
  /** When the last heartbeat-driven publish happened; throttles noteActivity writes. */
  lastHeartbeatPublish: number
  /** provider ids opencode reported as connected */
  connected: Set<string>
  /** when the list was last fetched (0 = never) */
  connectedAt: number
  /** true after the first successful fetch, even if the set is empty */
  connectedReady: boolean
  /** providers with positive credential evidence from provider.list() (key, apiKey, env, local baseURL) */
  credentialed: Set<string>
  /** providers whose resolved opencode config has a non-empty apiKey (config hook resolves {env:...}) */
  configCreds: Set<string>
  id: string
  dir: string
  modelsFile?: string
  /** Inline `{ slots: [...] }` from plugin options, if the caller passed one. */
  inlineModels?: unknown
  notifyProviders?: unknown
  notifyPolicy: NotifyPolicy
  origin: string
  slots: Slot[]
  /**
   * How many leading slots (by index, 1-based) this process registered as
   * routable agent variants. When absent, every slot is routable. When set,
   * routing and usability cap to slots with index <= this count while the full
   * table remains in `slots` (so reload diffing sees the whole table).
   */
  routableSlotCount?: number
}

export function state(opts: { id?: string; dir?: string; modelsFile?: string; models?: unknown; notifyProviders?: unknown } = {}): State {
  const id = opts.id ?? String(process.pid)
  const dir = opts.dir ?? join(homedir(), ".local", "share", "opencode", "agent-pool")
  const modelsFile = opts.modelsFile
  const models = opts.models
  const notifyProviders = opts.notifyProviders
  // Keyed by identity so every hook in one process shares one state (same id +
  // dir + models source), while separate ids stay independent. Inline plugin
  // options are keyed by presence, not by value: two calls with the same models
  // object still share, which is what lets the router and the cartographer agree
  // on which slot each other are holding.
  const key = Symbol.for(`agent-pool:state:${id}:${dir}:${modelsFile ?? ""}:${models === undefined ? "" : "inline"}:${notifySignature(notifyProviders)}`)
  const g = globalThis as Record<symbol, State | undefined>
  if (!g[key]) {
    g[key] = {
      own: new Map(),
      models: new Map(),
      known: new Set(),
      warned: new Set(),
      initialized: false,
      dirReady: false,
      catalog: new Map(),
      catalogAt: 0,
      cooling: new Map(),
      strikes: new Map(),
      quarantine: new Map(),
      crossPairs: new Map(),
      activity: new Map(),
      progress: new Map(),
      probes: new Set(),
      probing: false,
      lastProbe: 0,
      verifiedAt: new Map(),
      children: new Map(),
      reaped: 0,
      reaping: false,
      lastSweep: 0,
      lastDirSweep: 0,
      lastHeartbeatPublish: 0,
      connected: new Set(),
      connectedAt: 0,
      connectedReady: false,
      credentialed: new Set(),
      configCreds: new Set(),
      id,
      dir,
      modelsFile,
      inlineModels: models,
      notifyProviders,
      notifyPolicy: BUILTIN_NOTIFY_POLICY,
      origin: "unresolved",
      slots: [],
    }
  }
  return g[key]
}

// Read once per process, on first use. A pool-file watcher reaches a fresh table
// through reloadSlots() below rather than through this cache.
export function ensureSlots(s: State, onWarn: (m: string) => void) {
  if (s.slots.length > 0) return s.slots
  const { slots, problems, origin, policy } = resolveModels({ models: s.inlineModels, modelsFile: s.modelsFile, notifyProviders: s.notifyProviders })
  s.slots = applyLearnedTpm(s, slots, onWarn)
  s.origin = origin
  s.notifyPolicy = policy
  for (const problem of problems) onWarn(problem)
  return s.slots
}

/**
 * Identity of a resolved slot table, by VALUE.
 *
 * resolveModels returns the shared FALLBACK_SLOTS array by reference on several
 * paths, so reference equality says nothing. The origin is part of the identity:
 * deleting pool.txt and falling through to pool.json with the same models still
 * changes where the table came from, and the status line must say so.
 */
const slotSignature = (origin: string, slots: Slot[]) =>
  `${origin}\\u0000${slots.map((slot) => `${slot.index}:${slot.model}:${slot.weight}:${slot.ceiling ?? ""}:${slot.bucket ?? ""}:${slotNotify(slot) ? "1" : "0"}:${slot.tpm ?? ""}:${slot.lastResort ? "r" : "n"}:${slot.standby ? "s" : "p"}:${slot.paidInput ?? ""}:${slot.paidOutput ?? ""}`).join("|")}`

const slotKey = (slot: Slot) =>
  `${slot.index}:${slot.model}:${slot.weight}:${slot.ceiling ?? ""}:${slot.bucket ?? ""}:${slotNotify(slot) ? "1" : "0"}:${slot.tpm ?? ""}:${slot.lastResort ? "r" : "n"}:${slot.standby ? "s" : "p"}:${slot.paidInput ?? ""}:${slot.paidOutput ?? ""}`

export type SlotReload = { changed: boolean; slots: Slot[]; origin: string; changedSlots: Slot[] }

/**
 * Re-resolve the chain and install the result when the slot table changed.
 *
 * ensureSlots() is a read-once cache, so the watcher must come through here.
 * Assigning a new `s.slots` array is safe: every consumer reads it at call time,
 * `snapshot()` counts load by CLAIM.SLOT (claim.k), and `release()` deletes claims by key.
 * What the caller MUST do on a change is re-bind the variant agents -- their model
 * is written by the config hook, not read from `s.slots` at spawn time.
 *
 * A comment or whitespace edit resolves to the same table and reports
 * `changed: false`, so it neither re-binds an agent nor spends a probe.
 */
export function reloadSlots(s: State, onWarn: (m: string) => void): SlotReload {
  const { slots, problems, origin, policy } = resolveModels({ models: s.inlineModels, modelsFile: s.modelsFile, notifyProviders: s.notifyProviders })
  const effective = applyLearnedTpm(s, slots, onWarn)
  const previous = new Map(s.slots.map((slot) => [slot.index, slotKey(slot)]))
  const changedSlots = effective.filter((slot) => previous.get(slot.index) !== slotKey(slot))
  const changed = slotSignature(origin, effective) !== slotSignature(s.origin, s.slots)
  if (!changed) {
    s.notifyPolicy = policy
    return { changed, slots: s.slots, origin: s.origin, changedSlots: [] }
  }
  s.slots = effective
  s.origin = origin
  s.notifyPolicy = policy
  for (const problem of problems) onWarn(problem)
  return { changed, slots: effective, origin, changedSlots }
}

/**
 * The files whose contents can change the resolved slot table, in chain order.
 *
 * An inline `models` option has no file to watch; an explicit `modelsFile`
 * replaces the whole chain. Absent files are included on purpose: watchFile fires
 * when the user creates `pool.txt` for the first time.
 */
export function slotSources(input: { models?: unknown; modelsFile?: string } = {}): string[] {
  if (input.models !== undefined) return []
  if (input.modelsFile) return [input.modelsFile]
  return [USER_MODELS_TXT, USER_MODELS_PATH, DEFAULT_PRESET]
}

const learnedTpmPath = (s: State) => join(s.dir, LEARNED_TPM_FILE)

export function readLearnedTpm(s: State): Record<string, number> {
  try {
    const raw = JSON.parse(readFileSync(learnedTpmPath(s), "utf8")) as unknown
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {}
    const out: Record<string, number> = {}
    for (const [model, value] of Object.entries(raw as Record<string, unknown>)) {
      const n = typeof value === "number" ? value : Number(value)
      if (Number.isFinite(n) && n > 0) out[model] = n
    }
    return out
  } catch {
    return {}
  }
}

export function applyLearnedTpm(s: State, slots: Slot[], onWarn?: (m: string) => void): Slot[] {
  const learned = readLearnedTpm(s)
  const out: Slot[] = []
  for (const slot of slots) {
    // A paid last-resort slot is rarely exercised, so its learned TPM would sit
    // below the floor and silently delete the exact slot that exists for the
    // emergency. Keep it regardless.
    if (slot.lastResort) {
      out.push(slot)
      continue
    }
    const tpm = learned[slot.model]
    if (tpm !== undefined && tpm < MIN_SLOT_TPM) {
      onWarn?.(`learned-tpm: dropping ${slot.model} (tpm ${tpm} < ${MIN_SLOT_TPM})`)
      continue
    }
    if (tpm !== undefined) out.push({ ...slot, tpm: Math.min(slot.tpm ?? tpm, tpm) })
    else out.push(slot)
  }
  return out.map((slot, i) => ({ ...slot, index: i + 1 }))
}

export function noteTpm(s: State, model: string, tpm: number): boolean {
  if (!Number.isFinite(tpm) || tpm <= 0) return false
  const map = readLearnedTpm(s)
  map[model] = tpm
  if (s.dirReady) {
    try {
      const path = learnedTpmPath(s)
      writeFileSync(`${path}.tmp`, JSON.stringify(map))
      renameSync(`${path}.tmp`, path)
    } catch {
      /* learned TPM stays local to this process */
    }
  }
  if (tpm < MIN_SLOT_TPM) {
    s.slots = s.slots.filter((slot) => slot.model !== model).map((slot, i) => ({ ...slot, index: i + 1 }))
    return true
  }
  s.slots = s.slots.map((slot) => (slot.model === model ? { ...slot, tpm: Math.min(slot.tpm ?? tpm, tpm) } : slot))
  return false
}

export const claimKey = (sessionID: string, callID: string) => `${sessionID}:${callID}`
export const selfFile = (id: string) => `claims.${id}.json`
const limitFile = (model: string) => `limit.${model.replace(/[^a-zA-Z0-9._-]/g, "__")}.json`
export const quarantineFile = (model: string) => `quarantine.${model.replace(/[^a-zA-Z0-9._-]/g, "__")}.json`
export const streakFile = (model: string) => `streak.${model.replace(/[^a-zA-Z0-9._-]/g, "__")}.json`

export function init(s: State, onWarn: (m: string) => void) {
  ensureSlots(s, onWarn)
  if (s.initialized) return
  s.initialized = true
  try {
    mkdirSync(s.dir, { recursive: true })
    s.dirReady = true
    try { unlinkSync(join(s.dir, selfFile(s.id))) } catch {} // dead process with a recycled id
  } catch {
    onWarn(`claim dir ${s.dir} unusable; pool load tracked in memory only`)
  }
}

/** How long a stale-file sweep may be deferred.
 *
 * Hourly rather than daily because these files are not merely litter: a stale
 * claims file is re-read on EVERY routing decision, so the window in which one
 * lingers is a window in which the pool is reasoning about a process that no
 * longer exists. The cost is one `readdirSync` of a directory holding a handful
 * of small files, once an hour.
 *
 * Deliberately a TIME WINDOW, not its own timer: the plugin already runs a 30s
 * watchdog, and this rides it as a gate that compares a timestamp and returns.
 * That is one `Date.now()` per tick instead of a second interval to leak when a
 * plugin is torn down. Do not "optimise" this into its own setInterval.
 */
export const STATE_SWEEP_INTERVAL_MS = 60 * 60 * 1000

/**
 * Remove stale files from the shared state directory.
 *
 * `readSiblings` and `readLimits` already reclaim dead claims and lapsed
 * cooldowns -- but only as a SIDE EFFECT of being called, and they are called
 * from `snapshot()`, which only runs when something spawns. So the directory is
 * only ever cleaned by traffic: an idle machine, or one whose process was killed
 * before its next spawn, keeps a dead process's claims file and every lapsed
 * cooldown indefinitely, and those files are read on every routing decision.
 *
 * This is the same policy with no activity required, safe to call on a timer.
 * It deliberately does NOT touch:
 *   * this process's own claims file -- rewritten on every publish
 *   * a cooldown that is still running
 *   * a LAPSED cooldown still inside its strike-decay window, because deleting
 *     that throws the strike count away and restarts the backoff at 1 (the same
 *     reason `readLimits` keeps it).
 *
 * Returns the removed file names so a caller can log them and a test can assert.
 */
export function sweepStateDir(s: State): string[] {
  const removed: string[] = []
  if (!s.dirReady) return removed
  let entries: string[]
  try {
    entries = readdirSync(s.dir)
  } catch {
    return removed
  }
  const now = Date.now()
  const drop = (name: string) => {
    try {
      unlinkSync(join(s.dir, name))
      removed.push(name)
    } catch {
      /* another process won the race; nothing to do */
    }
  }
  for (const entry of entries) {
    let age: number
    try {
      age = now - statSync(join(s.dir, entry)).mtimeMs
    } catch {
      continue
    }
    // A partial write left by a process that died between write and rename.
    // Nothing ever reads it; it is litter.
    if (entry.endsWith(".tmp")) {
      if (age > ORPHAN_TMP_MS) drop(entry)
      continue
    }
    const claim = /^claims\.(.+)\.json$/.exec(entry)
    if (claim) {
      if (claim[1] === s.id) continue
      // A numeric owner is a pid: if it is gone the file holds no work, exactly
      // as readSiblings decides. Reclaim immediately rather than waiting out
      // DEAD_FILE_MS, which is what made a crashed process look busy.
      if (/^\d+$/.test(claim[1]) && !isPidAlive(Number(claim[1]))) {
        drop(entry)
        continue
      }
      if (age > DEAD_FILE_MS) drop(entry)
      continue
    }
    if (entry.startsWith("limit.") && entry.endsWith(".json")) {
      try {
        const strike = JSON.parse(readFileSync(join(s.dir, entry), "utf8")) as Strike
        if (typeof strike.until !== "number") {
          drop(entry)
          continue
        }
        if (strike.until > now) continue
        if (typeof strike.last === "number" && now - strike.last < STRIKE_DECAY_MS) continue
        drop(entry)
      } catch {
        drop(entry) // unreadable or corrupt: the same policy readLimits applies
      }
    }
    if (entry.startsWith("paid-spend.") && entry.endsWith(".json")) {
      // Per-pid spend ledgers: prune anything older than a day so the directory
      // does not accumulate one file per process forever.
      if (age > 24 * 60 * 60 * 1000) drop(entry)
      continue
    }
  }
  return removed
}

// A claim with a tool in flight is exempt from the heartbeat TTL: a long tool
// call or a grandchild task legitimately outlives it, and the absolute ceiling
// still bounds the claim. Without this the slot would be reclaimed mid-tool and
// handed out a second time.
export const claimExpired = (claim: Claim, now: number) =>
  !claim.tr && (now - (claim.hb ?? claim.t) > CLAIM_TTL_MS || (!claim.g && now - claim.t > UNBOUND_CLAIM_MS))

export function pruneOwn(s: State) {
  const now = Date.now()
  let removed = false
  for (const [key, claim] of s.own)
    if (claimExpired(claim, now)) {
      s.own.delete(key)
      if (claim.g) s.progress.delete(claim.g)
      removed = true
    }
  if (removed) publish(s)
}

// Bound the two per-session maps that would otherwise grow for the life of the
// process. Nothing ever removed an entry from either one: `activity` was written
// on EVERY message event (whatever the session) and `children` on every
// `session.created`, so a long-running server accumulated one entry per session
// it had ever seen and held them forever.
//
// Both are only read inside narrow windows, so anything outside them is dead
// weight: `activity` is consulted only for a claim's bound target (idleFor), and
// `children` only for children inside CHILD_MEMORY_MS (backfillChild). An entry
// that is neither a live target nor recent cannot change a routing decision.
function pruneActivity(s: State, now: number) {
  if (s.activity.size === 0) return
  const live = new Set<string>()
  for (const claim of s.own.values()) if (claim.g) live.add(claim.g)
  for (const [id, seen] of s.activity) {
    if (live.has(id)) continue
    if (now - seen > CLAIM_TTL_MS) s.activity.delete(id)
  }
}

function pruneProgress(s: State, now: number) {
  if (s.progress.size === 0) return
  const live = new Set<string>()
  for (const claim of s.own.values()) if (claim.g) live.add(claim.g)
  for (const [id, seen] of s.progress) {
    if (live.has(id)) continue
    if (now - seen > CLAIM_TTL_MS) s.progress.delete(id)
  }
}

function pruneChildren(s: State, now: number) {
  if (s.children.size === 0) return
  for (const [parent, ring] of s.children) {
    const fresh = ring.filter((child) => now - child.t <= CHILD_MEMORY_MS)
    if (fresh.length === 0) s.children.delete(parent)
    else if (fresh.length !== ring.length) s.children.set(parent, fresh)
  }
}

/**
 * The periodic sweep of the two per-session maps, both bounded by AGE rather than
 * by an explicit release. snapshot() calls it on every spawn and the reaper calls
 * it on every sweep, so a process stays bounded whether it is busy or idle -- a
 * server can see thousands of sessions' message events with never a spawn in
 * between. Deliberately does NOT prune own claims: a TTL-expired claim must be
 * found and ABORTED by the reaper (its session would otherwise be orphaned), not
 * dropped here. That is pruneOwn's job, and snapshot() calls it separately.
 */
export function pruneSessions(s: State) {
  const now = Date.now()
  pruneActivity(s, now)
  pruneProgress(s, now)
  pruneChildren(s, now)
}

export function publish(s: State) {
  if (!s.dirReady) return
  const now = Date.now()
  const payload: Record<string, Claim> = {}
  for (const [key, claim] of s.own) if (!claimExpired(claim, now)) payload[key] = claim
  try {
    writeFileSync(join(s.dir, `${selfFile(s.id)}.tmp`), JSON.stringify(payload))
    renameSync(join(s.dir, `${selfFile(s.id)}.tmp`), join(s.dir, selfFile(s.id)))
  } catch {
    s.dirReady = false
  }
}

/** Signal-0 liveness probe: true if `pid` is running. EPERM means alive but not ours. */
const isPidAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

export function readSiblings(s: State): Sibling[] {
  const siblings: Sibling[] = []
  let entries: string[]
  try {
    entries = readdirSync(s.dir)
  } catch {
    return siblings
  }
  const now = Date.now()
  for (const entry of entries) {
    const path = join(s.dir, entry)
    let age: number
    try {
      age = now - statSync(path).mtimeMs
    } catch {
      continue
    }
    if (entry.endsWith(".tmp")) {
      if (age > ORPHAN_TMP_MS) try { unlinkSync(path) } catch {}
      continue
    }
    const match = /^claims\.(.+)\.json$/.exec(entry)
    if (!match || match[1] === s.id) continue
    if (age > DEAD_FILE_MS) {
      try { unlinkSync(path) } catch {}
      continue
    }
    // A claim file whose owning process is gone holds no work, so it must not
    // count as load. Reclaim it immediately rather than waiting out DEAD_FILE_MS:
    // that window left a crashed process's slots looking busy -- and therefore
    // unavailable -- for up to 20 minutes after it died.
    if (/^\d+$/.test(match[1]) && !isPidAlive(Number(match[1]))) {
      try { unlinkSync(path) } catch {}
      continue
    }
    try {
      const parsed = JSON.parse(readFileSync(path, "utf8")) as Record<string, Claim>
      const claims = Object.values(parsed).filter(
        (c) => c && typeof c.v === "string" && typeof c.m === "string" && typeof c.k === "number" && Number.isFinite(c.k) && !claimExpired(c as Claim, now),
      )
      siblings.push({ id: match[1], claims })
    } catch {
      // a sibling that vanished or is unreadable is skipped, never fatal
    }
  }
  return siblings
}

export function readLimits(s: State): Map<string, Strike> {
  const cooling = new Map<string, Strike>()
  const memory = new Map<string, Strike>()
  let entries: string[]
  try {
    entries = readdirSync(s.dir)
  } catch {
    s.cooling = cooling
    s.strikes = memory
    return cooling
  }
  const now = Date.now()
  for (const entry of entries) {
    if (!entry.startsWith("limit.") || !entry.endsWith(".json")) continue
    const path = join(s.dir, entry)
    try {
      const strike = JSON.parse(readFileSync(path, "utf8")) as Strike
      if (typeof strike.until !== "number" || typeof strike.model !== "string") continue
      if (strike.cause !== "quota" && strike.cause !== "overload" && strike.cause !== "other" && strike.cause !== "daily-quota" && strike.cause !== "per-minute-quota") {
        strike.cause = strikeCause(strike.reason ?? "")
      }
      if (typeof strike.daily !== "boolean") {
        strike.daily = strike.cause === "daily-quota" || isDailyQuotaReason(strike.reason ?? "")
      }
      // Endpoint outages escalate and count toward quarantine like any other
      // failure; provider-wide degradation, scanner-kept members and soft
      // preflight timeouts stay flat and out of the strike memory.
      const countsAsStrike =
        strike.reason !== PROVIDER_DEGRADED_REASON &&
        strike.reason !== SCAN_KEPT_REASON &&
        strike.reason !== PREFLIGHT_TIMEOUT_REASON
      if (strike.until > now) {
        cooling.set(strike.model, strike)
        if (countsAsStrike) memory.set(strike.model, strike)
      } else if (typeof strike.last === "number" && now - strike.last < STRIKE_DECAY_MS) {
        // Lapsed, but recent enough that a new failure is still the same streak.
        // Keep the record -- strikes intact -- so the NEXT failure escalates
        // instead of restarting at strike 1. Only its absence from `cooling`
        // re-admits the model; deleting the file here threw the strike count
        // away and reset the backoff on every lapse.
        if (countsAsStrike) memory.set(strike.model, strike)
      } else {
        unlinkSync(path)
      }
    } catch {
      try { unlinkSync(path) } catch {}
    }
  }
  s.cooling = cooling
  s.strikes = memory
  return cooling
}

/**
 * Rebuild the quarantine map from disk. The plugin is the only writer; the
 * refresh script only deletes a file after the model answers a retry probe, so
 * rebuilding here is how a lifted quarantine propagates back into routing.
 */
export const quarantineTtlMs = (survival?: boolean) =>
  survival ? QUARANTINE_SURVIVAL_TTL_MS : QUARANTINE_TTL_MS

const quarantineTtl = (s: State) => quarantineTtlMs(s.survival)

/** True while a quarantine record is still inside its TTL (not expired). */
export function quarantineActive(rec: Pick<Quarantine, "at"> | { at?: number }, now: number, survival?: boolean): boolean {
  return !(typeof rec.at === "number" && now - rec.at >= quarantineTtlMs(survival))
}

export function readQuarantine(s: State): Map<string, Quarantine> {
  const out = new Map<string, Quarantine>()
  if (!s.dirReady) return out
  const now = Date.now()
  let entries: string[]
  try {
    entries = readdirSync(s.dir)
  } catch {
    return out
  }
  for (const entry of entries) {
    if (!entry.startsWith("quarantine.") || !entry.endsWith(".json")) continue
    try {
      const rec = JSON.parse(readFileSync(join(s.dir, entry), "utf8")) as Quarantine
      if (!rec || typeof rec.model !== "string" || !rec.model.includes("/")) continue
      if (!quarantineActive(rec, now, s.survival)) {
        try {
          unlinkSync(join(s.dir, entry))
        } catch {
          /* another process may have removed it already */
        }
        s.quarantine?.delete(rec.model)
        continue
      }
      out.set(rec.model, rec)
    } catch {
      /* an unreadable quarantine record is ignored, never fatal */
    }
  }
  return out
}

/** True while a model's quarantine record is still inside its TTL. */
export function isQuarantined(s: State, model: string, now = Date.now()): boolean {
  const rec = s.quarantine?.get(model)
  if (!rec) return false
  if (!quarantineActive(rec, now, s.survival)) {
    s.quarantine?.delete(model)
    return false
  }
  return true
}

/**
 * Lift quarantine for the named models (or every model when omitted): remove
 * the in-memory record and delete the persisted file. Returns the models cleared.
 */
export function clearQuarantine(s: State, models?: string[]): string[] {
  const cleared: string[] = []
  const wanted = models && models.length > 0 ? new Set(models) : undefined
  if (wanted) {
    for (const model of wanted) {
      if (s.quarantine?.delete(model)) cleared.push(model)
    }
  } else if (s.quarantine) {
    for (const model of [...s.quarantine.keys()]) {
      s.quarantine.delete(model)
      cleared.push(model)
    }
  }
  if (!s.dirReady) return cleared
  let entries: string[]
  try {
    entries = readdirSync(s.dir)
  } catch {
    return cleared
  }
  for (const entry of entries) {
    if (!entry.startsWith("quarantine.") || !entry.endsWith(".json")) continue
    const path = join(s.dir, entry)
    let model: string | undefined
    try {
      const rec = JSON.parse(readFileSync(path, "utf8")) as Quarantine
      if (rec && typeof rec.model === "string") model = rec.model
    } catch {
      model = undefined
    }
    if (wanted && (model === undefined || !wanted.has(model))) continue
    try {
      unlinkSync(path)
      if (model && !cleared.includes(model)) cleared.push(model)
    } catch {
      /* already gone */
    }
  }
  return cleared
}

/** Persist a quarantine flag. Best effort: routing also keeps it in `s.quarantine`. */
export function writeQuarantine(s: State, model: string, rec: Omit<Quarantine, "model">) {
  if (!s.dirReady) return
  // Update the in-memory map immediately so routing this process sees it even
  // before the next snapshot() rebuild.
  s.quarantine?.set(model, { model, ...rec })
  try {
    const target = join(s.dir, quarantineFile(model))
    const tmp = `${target}.tmp`
    writeFileSync(tmp, JSON.stringify({ model, ...rec }))
    renameSync(tmp, target)
  } catch {
    /* best effort */
  }
}

/**
 * Trigger 2: a model that keeps failing with short cooldowns. `strikes >= 4`
 * inside the 30-minute decay window is impossible for a genuinely quota-limited
 * model (it would be cooling long enough not to re-strike) and is exactly the
 * "claims 15 minutes, fails again" signature.
 */
export const shouldQuarantine = (strike: Strike | undefined, now = Date.now()) =>
  !!strike && strike.strikes >= QUARANTINE_STRIKES && now - strike.last < STRIKE_DECAY_MS

/**
 * Durable failure streak, separate from the cooldown file.
 *
 * `clearCooldowns` deletes `limit.<model>.json` (including `strikes`) when a
 * cooldown probe or route preflight answers, so a model that keeps answering
 * tiny probes while failing real work used to reset to strike 1 forever and
 * never reach quarantine. This counter survives those re-admissions and decays
 * on the same 30-minute window as strikes.
 */
export type FailureStreak = { model: string; count: number; last: number }

export function readFailureStreaks(s: State, now = Date.now()): Map<string, FailureStreak> {
  const out = new Map<string, FailureStreak>()
  if (!s.dirReady) return out
  let entries: string[]
  try {
    entries = readdirSync(s.dir)
  } catch {
    return out
  }
  for (const entry of entries) {
    if (!entry.startsWith("streak.") || !entry.endsWith(".json")) continue
    const path = join(s.dir, entry)
    try {
      const rec = JSON.parse(readFileSync(path, "utf8")) as FailureStreak
      if (typeof rec?.model !== "string" || typeof rec.count !== "number" || typeof rec.last !== "number") continue
      if (now - rec.last >= STRIKE_DECAY_MS) {
        try { unlinkSync(path) } catch {}
        continue
      }
      out.set(rec.model, rec)
    } catch {
      try { unlinkSync(path) } catch {}
    }
  }
  return out
}

export function bumpFailureStreak(s: State, model: string, now = Date.now()): FailureStreak | undefined {
  if (!s.dirReady) return undefined
  const current = readFailureStreaks(s, now).get(model)
  const next: FailureStreak = { model, count: current ? current.count + 1 : 1, last: now }
  try {
    const path = join(s.dir, streakFile(model))
    writeFileSync(`${path}.tmp`, JSON.stringify(next))
    renameSync(`${path}.tmp`, path)
  } catch {
    /* best effort; the cooldown limits themselves still apply */
  }
  return next
}

/**
 * Paid-reserve configuration is a CASH budget in cents per paid slot per rolling
 * hour. `0` disables the tier; absent or `true` uses the default 5¢ per slot (so
 * two paid slots = 10¢/h). `false` disables.
 */
export function normalizePaidCents(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) return Math.max(0, value)
  if (value === true) return 5
  return 0
}

/** Total hourly budget: cents-per-slot × paid slot count. */
export function paidBudgetCents(perSlotCents: number, paidSlotCount: number): number {
  return Math.max(0, Number(perSlotCents) || 0) * Math.max(0, Math.floor(Number(paidSlotCount) || 0))
}

/**
 * Reservation to hold against the paid budget for one spawn. The nominal
 * per-slot allowance is the floor; a large prompt on a priced slot reserves its
 * estimated input cost plus a conservative output allowance so a single big
 * task cannot silently overspend the hourly cap.
 */
export function paidReservationCents(
  perSlotCents: number,
  slot: { paidInput?: number; paidOutput?: number },
  neededContext = 0,
  outputReserveTokens = 16_000,
): number {
  const base = Math.max(0, Number(perSlotCents) || 0)
  const estimate = paidCostCents({
    inputTokens: Math.max(0, Number(neededContext) || 0),
    outputTokens: outputReserveTokens,
    inputPrice: slot.paidInput ?? 0,
    outputPrice: slot.paidOutput ?? 0,
  })
  return Math.max(base, estimate ?? 0)
}

/**
 * Cost of a paid session in cents, from per-1M-token prices and token usage.
 * Returns undefined when any input is not a non-negative number.
 */
export function paidCostCents({
  inputTokens,
  outputTokens,
  inputPrice,
  outputPrice,
}: {
  inputTokens: number
  outputTokens: number
  inputPrice: number
  outputPrice: number
}): number | undefined {
  const i = Number(inputTokens)
  const o = Number(outputTokens)
  const ip = Number(inputPrice)
  const op = Number(outputPrice)
  if (![i, o, ip, op].every((n) => Number.isFinite(n) && n >= 0)) return undefined
  return Number((((i * ip + o * op) / 1e6) * 100).toFixed(4))
}

/**
 * Tokens charged for a paid session, summed from its assistant messages.
 *
 * Reasoning tokens are included in the output term: most providers bill them as
 * output, and overestimating is the safe direction for a spend guard. `models`
 * lets the caller verify the charged session really is the paid model (a claim
 * can bind the wrong child under concurrent spawns).
 */
export function assistantUsage(
  messages: Array<{
    info?: { role?: string; providerID?: string; modelID?: string; tokens?: { input?: number; output?: number; reasoning?: number } }
  }>,
): { input: number; output: number; models: Set<string> } {
  let input = 0
  let output = 0
  const models = new Set<string>()
  for (const message of Array.isArray(messages) ? messages : []) {
    if (message?.info?.role !== "assistant") continue
    const tokens = message.info.tokens
    if (tokens) {
      input += Number(tokens.input) || 0
      output += (Number(tokens.output) || 0) + (Number(tokens.reasoning) || 0)
    }
    if (message.info.providerID && message.info.modelID) models.add(`${message.info.providerID}/${message.info.modelID}`)
  }
  return { input, output, models }
}

const PAID_SPEND_PREFIX = "paid-spend."
const PAID_WINDOW_MS = 60 * 60 * 1000

const paidSpendFile = (s: State) => `${PAID_SPEND_PREFIX}${String(s.id).replace(/[^a-zA-Z0-9._-]/g, "__")}.json`

function readSpendRecord(path: string, now: number): { windowStart: number; cents: number } {
  try {
    const rec = JSON.parse(readFileSync(path, "utf8")) as { windowStart?: unknown; cents?: unknown }
    const windowStart = Number(rec?.windowStart)
    const cents = Number(rec?.cents)
    if (!Number.isFinite(windowStart) || !Number.isFinite(cents) || cents < 0) return { windowStart: now, cents: 0 }
    if (now - windowStart >= PAID_WINDOW_MS) return { windowStart: now, cents: 0 }
    return { windowStart, cents }
  } catch {
    return { windowStart: now, cents: 0 }
  }
}

/** This process's rolling-hour spend, used as the base when adding a charge. */
export function readOwnPaidSpend(s: State, now = Date.now()): { windowStart: number; cents: number } {
  return readSpendRecord(join(s.dir, paidSpendFile(s)), now)
}

/** Sum every process's rolling-hour spend (per-pid files, so no lost updates). */
export function readPaidSpend(s: State, now = Date.now()): { windowStart: number; cents: number } {
  let entries: string[]
  try {
    entries = readdirSync(s.dir)
  } catch {
    return { windowStart: now, cents: 0 }
  }
  let cents = 0
  for (const name of entries) {
    if (!name.startsWith(PAID_SPEND_PREFIX) || !name.endsWith(".json")) continue
    cents += readSpendRecord(join(s.dir, name), now).cents
  }
  return { windowStart: now, cents }
}

export function recordPaidSpend(s: State, cents: number, now = Date.now()): { windowStart: number; cents: number } {
  const own = readOwnPaidSpend(s, now)
  const delta = Math.max(0, Number(cents) || 0)
  const next = { windowStart: own.cents === 0 ? now : own.windowStart, cents: own.cents + delta }
  try {
    if (s.dirReady) {
      const target = join(s.dir, paidSpendFile(s))
      const tmp = `${target}.tmp`
      writeFileSync(tmp, JSON.stringify(next))
      renameSync(tmp, target)
    }
  } catch {
    /* best effort */
  }
  return { windowStart: now, cents: readPaidSpend(s, now).cents }
}

/**
 * Record a strike on a model: cool it, count it, and write the record so every
 * process sees it.
 *
 * Outages route through coolUnavailable(), which now starts on a short window
 * but escalates and counts toward quarantine on repeats. Scanner-kept members
 * and soft preflight timeouts stay flat (see readLimits).
 */
export function recordStrike(s: State, model: string, reason: string, stated?: number, causeOverride?: StrikeCause, exactUntil?: number, rawText?: string) {
  if (!s.dirReady) return
  // Outages start on a short window and escalate through coolUnavailable; they
  // now count toward strikes/quarantine on repeat failures.
  if (FLAT_OUTAGE_REASONS.has(reason)) return coolUnavailable(s, model, stated, reason)
  const cause = causeOverride ?? strikeCause(reason)
  // Daily classification requires evidence from real provider text. When raw
  // provider text is supplied, only that text may mark daily (no synthetic
  // reason/cause override). When absent, only genuine daily text in the reason
  // string counts -- never synthetic tokens like "daily-quota"/"quota"/
  // "rate-limited"/"overloaded"/"credit"/timeout/DNS/reset/empty-response.
  const daily = typeof rawText === "string"
    ? isDailyQuotaText(rawText)
    : (reason !== "daily-quota" && isDailyQuotaText(reason))
  const perMinute = !daily && (typeof rawText === "string"
    ? isPerMinuteQuotaText(rawText)
    : (cause === "per-minute-quota" || isPerMinuteQuotaReason(reason)))
  const effectiveCause = daily
    ? "daily-quota"
    : (!perMinute && cause === "daily-quota" && typeof rawText !== "string")
      ? "quota"
      : (perMinute ? "per-minute-quota" : cause)
  const now = Date.now()
  // A shared bucket only expands confirmed account-wide quota/auth failures.
  // Timeouts, hangs, model-specific and unconfirmed errors stay on the struck
  // slot so a single slow/empty line never benches healthy provider siblings.
  // Per-minute/TPM limits are never bucket-wide.
  const bucketWide = !perMinute && isBucketWideReason(reason, daily ? "daily-quota" : effectiveCause)
  const slotsForModel = s.slots.filter((candidate) => candidate.model === model)
  const buckets = [...new Set(slotsForModel.map((slot) => slotBucket(slot)))]
  const targets = !bucketWide
    ? [model]
    : buckets.length === 0
      ? [model]
      : [...new Set(
          s.slots
            .filter((candidate) => buckets.includes(slotBucket(candidate)))
            .map((candidate) => candidate.model),
        )]
  if (targets.length === 0) targets.push(model)
  // The strike streak belongs to the quota group, so take the worst prior.
  const prior = targets
    .map((target) => s.strikes.get(target))
    .filter((candidate): candidate is Strike => Boolean(candidate))
    .reduce<Strike | undefined>((worst, candidate) => (!worst || candidate.strikes > worst.strikes ? candidate : worst), undefined)
  const strikes = prior && now - prior.last < STRIKE_DECAY_MS ? prior.strikes + 1 : 1
  const quota = effectiveCause === "quota" || effectiveCause === "daily-quota" || (isQuotaReason(reason) && effectiveCause !== "overload")
  const emptyAnswer = reason === "empty response"
  const base = quota ? QUOTA_COOLDOWN_BASE_MS : emptyAnswer ? EMPTY_RESPONSE_COOLDOWN_BASE_MS : COOLDOWN_BASE_MS
  const cap = quota ? QUOTA_COOLDOWN_MAX_MS : emptyAnswer ? EMPTY_RESPONSE_COOLDOWN_MAX_MS : COOLDOWN_MAX_MS
  const backoff = Math.min(cap, base * 2 ** (strikes - 1))
  // A quota window may be stated up to 24h; a generic rate-limit window keeps the
  // 6h cap. This must agree with statedCooldown(), or a 12h quota would be parsed
  // correctly and then discarded here.
  const statedCap = quota ? MAX_QUOTA_COOLDOWN_MS : STATED_COOLDOWN_MAX_MS
  const statedOk = typeof stated === "number" && Number.isFinite(stated) && stated > 0 && stated <= statedCap

  // Honour a provider-stated window, but never below the short rate-limit floor:
  // a provider that says "retry in 1s" (or sends no reset) must not let the same
  // slot be re-picked immediately and rate-limited again mid-work.
  // Per-minute/TPM quota is a short rolling window: honour an explicit stated
  // retry (e.g. "retry in 14.05s") with a floor of RATE_LIMIT_MIN_COOLDOWN_MS,
  // but do not use the 900s quota base when no window is stated.
  const cooldown = perMinute
    ? Math.max(statedOk ? stated : RATE_LIMIT_MIN_COOLDOWN_MS, RATE_LIMIT_MIN_COOLDOWN_MS)
    : quota && !daily
      ? Math.max(statedOk ? stated : backoff, RATE_LIMIT_MIN_COOLDOWN_MS)
      : (statedOk ? stated : backoff)

  // A daily quota reopens on a calendar boundary (UTC midnight or a stated UTC clock
  // time), not on a guessed backoff. When the provider states a relative reset
  // ("Resets in 5h"), prefer that exact window: it can be sooner than the next
  // calendar boundary and is the whole point of honouring the reset. The 5-minute
  // skew in nextDailyReset covers the no-relative-reset case.
  const dailyText = typeof rawText === "string" ? rawText : reason
  const computedUntil = daily
    ? (statedOk ? now + stated : nextDailyReset(dailyText, now))
    : now + cooldown
  const until = typeof exactUntil === "number" && Number.isFinite(exactUntil) && exactUntil > now ? exactUntil : computedUntil
  let strike: Strike | undefined
  for (const target of targets) {
    bumpFailureStreak(s, target, now)
    const record: Strike = { model: target, until, strikes, reason, last: now, cause: daily ? "daily-quota" : (perMinute ? "per-minute-quota" : effectiveCause), ...(daily ? { daily: true } : {}) }
    const existing = s.strikes.get(target) ?? s.cooling.get(target)
    // Never shorten a longer quota cooldown already on record (notably a daily reset).
    // Preserve the existing record/limit file, but the target is still struck.
    // Generic/transient (other/overload) records keep the old overwrite behavior.
    // A provider-stated reset is authoritative for the directly struck model; it must win there.
    // Bucket siblings keep P2 preservation (do not downgrade a longer quota window).
    const existingQuotaType = !!existing && (
      existing.daily === true ||
      existing.cause === "daily-quota" ||
      existing.cause === "quota" ||
      existing.cause === "per-minute-quota" ||
      isDailyQuotaReason(existing.reason ?? "") ||
      isPerMinuteQuotaReason(existing.reason ?? "") ||
      isQuotaReason(existing.reason ?? "")
    )
    if (existing && existing.until > record.until && existingQuotaType && (target !== model || !statedOk)) {
      if (target !== model) {
        // Bucket sibling: preserve existing longer quota record/file (P2), but clear stale verification.
        s.cooling.set(target, existing)
        s.strikes.set(target, existing)
        s.verifiedAt.delete(target)
        continue
      }
      // Directly struck model (no authoritative stated reset): keep real strike escalation,
      // but do not shorten the longer quota window.
      const keepDaily = existing.daily === true || record.daily === true
      const merged: Strike = {
        ...record,
        until: existing.until,
        ...(keepDaily ? { daily: true, cause: "daily-quota" as const } : {}),
      }
      s.cooling.set(target, merged)
      s.strikes.set(target, merged)
      s.verifiedAt.delete(target)
      const path = join(s.dir, limitFile(target))
      try {
        writeFileSync(`${path}.tmp`, JSON.stringify(merged))
        renameSync(`${path}.tmp`, path)
      } catch {
        /* cooldown stays local to this process */
      }
      strike = merged
      continue
    }
    s.cooling.set(target, record)
    s.strikes.set(target, record)
    s.verifiedAt.delete(target)
    const path = join(s.dir, limitFile(target))
    try {
      writeFileSync(`${path}.tmp`, JSON.stringify(record))
      renameSync(`${path}.tmp`, path)
    } catch {
      /* cooldown stays local to this process */
    }
    if (target === model) strike = record
  }
  return strike
}

/**
 * Cool a transient upstream outage ("Endpoint is unavailable").
 *
 * It starts on a short window (60s by default) so a momentary gateway hiccup
 * recovers quickly, but repeats inside the strike-decay window escalate
 * (60s -> 2m -> 4m -> ...) and count toward quarantine, so a provider that
 * keeps saying "unavailable" cannot loop forever. A longer cooldown already in
 * force still wins (never shortened).
 */
export function coolUnavailable(s: State, model: string, windowMs = UNAVAILABLE_COOLDOWN_MS, reason = UNAVAILABLE_REASON) {
  if (!s.dirReady) return
  const now = Date.now()
  s.verifiedAt.delete(model)
  const requested = Number.isFinite(windowMs) && windowMs > 0 ? Math.min(windowMs, STATED_COOLDOWN_MAX_MS) : UNAVAILABLE_COOLDOWN_MS
  // Provider-wide degradation, scanner-kept members and soft preflight timeouts
  // stay flat and never count as a strike: waiting did not fail the model.
  const flat =
    reason === PROVIDER_DEGRADED_REASON || reason === SCAN_KEPT_REASON || reason === PREFLIGHT_TIMEOUT_REASON
  if (flat) {
    const existing = s.cooling.get(model)
    const until = Math.max(now + requested, existing?.until ?? 0)
    const record: Strike = { model, until, strikes: 1, reason, last: now }
    s.cooling.set(model, record)
    s.strikes.delete(model)
    const flatPath = join(s.dir, limitFile(model))
    try {
      writeFileSync(`${flatPath}.tmp`, JSON.stringify(record))
      renameSync(`${flatPath}.tmp`, flatPath)
    } catch {
      /* cooldown stays local to this process */
    }
    return record
  }
  // Repeat outages inside the decay window escalate like strikes, so a gateway
  // that keeps answering "unavailable" cannot re-route into a flat 60s loop
  // forever and never reach quarantine.
  const prior = s.strikes.get(model) ?? s.cooling.get(model)
  const recent = !!prior && now - prior.last < STRIKE_DECAY_MS
  const strikes = recent ? Math.max(1, prior.strikes) + 1 : 1
  const base = Math.max(UNAVAILABLE_COOLDOWN_MS, requested)
  const cap = base > COOLDOWN_MAX_MS ? STATED_COOLDOWN_MAX_MS : COOLDOWN_MAX_MS
  const computed = Math.min(cap, base * 2 ** (strikes - 1))
  const existing = s.cooling.get(model)
  const until = Math.max(now + computed, existing?.until ?? 0)
  const strike: Strike = { model, until, strikes, reason, last: now }
  s.cooling.set(model, strike)
  s.strikes.set(model, strike)
  bumpFailureStreak(s, model, now)
  const path = join(s.dir, limitFile(model))
  try {
    writeFileSync(`${path}.tmp`, JSON.stringify(strike))
    renameSync(`${path}.tmp`, path)
  } catch {
    /* cooldown stays local to this process */
  }
  return strike
}

/** What a re-admission reports back: the model, why it was benched, and how long it had left. */
export type ClearedCooldown = { model: string; reason: string; strikes: number; secondsLeft: number }

/**
 * Re-admit ONE model by ending its cooling window while retaining its strike
 * record (count + last), so the 30-minute decay still governs escalation.
 *
 * Used by probe success: a tiny probe answering is proof the endpoint is not
 * hard-down, but it must not erase the memory of repeated real failures. The
 * lapsed limit file is rewritten (not deleted) so every opencode process reads
 * the same state: not cooling, strikes still remembered.
 */
export function liftCooling(s: State, model: string): ClearedCooldown | undefined {
  if (!s.dirReady) return undefined
  const now = Date.now()
  const prior = s.cooling.get(model) ?? s.strikes.get(model)
  if (!prior) {
    try { unlinkSync(join(s.dir, limitFile(model))) } catch {}
    return undefined
  }
  s.cooling.delete(model)
  if (now - prior.last >= STRIKE_DECAY_MS) {
    s.strikes.delete(model)
    try { unlinkSync(join(s.dir, limitFile(model))) } catch {}
    return {
      model,
      reason: typeof prior.reason === "string" ? prior.reason : "unknown",
      strikes: typeof prior.strikes === "number" ? prior.strikes : 0,
      secondsLeft: Math.max(0, Math.ceil((prior.until - now) / 1000)),
    }
  }
  const lapsed: Strike = { ...prior, until: now - 1 }
  s.strikes.set(model, lapsed)
  const path = join(s.dir, limitFile(model))
  try {
    writeFileSync(`${path}.tmp`, JSON.stringify(lapsed))
    renameSync(`${path}.tmp`, path)
  } catch {
    /* cooling is lifted in memory; the stale file only delays cross-process visibility */
  }
  return {
    model,
    reason: typeof prior.reason === "string" ? prior.reason : "unknown",
    strikes: typeof prior.strikes === "number" ? prior.strikes : 0,
    secondsLeft: Math.max(0, Math.ceil((prior.until - now) / 1000)),
  }
}

/**
 * Re-admit cooled models: delete their cooldown files and drop the in-memory record.
 *
 * This is the MECHANISM, not a policy. Nothing calls it to un-bench a model on a
 * schedule or on request — the only caller is a probe that has just watched the
 * model answer (see ./probe.ts), which is the whole difference between a fact and
 * the guess the cooldown file was in the first place.
 *
 * The whole FILE goes, not just its `until`. The strike count is the pool's memory
 * of how badly this model misbehaved, and a model that has demonstrably recovered is
 * not that model any more, so the next failure starts at strike 1 rather than
 * escalating straight back into a long window it has already been cleared of.
 *
 * Deleting the file is also the whole propagation mechanism: `readLimits` rebuilds
 * `cooling`/`strikes` from the directory on every `snapshot()`, so no running
 * opencode process needs a restart and none is asked for.
 *
 * `models` narrows the re-admission to named models. A file that names no readable
 * model cannot be matched against that filter, so it is left for `readLimits` to
 * discard; an unfiltered call takes it with everything else.
 */
export function clearCooldowns(s: State, models?: string[]): ClearedCooldown[] {
  const cleared: ClearedCooldown[] = []
  const now = Date.now()
  const wanted = models && models.length > 0 ? new Set(models) : undefined
  let entries: string[]
  try {
    entries = readdirSync(s.dir)
  } catch {
    return cleared // no state dir: every cooldown is already in memory only
  }
  for (const entry of entries) {
    if (!entry.startsWith("limit.") || !entry.endsWith(".json")) continue
    const path = join(s.dir, entry)
    let strike: Strike | undefined
    try {
      const parsed = JSON.parse(readFileSync(path, "utf8")) as Strike
      if (parsed && typeof parsed.model === "string") strike = parsed
    } catch {
      strike = undefined
    }
    if (wanted && (strike === undefined || !wanted.has(strike.model))) continue
    try {
      unlinkSync(path)
    } catch {
      continue // another process re-read or removed it first; nothing left to do
    }
    if (strike === undefined) {
      cleared.push({ model: entry, reason: "unreadable cooldown file", strikes: 0, secondsLeft: 0 })
      continue
    }
    s.cooling.delete(strike.model)
    s.strikes.delete(strike.model)
    cleared.push({
      model: strike.model,
      reason: typeof strike.reason === "string" ? strike.reason : "unknown",
      strikes: typeof strike.strikes === "number" ? strike.strikes : 0,
      secondsLeft: typeof strike.until === "number" ? Math.max(0, Math.ceil((strike.until - now) / 1000)) : 0,
    })
  }
  return cleared
}

/** Mark a session as a pool health probe, so the hooks can tell it from real work. */
export const markProbe = (s: State, sessionID: string) => s.probes.add(sessionID)

export const unmarkProbe = (s: State, sessionID: string) => s.probes.delete(sessionID)

/** True for a session this process opened to probe a cooled model. */
export const isProbe = (s: State, sessionID: string) => s.probes.has(sessionID)

export function providerAvailable(s: State, provider: string): boolean {
  if (!s.connectedReady) return true
  if (!s.connected.has(provider)) return false
  return s.credentialed.has(provider) || s.configCreds.has(provider) || provider === "opencode"
}

export function providerReady(s: State, model: string) {
  return providerAvailable(s, providerOf(model))
}

export function refreshCatalog(s: State, serverUrl?: URL) {
  if (!serverUrl || Date.now() - s.catalogAt < CATALOG_TTL_MS) return
  s.catalogAt = Date.now()
  void (async () => {
    try {
      const response = await fetch(new URL("/api/model", serverUrl).toString())
      if (!response.ok) return
      const payload = (await response.json()) as { data?: { id: string; providerID: string; status?: string }[] }
      const catalog = new Map<string, string>()
      for (const m of payload.data ?? []) catalog.set(`${m.providerID}/${m.id}`, m.status ?? "unknown")
      if (catalog.size > 0) s.catalog = catalog
    } catch {
      // advisory only
    }
  })()
}

/**
 * Whether a model may be routed to right now.
 *
 * Deliberately FAIL-OPEN in two places, and both are load-bearing:
 *
 * 1. ABSENT IS NOT UNAVAILABLE. A model the catalog has never seen reads as
 *    available. This is the gap a dead gateway falls through: when OmniRoute is
 *    down `GET /models` fails, `omniroute/<id>` is absent from the catalog
 *    entirely, and an absent entry would otherwise look exactly like a healthy
 *    one that simply has not been probed. Only an explicitly bad status
 *    disqualifies a model.
 * 2. COOLING IS NOT ROUTABLE. A slot that is cooling (rate limit, quota,
 *    outage, missing model, auth failure), catalog-retired, or on a provider
 *    that is not configured is never handed a spawn. `pickSlot()` returns
 *    `undefined` when no slot is usable so the caller can fail the spawn with
 *    an explicit no-routable-slot message instead of routing into a model that
 *    will only cancel -- a false "routed" line is worse than an honest refusal.
 *
 * The remaining cost of point 1 is that an unprobed model can take a turn it
 * should not have. That trade is kept: absence from the catalog is not a
 * declaration of death.
 */
export function isAvailable(s: State, model: string, cooling: Map<string, Strike>) {
  if (!providerReady(s, model)) return false
  if (cooling.has(model)) return false
  // A quarantined model is out until the TTL expires, the 15m probe answers,
  // or the refresh clears the flag — even after its short cooldown expires.
  if (isQuarantined(s, model)) return false
  const status = s.catalog.get(model)
  return status === undefined || status === "active" || status === "unknown"
}

export function snapshot(s: State): Snapshot {
  pruneOwn(s)
  pruneSessions(s)
  const siblings = readSiblings(s)
  const cooling = readLimits(s)
  s.quarantine = readQuarantine(s)
  const counts = new Map<number, number>()
  const bump = (k: number) => counts.set(k, (counts.get(k) ?? 0) + 1)
  for (const claim of s.own.values()) bump(claim.k)
  for (const sibling of siblings) for (const claim of sibling.claims) bump(claim.k)
  return { counts, cooling, siblings, own: s.own, dirReady: s.dirReady }
}

const loadOf = (counts: ReadonlyMap<number, number>, slot: number) => counts.get(slot) ?? 0

// True while the slot still has room under its hard cap (slotCeiling), which is
// its weight when no explicit ceiling is configured. A cooling slot is never
// picked regardless of this.
export const underCeiling = (slot: Slot, counts: Map<number, number>) => loadOf(counts, slot.index) < slotCeiling(slot)

// Which pass fills this slot next. Pass 1 fills each slot to its weight, pass 2
// to 2x weight, and so on, stopping at the hard ceiling. A slot whose ceiling is
// its weight therefore never goes past pass 1.
const fillPassIndex = (slot: Slot, counts: Map<number, number>) =>
  Math.floor(loadOf(counts, slot.index) / Math.max(1, slot.weight))

// Pick within a candidate group by pass first, then by the caller's preference.
// The lowest pass index wins, so every slot is filled to its weight before any
// slot is taken past its weight; only slots still under their ceiling are open.
const pickByPass = (
  group: Slot[],
  counts: Map<number, number>,
  prefer?: (best: Slot, slot: Slot) => Slot,
): Slot | undefined => {
  const open = group.filter((slot) => underCeiling(slot, counts))
  if (open.length === 0) return undefined
  const lowest = Math.min(...open.map((slot) => fillPassIndex(slot, counts)))
  const atPass = open.filter((slot) => fillPassIndex(slot, counts) === lowest)
  return prefer ? atPass.reduce(prefer, atPass[0]) : atPass[0]
}

/**
 * The next slot the pool would hand a spawn, or `undefined` when none is
 * routable.
 *
 * Ordered fill in declaration order, repeated in passes. Pass 1 fills each usable
 * slot to its weight (its per-pass budget); when every usable slot has reached
 * its weight, the next pass fills them toward their ceiling (the hard
 * concurrency cap, i.e. max parallel sessions), and so on. A slot with no
 * explicit ceiling has ceiling === weight, so it stops after pass 1 exactly as
 * before and the pool's capacity is the sum of the weights.
 *
 * When every usable slot is at its ceiling, the overflow goes to the least-loaded
 * usable slot. Cooling, catalog-retired, and provider-unconfigured slots are
 * never in the usable set; when that set is empty this returns `undefined` and
 * the caller must fail the spawn with an explicit no-routable-slot message
 * rather than routing into a model that will only cancel.
 */
export type PoolPass = number | "overflow" | "none"

export type StandbyAdmissionInput = {
  /** All normal (non-lastResort) slots in declaration order. */
  normalSlots: readonly Slot[]
  /** Number of primary (non-standby) slots currently usable/routable. */
  usablePrimaryCount: number
  /** Standby slots currently usable/routable, in declaration order. */
  standbyUsable: readonly Slot[]
  /** Per-slot active claim counts (slot index -> count). */
  counts: ReadonlyMap<number, number>
  /** Cooling strikes by model; only `until` is consulted. */
  cooling: ReadonlyMap<string, Pick<Strike, "until">>
  /** Quarantined model names, or a predicate. Routing passes a predicate so stateful TTL pruning in `isQuarantined` is preserved. */
  quarantined: ReadonlySet<string> | ((model: string) => boolean)
  now?: number
}

const isQuarantinedModel = (quarantined: StandbyAdmissionInput["quarantined"], model: string) =>
  typeof quarantined === "function" ? quarantined(model) : quarantined.has(model)

/**
 * True when a primary slot consumes standby trigger budget: quarantined, at/over
 * its ceiling (unmet demand / overflow), or on a long cooldown (remaining >=
 * LONG_COOLDOWN_MS). Pure; no FS/module state.
 */
export function standbyTriggerBlocked(
  slot: Slot,
  counts: ReadonlyMap<number, number>,
  cooling: ReadonlyMap<string, Pick<Strike, "until">>,
  quarantined: ReadonlySet<string> | ((model: string) => boolean),
  now = Date.now(),
): boolean {
  if (isQuarantinedModel(quarantined, slot.model)) return true
  // An available primary that is already at its ceiling has unmet demand:
  // spare standby capacity is exactly what should absorb the overflow.
  if (loadOf(counts, slot.index) >= (slot.ceiling ?? slot.weight)) return true
  const strike = cooling.get(slot.model)
  return !!strike && strike.until - now >= LONG_COOLDOWN_MS
}

/**
 * Standby slots admitted by the trigger budget, in declaration order. This is
 * the single source of truth for standby arming/eligibility under the trigger
 * condition (used by `routingSlots` and read-only views).
 *
 * Budget rules (unchanged): when no primary is usable, all usable standbys are
 * admitted (collapse cover). Otherwise each trigger-blocked primary contributes
 * `ceiling ?? weight` budget, and usable standbys are admitted while budget > 0,
 * each consuming `ceiling ?? weight`.
 */
export function admittedStandbySlots(input: StandbyAdmissionInput): Slot[] {
  const now = input.now ?? Date.now()
  let standbyBudget =
    input.usablePrimaryCount === 0
      ? Number.POSITIVE_INFINITY
      : input.normalSlots
          .filter((slot) => !slot.standby)
          .filter((slot) => standbyTriggerBlocked(slot, input.counts, input.cooling, input.quarantined, now))
          .reduce((sum, slot) => sum + (slot.ceiling ?? slot.weight), 0)
  const allowedStandbys: Slot[] = []
  for (const slot of input.standbyUsable) {
    if (standbyBudget <= 0) break
    allowedStandbys.push(slot)
    standbyBudget -= slot.ceiling ?? slot.weight
  }
  return allowedStandbys
}

/**
 * The slots routing may use right now, in one ordered list, plus the paid
 * `lastResort` tier that is touched only when that list is empty.
 *
 * Standbys are not ordinary capacity. They are admitted only to cover primary
 * capacity removed by a long cooldown (trigger 1) or a quarantine (trigger 2).
 * Unit K: when NO primary is usable at all (for example every primary is on a
 * short cooldown), standbys are admitted regardless of the trigger budget, so a
 * short collapse does not idle them ahead of the paid tier. Capacity is measured
 * in `ceiling ?? weight`, matching the pool-wide concurrency contract.
 */
export function routingSlots(s: State, snap: Snapshot, now = Date.now()): { usable: Slot[]; fallback: Slot[] } {
  const slots = s.slots.length > 0 ? s.slots : FALLBACK_SLOTS
  const routable =
    s.routableSlotCount != null ? slots.filter((slot) => slot.index <= s.routableSlotCount!) : slots
  const normal = routable.filter((slot) => !slot.lastResort)
  const reserve = routable.filter((slot) => slot.lastResort)
  const available = normal.filter((slot) => isAvailable(s, slot.model, snap.cooling))
  const usablePrimaries = available.filter((slot) => !slot.standby)
  const standbyUsable = available.filter((slot) => slot.standby)
  const allowedStandbys = admittedStandbySlots({
    normalSlots: normal,
    usablePrimaryCount: usablePrimaries.length,
    standbyUsable,
    counts: snap.counts,
    cooling: snap.cooling,
    quarantined: (model) => isQuarantined(s, model, now),
    now,
  })
  const usable = [...usablePrimaries, ...allowedStandbys]
  const fallback = usable.length === 0 ? reserve.filter((slot) => isAvailable(s, slot.model, snap.cooling)) : []
  return { usable, fallback }
}

/**
 * Usable-vs-total free-slot ratio, used by the survival monitor and status
 * gauge. A zero-primary collapse counts admitted standbys as usable, and paid
 * reserve cover only when no free slot is usable.
 */
export function poolUsability(s: State, snap: Snapshot): { usable: number; total: number; ratio: number } {
  const slots = s.slots.length > 0 ? s.slots : FALLBACK_SLOTS
  const free = slots.filter((slot) => !slot.lastResort)
  const { usable, fallback } = routingSlots(s, snap)
  const usableCount = usable.length > 0 ? usable.length : fallback.length
  return {
    usable: usableCount,
    total: free.length,
    ratio: free.length > 0 ? usableCount / free.length : 0,
  }
}

export function pickSlot(
  s: State,
  snap: Snapshot,
  neededContext?: number,
  exclude?: ReadonlySet<string>,
  accept?: (slot: Slot) => boolean,
): Slot | undefined {
  const { usable, fallback } = routingSlots(s, snap)
  const base = usable.length > 0 ? usable : fallback
  if (base.length === 0) return undefined
  const allowed = accept ? base.filter(accept) : base
  if (allowed.length === 0) return undefined
  // A parent that already failed against a slot model must not be routed to it
  // again. If every candidate is excluded, fall back to the full set: a bad pair
  // is better than refusing a spawn outright.
  const filtered = exclude && exclude.size > 0 ? allowed.filter((slot) => !exclude.has(slot.model)) : allowed
  const pool = filtered.length > 0 ? filtered : allowed
  const effective = (slot: Slot) => Math.min(slot.context ?? Number.POSITIVE_INFINITY, slot.tpm ?? Number.POSITIVE_INFINITY)
  const allSlots = s.slots.length > 0 ? s.slots : FALLBACK_SLOTS
  const providerLoad = (provider: string) =>
    allSlots
      .filter((slot) => providerOf(slot.model) === provider)
      .reduce((sum, slot) => sum + loadOf(snap.counts, slot.index), 0)
  // Overflow prefers provider diversity: spread load across providers before
  // piling more concurrent sessions onto the same provider account.
  const leastLoaded = (best: Slot, slot: Slot) => {
    const slotLoad = loadOf(snap.counts, slot.index)
    const bestLoad = loadOf(snap.counts, best.index)
    if (slotLoad !== bestLoad) return slotLoad < bestLoad ? slot : best
    const slotProviderLoad = providerLoad(providerOf(slot.model))
    const bestProviderLoad = providerLoad(providerOf(best.model))
    if (slotProviderLoad !== bestProviderLoad) return slotProviderLoad < bestProviderLoad ? slot : best
    return best
  }
  const choose = (pickFrom: Slot[]): Slot | undefined => {
    if (pickFrom.length === 0) return undefined
    if (neededContext === undefined) {
      // Every usable slot is at its ceiling: spread the burst over the least-loaded
      // usable slot rather than refusing the work. The condition is not "every slot
      // is full" -- a cooling slot frees the others.
      return pickByPass(pickFrom, snap.counts) ?? pickFrom.reduce(leastLoaded, pickFrom[0])
    }
    const adequateKnown = pickFrom.filter(
      (slot) => Number.isFinite(effective(slot)) && effective(slot) >= neededContext,
    )
    if (adequateKnown.length > 0) {
      // Context only filters out slots too small for the prompt. Among known slots
      // that fit, declaration order wins — do not reorder toward a smaller context.
      return pickByPass(adequateKnown, snap.counts) ?? adequateKnown.reduce(leastLoaded, adequateKnown[0])
    }
    // No known slot is large enough: prefer the largest known effective capacity
    // (best chance of fitting), then normal pass/load rules. Unknown-context slots
    // are not preferred over known ones (fail-open only when nothing is known).
    const known = pickFrom.filter((slot) => Number.isFinite(effective(slot)))
    if (known.length > 0) {
      const largest = Math.max(...known.map((slot) => effective(slot)))
      const largestSlots = known.filter((slot) => effective(slot) === largest)
      return pickByPass(largestSlots, snap.counts) ?? largestSlots.reduce(leastLoaded, largestSlots[0])
    }
    const adequateUnknown = pickFrom.filter((slot) => effective(slot) >= neededContext)
    const candidates = adequateUnknown.length > 0 ? adequateUnknown : pickFrom
    return pickByPass(candidates, snap.counts) ?? candidates.reduce(leastLoaded, candidates[0])
  }
  // Strict declaration-order priority: the earliest available slot under its
  // ceiling (and context-adequate when one is needed) always wins. A later slot
  // is considered only when earlier slots are cooling/quarantined, full, or too
  // small for the prompt. Provider choice is a pool-builder concern, not routing.
  return choose(pool)
}

/**
 * Every usable slot in the order the router would try them, with `pickSlot`'s
 * choice first.
 *
 * `pickSlot` answers "which slot should this spawn use"; route preflight needs
 * the next question, "and if that one refuses the request, what next?". The
 * first entry is exactly `pickSlot`'s answer, so a caller that does not probe
 * (or whose probe is skipped) keeps byte-identical routing. The rest are ordered
 * by the same rules the pick uses: context-adequate first, then least-loaded,
 * then declaration order. Cooling, catalog-retired and provider-unconfigured
 * slots are absent because `pickSlot` would never choose them.
 */
export function pickSlots(s: State, snap: Snapshot, neededContext?: number): Slot[] {
  const first = pickSlot(s, snap, neededContext)
  if (!first) return []
  const { usable, fallback } = routingSlots(s, snap)
  const pool = usable.length > 0 ? usable : fallback
  const effective = (slot: Slot) => Math.min(slot.context ?? Number.POSITIVE_INFINITY, slot.tpm ?? Number.POSITIVE_INFINITY)
  const fits = (slot: Slot) =>
    neededContext === undefined || !Number.isFinite(effective(slot)) || effective(slot) >= neededContext
  const rest = pool.filter((slot) => slot.index !== first.index)
  rest.sort((a, b) => {
    const fit = Number(!fits(a)) - Number(!fits(b))
    if (fit !== 0) return fit
    return loadOf(snap.counts, a.index) - loadOf(snap.counts, b.index) || a.index - b.index
  })
  return [first, ...rest]
}

/** Which fill pass routing is in: the next pass number while any usable slot is
 * below its ceiling, otherwise overflow (the pool is at its summed capacity). */
export function poolPass(s: State, snap: Snapshot, neededContext?: number): PoolPass {
  const { usable, fallback } = routingSlots(s, snap)
  const resolved = usable.length > 0 ? usable : fallback
  if (resolved.length === 0) return "none"
  const effective = (slot: Slot) => Math.min(slot.context ?? Number.POSITIVE_INFINITY, slot.tpm ?? Number.POSITIVE_INFINITY)
  const candidates = neededContext === undefined ? resolved : resolved.filter((slot) => effective(slot) >= neededContext)
  const pool = candidates.length > 0 ? candidates : resolved
  const open = pool.filter((slot) => underCeiling(slot, snap.counts))
  if (open.length === 0) return "overflow"
  return Math.min(...open.map((slot) => fillPassIndex(slot, snap.counts))) + 1
}

export function agentFor(base: string, slot: number) {
  return `${base}-${slot}`
}

// The base name if `name` is a hand-named pool slot variant -- `explore-2`,
// `implement-4`, and so on -- otherwise undefined.
//
// A variant is only ever the OUTPUT of routing: a caller spawns the bare base and
// the pool picks the slot. Task spawns reject hand-named variants; this helper
// remains for identifying pooled child sessions created by an older build.
// Legacy session identity only (older builds could create children under a hand-named
// variant). Task-spawn enforcement/rejection is handled separately via pooledVariantBase().
export function legacySessionVariantBase(name: string): string | undefined {
  const direct = /^(.*)-([1-9][0-9]*)$/.exec(name)
  if (!direct) return undefined
  return BASES.includes(direct[1]) ? direct[1] : undefined
}

// Back-compat alias; prefer legacySessionVariantBase() for session identity.
export const manualVariant = legacySessionVariantBase

// Return the base of a real pool variant name (`explore-3`, `implement-paid2`,
// `context-1`), or undefined for bare bases and lookalikes such as
// `explorex`, `explore-0`, `task-3` or `context-manager`.
export function pooledVariantBase(name: string): string | undefined {
  const m = /^(explore|implement|context)-(?:[1-9][0-9]*(?:-[1-9][0-9]*)*|paid[0-9]*)$/.exec(name)
  return m ? m[1] : undefined
}

// Records an in-flight claim. `target` is the session that actually runs the
// work: for a task spawn it is the child session (bound later), for a
// plugin-spawned session it is the session itself.
export function acquire(s: State, base: string, slot: Slot, ownerSession: string, key: string, target?: string) {
  const now = Date.now()
  s.own.set(key, { v: base, k: slot.index, m: slot.model, t: now, hb: now, s: ownerSession, g: target })
  if (target) s.activity.set(target, now)
  publish(s)
}

export function release(s: State, key: string) {
  const claim = s.own.get(key)
  if (s.own.delete(key)) {
    if (claim?.g) s.progress.delete(claim.g)
    publish(s)
  }
}

// How many recent children to remember per parent, and for how long.
const CHILD_RING = 8
const CHILD_MEMORY_MS = 30 * 60_000
// Tolerate a little clock skew when deciding whether a child predates its claim.
const CHILD_SLACK_MS = 1_000

// Every child we are told about is remembered, so a claim that missed its own
// session.created can still be bound later by backfillChild(). Bound to a ring so
// a long-lived parent cannot grow this without limit.
function noteChild(s: State, parentID: string, childID: string) {
  const ring = s.children.get(parentID) ?? []
  ring.push({ id: childID, t: Date.now() })
  while (ring.length > CHILD_RING) ring.shift()
  s.children.set(parentID, ring)
}

export function bindChild(s: State, parentID: string, childID: string) {
  noteChild(s, parentID, childID)
  const candidates = [...s.own.entries()]
    .filter(([, c]) => c.s === parentID && !c.g)
    .sort((a, b) => a[1].t - b[1].t)
  if (candidates.length === 0) return false
  candidates[0][1].g = childID
  s.activity.set(childID, Date.now())
  publish(s)
  return true
}

export function claimForChildSession(s: State, sessionID: string): Claim | undefined {
  for (const claim of s.own.values()) {
    if (claim.g === sessionID) return claim
  }
  return undefined
}

// Late recovery for a claim whose session.created arrived before the claim was
// taken, which bindChild cannot match because it only looks at claims that
// already exist. Deliberately conservative -- same parent, created at or after
// the claim, not already owned by another claim -- because the cost of a wrong
// guess is aborting a healthy session, while leaving a claim unbound only costs
// one reap cycle.
export function backfillChild(s: State, claim: Claim) {
  if (claim.g || !claim.s) return false
  const now = Date.now()
  const taken = new Set([...s.own.values()].map((c) => c.g).filter((g): g is string => typeof g === "string"))
  const ring = s.children.get(claim.s) ?? []
  for (let i = ring.length - 1; i >= 0; i--) {
    const child = ring[i]
    if (now - child.t > CHILD_MEMORY_MS) break
    if (child.t < claim.t - CHILD_SLACK_MS) continue
    if (taken.has(child.id)) continue
    claim.g = child.id
    s.activity.set(child.id, now)
    publish(s)
    return true
  }
  return false
}

export function noteActivity(s: State, sessionID: string) {
  const now = Date.now()
  s.activity.set(sessionID, now)
  // The message is proof the task is alive, so the claim that owns it must not be
  // aged out from under it. Without this a task that runs past the TTL stops being
  // counted while it keeps burning the provider, and the slot is handed out again.
  let touched = false
  for (const claim of s.own.values()) if (claim.g === sessionID) (claim.hb = now), (touched = true)
  if (touched && now - s.lastHeartbeatPublish >= HEARTBEAT_PUBLISH_MS) {
    s.lastHeartbeatPublish = now
    publish(s)
  }
}

export function idleFor(s: State, claim: Claim, now: number) {
  const target = claim.g
  if (!target) return Infinity
  const seen = s.activity.get(target)
  return seen ? now - seen : Infinity
}

/** Mark that the claim bound to `sessionID` has a tool call in flight. */
export function noteToolRun(s: State, sessionID: string | undefined) {
  if (!sessionID) return
  for (const claim of s.own.values()) {
    if (claim.g !== sessionID) continue
    if (claim.tr === undefined) {
      claim.tr = Date.now()
      publish(s)
    }
    return
  }
}

/** The bound claim's tool call finished (or errored): resume hung/stalled judgment. */
export function noteToolDone(s: State, sessionID: string | undefined) {
  if (!sessionID) return
  for (const claim of s.own.values()) {
    if (claim.g !== sessionID) continue
    if (claim.tr !== undefined) {
      delete claim.tr
      publish(s)
    }
    return
  }
}

/** Record meaningful progress for a session (not mere keepalive traffic). */
export function noteProgress(s: State, sessionID: string | undefined) {
  if (!sessionID) return
  s.progress.set(sessionID, Date.now())
}

/** Time since the claim's session last made meaningful progress (falls back to spawn). */
export function progressFor(s: State, claim: Claim, now = Date.now()) {
  const target = claim.g
  if (!target) return now - claim.t
  return now - (s.progress.get(target) ?? claim.t)
}

/** Newest activity from a session that is not a probe. */
export function lastUserActivity(activity: Map<string, number>, isProbe: (sessionID: string) => boolean): number {
  let latest = 0
  for (const [sessionID, seen] of activity) {
    if (isProbe(sessionID)) continue
    if (seen > latest) latest = seen
  }
  return latest
}

/** The periodic probe runs only while a session was active within the gate; 0 disables the gate. */
export function probeGateAllows(idleGateMs: number, lastActivity: number, now = Date.now()): boolean {
  if (idleGateMs <= 0) return true
  return now - lastActivity <= idleGateMs
}

/** The first activity after the gate ran out earns exactly one probe on return. */
export function shouldWakeProbe(idleGateMs: number, previousActivity: number, now = Date.now(), probeMs = 1): boolean {
  if (probeMs <= 0) return false
  if (idleGateMs <= 0) return false
  return previousActivity === 0 || now - previousActivity > idleGateMs
}

// The condemn rule, in exactly ONE place. The reaper (findStuck) and the status
// view (pool_status) both judge a claim with this, so a claim the status reports
// as healthy cannot be one the reaper is about to kill: two sources of truth for
// the same rule is the bug this function exists to prevent.
//
// A usage limit hangs instead of failing, so nothing releases the claim and the
// caller never regains control. An aged claim whose target has gone silent is
// presumed wedged -- but silence is only evidence when it PERSISTS, and any
// message event resets the clock, so a task that hangs while still trickling
// output would reset it forever. The stall rule closes that gap by counting only
// meaningful progress; MAX_CLAIM_AGE_MS remains the unconditional bound, checked
// FIRST so a claim past both is reported for what actually stopped it.
//
// Four tiers, in order:
//   1. overran  -- absolute ceiling, whatever the claim was doing.
//   2. suspended -- a tool is in flight (`claim.tr`); a long tool call or a
//      grandchild task is work, not a hang. Still bounded by the ceiling above.
//   3. hung     -- aged AND silent (no traffic at all).
//   4. stalled  -- aged and no MEANINGFUL progress, even if keepalive pings and
//      deltas-free churn keep the silence clock alive.
export function condemnReason(s: State, claim: Claim, now = Date.now()): "hung" | "overran" | "stalled" | undefined {
  const age = now - claim.t
  if (age > MAX_CLAIM_AGE_MS) return "overran"
  if (claim.tr) return undefined
  if (age > STUCK_MIN_AGE_MS && idleFor(s, claim, now) >= STUCK_IDLE_MS) return "hung"
  if (age > STALL_MIN_AGE_MS && progressFor(s, claim, now) >= STALL_PROGRESS_MS) return "stalled"
  return undefined
}

export function findStuck(s: State, now = Date.now()) {
  const stuck: { key: string; claim: Claim; reason: "hung" | "overran" | "stalled" }[] = []
  for (const [key, claim] of s.own) {
    const reason = condemnReason(s, claim, now)
    if (reason) stuck.push({ key, claim, reason })
  }
  return stuck
}

export function releaseStuck(s: State, keys: string[]) {
  for (const key of keys) {
    const claim = s.own.get(key)
    s.own.delete(key)
    if (claim?.g) s.progress.delete(claim.g)
  }
  if (keys.length > 0) publish(s)
}

export function slotFor(s: State, model: string) {
  return s.slots.find((slot) => slot.model === model)
}

export function isPooledSlotModel(s: State, providerID: string, modelID: string): boolean {
  if (!Array.isArray(s?.slots)) return false
  return s.slots.some((slot) => {
    const parts = splitModel(slot.model)
    return parts.provider === providerID && parts.id === modelID
  })
}

// Split on the first slash only: some providers (openrouter) put a vendor
// segment in the model id itself, so a plain split("/") loses the id's tail.
export function splitModel(model: string): { provider: string; id: string } {
  const slash = model.indexOf("/")
  if (slash < 0) return { provider: model, id: "" }
  return { provider: model.slice(0, slash), id: model.slice(slash + 1) }
}

export const providerOf = (model: string) => splitModel(model).provider

// opencode itself reports free-tier exhaustion per session as
// status.type "retry" with action.reason "free_tier_limit", the provider, and
// a `next` timestamp. That is a provider-wide signal, so every slot on that
// provider is cooled until the stated reset rather than one model at a time.
export function coolProvider(s: State, provider: string, until: number, reason: string, skip?: ReadonlySet<string>) {
  const affected: Strike[] = []
  for (const slot of s.slots.length > 0 ? s.slots : FALLBACK_SLOTS) {
    if (providerOf(slot.model) !== provider) continue
    // The caller may have already recorded the model that produced the error; do
    // not strike it a second time just because the rest of the provider is cooled.
    if (skip?.has(slot.model)) continue
    const existing = s.cooling.get(slot.model)
    const untilMs = Math.max(until, existing?.until ?? 0)
    const strike = recordStrike(s, slot.model, reason, untilMs - Date.now(), undefined, untilMs)
    if (strike) affected.push(strike)
  }
  return affected
}

/**
 * Turn repeated transient model failures on one provider into a provider-wide
 * bench. A single timeout is evidence about one model; two distinct models on
 * the same provider failing inside {@link PROVIDER_DEGRADED_WINDOW_MS} is
 * evidence about the provider -- the exact shape of a status-site degradation.
 *
 * The window is FLAT (no strikes): the model did not misbehave, the provider did.
 * A provider with only one slot keeps the ordinary per-model outage window;
 * there is no second model to corroborate a provider-wide fault.
 */
export function noteProviderDegradation(s: State, model: string, reason: string): Strike[] {
  if (!s.dirReady) return []
  if (!TRANSIENT_DEGRADATION_REASONS.test(String(reason))) return []
  const provider = providerOf(model)
  const slots = (s.slots.length > 0 ? s.slots : FALLBACK_SLOTS).filter((slot) => providerOf(slot.model) === provider)
  if (slots.length < PROVIDER_DEGRADED_MIN_MODELS) return []
  const now = Date.now()
  const failing = new Set<string>()
  for (const slot of slots) {
    const record = s.cooling.get(slot.model)
    if (!record || record.until <= now) continue
    if (now - record.last > PROVIDER_DEGRADED_WINDOW_MS) continue
    if (!TRANSIENT_DEGRADATION_REASONS.test(String(record.reason))) continue
    failing.add(slot.model)
  }
  if (failing.size < PROVIDER_DEGRADED_MIN_MODELS) return []
  return coolProvider(s, provider, now + PROVIDER_DEGRADED_COOLDOWN_MS, PROVIDER_DEGRADED_REASON)
}

export type FailureRecord = {
  ts: number
  source: "pool" | "observed"
  base?: string
  slot?: number
  model: string
  session?: string
  reason: string
  elapsedMs?: number
  released?: boolean
  detail?: string
}

export function recordFailure(s: State, f: FailureRecord): void {
  try {
    const path = join(s.dir, "failures.jsonl")
    const trimSize = 64 * 1024
    const keepLines = 200
    if (existsSync(path)) {
      const st = statSync(path)
      if (typeof st.size === "number" && st.size > trimSize) {
        try {
          const content = readFileSync(path, "utf8")
          const parts = content.split("\n")
          const lines = parts.filter((line) => line.length > 0)
          if (lines.length > keepLines) {
            const kept = lines.slice(lines.length - keepLines)
            writeFileSync(`${path}.tmp`, kept.join("\n") + "\n")
            renameSync(`${path}.tmp`, path)
          } else if (lines.length === 0 && parts.length >= 1) {
            // if file only had newlines, try to trim
          }
        } catch {
          // if trim fails, continue to append as best effort
        }
      }
    }
    appendFileSync(path, JSON.stringify(f) + "\n")
  } catch (error) {
    console.error("[agent-pool] failed to record failure:", String(error))
  }
}

export function readFailures(s: State, limit: number): FailureRecord[] {
  const path = join(s.dir, "failures.jsonl")
  try {
    if (!existsSync(path)) return []
    const content = readFileSync(path, "utf8")
    const parts = content.split("\n")
    const records: FailureRecord[] = []
    for (let i = 0; i < parts.length; i++) {
      const line = parts[i]
      if (line.length === 0) continue
      try {
        const parsed = JSON.parse(line) as FailureRecord
        records.push(parsed)
      } catch {
        // skip unparseable lines
      }
    }
    if (limit <= 0) return []
    if (records.length <= limit) return records
    return records.slice(records.length - limit)
  } catch {
    return []
  }
}