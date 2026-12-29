// Pure pool selection: which scored models become slots, and when a limited
// model is worth retrying. Imported by scripts/score-models.mjs; refresh-pool
// consumes the resulting `selection` and does not repeat this policy.

export const MIN_CONTEXT = 100_000
export const SMALL_CONTEXT_MAX = 200_000
export const MIN_SCORE = 60
// The pool is ONE ordered list. There is no secondary/fallback tier: a later
// slot is the implicit fallback for the ones before it, so the selector just
// ranks the best slots and lets declaration order decide who gets used first.
// Primary composition is go head + provider-diverse middle + opencode tail.
// Only opencode-go/opencode may carry w3/w4/multiple high-weight slots; every
// other provider is capped at w2, with shared-account providers capped at one
// slot and per-model providers at two.
export const POOL_SIZE = 10
// When rankable providers are scarce, admit the next-best models slightly below
// the normal score floor instead of leaving the pool half empty.
export const SCARCITY_PROVIDER_MIN = 4
export const SCARCITY_SCORE_RELAXATION = 15
// A model the runtime has measured below this tokens/minute is dropped from the
// slot table by `applyLearnedTpm` (src/lib/pool.ts MIN_SLOT_TPM). Selecting it
// would only make the file promise a slot that disappears at load, so the
// selector skips it up front and fills the room with the next candidate.
export const MIN_LEARNED_TPM = 20_000
// Primary composition (decided): go head + T2 middle + opencode tail.
export const GO_MAX_SLOTS = 3
export const GO_SLOT_WEIGHTS = [4, 3, 3]
export const ZEN_MAX_SLOTS = 2
export const ZEN_SLOT_WEIGHT = 3
export const ZEN_BUCKET = "opencode"
export const T2_WEIGHT_SHARE_CAP = 0.3
export const DEFAULT_QUOTA_RETRY_MS = 15 * 60 * 1000
export const CREDIT_RETRY_MS = 6 * 60 * 60 * 1000
export const MAX_RETRY_DELAY_MS = 24 * 60 * 60 * 1000
export const STATED_COOLDOWN_MAX_MS = 6 * 60 * 60 * 1000
export const MAX_LIMIT_COOLDOWN_MS = 24 * 60 * 60 * 1000
// A transient failure with no stated reset gets a bounded retry instead of
// vanishing from the pool until the next full scan. 45 minutes is long enough
// for a gateway hiccup or a short provider outage to clear, short enough that a
// recovered model is back well before the 12-hour timer. The refresh scheduler
// caps the actual recheck at its degraded cadence (15 minutes).
export const SYNTHETIC_RETRY_MS = 45 * 60 * 1000
// A model that fails transiently scan after scan is not having a bad moment; it
// is a bad slot. Keep it (benched in place) for this many consecutive scans, then
// let it vacate the pool. A successful scan resets the streak, so a model that
// genuinely recovers returns on the next run. This is what stops a model that
// times out on every single request from being retained forever because the
// failure kind is nominally "transient".
export const MAX_TRANSIENT_STREAK = 3

// Hard failures observed in real agent traffic that a plain completion scan
// cannot see: a model that answers a text prompt but rejects the agent's
// assistant/tool turn, a withdrawn id, or a deprecated alias. These must not be
// re-selected just because the scorer's simple probe passes.
export const OBSERVED_HARD_FAILURE_PATTERN =
  /ending\s+with\s+a\s+model\s+turn\s+are\s+not\s+supported|model\s+turn[^\n]{0,80}not\s+supported|does\s+not\s+support\s+(?:assistant|model)\s+(?:prefill|turn)|has\s+been\s+deprecated|no\s+longer\s+available|no\s+longer\s+supported|model\s+not\s+found|does\s+not\s+exist|unknown\s+model/i

/**
 * Models with a recent observed hard failure in `failures.jsonl`.
 *
 * `lines` are the raw JSONL lines; a malformed line is ignored. The age bound keeps
 * a retired alias or a one-off protocol mismatch from excluding a model forever.
 */
export function observedHardFailureModels(lines, now = Date.now(), maxAgeMs = 7 * 24 * 60 * 60 * 1000) {
  const out = new Set()
  for (const line of Array.isArray(lines) ? lines : []) {
    if (!line) continue
    let row
    try {
      row = JSON.parse(line)
    } catch {
      continue
    }
    const model = String(row?.model ?? "")
    if (!model.includes("/")) continue
    const at = Number(row?.ts)
    if (Number.isFinite(at) && now - at > maxAgeMs) continue
    const text = `${row?.reason ?? ""} ${row?.detail ?? ""}`
    if (OBSERVED_HARD_FAILURE_PATTERN.test(text)) out.add(model)
  }
  return out
}

// Scan order, not selection order: the pool's core providers are probed first so
// a wall-clock budget can never starve them behind a slow paid catalogue. This is
// ordering only -- never an exclusion.
export const providerRank = (provider) => {
  const name = String(provider ?? "")
  if (name === "opencode-go" || name === "opencode") return 0
  if (name === "console-openrouter" || name === "openrouter") return 2
  return 1
}

// One classifier, shared by the scorer (live probe outcome) and the selector
// (persisted row). The reason text is the fallback for rows written before the
// classifier existed or by a provider that gives only prose.
const FAILURE_KINDS = [
  ["agreement", /model\s+agreement|terms\s+of\s+(?:service|use)|\btos\b/i],
  ["credit", /out\s+of\s+credits|insufficient\s+credits|credit\s+balance|requires\s+more\s+credits|payment\s+required|billing|purchase|budget\s+exhausted|api\s+budget|quota\s+exhausted|\b402\b/i],
  ["rate-limited", /rate[\s_-]?limit|usage\s+limit|too\s+many\s+requests|overloaded|limits?[\s_-]?(?:reached|exceeded)|free[-\s]?tier|freelimiterror|quota|\b429\b/i],
  ["credential", /\b401\b|unauthori[sz]ed|not\s+authori[sz]ed|invalid[\s_-]+(?:api[\s_-]?(?:key|token)|token|credential|bearer)|api[\s_-]?key\s+(?:is\s+)?(?:invalid|missing|expired|not\s+valid)|authentication\s+(?:failed|error|required)|incorrect[\s_-]?api[\s_-]?key/i],
  ["not-served", /\b404\b|no\s+such\s+model|model\s+not\s+found|does\s+not\s+exist|is\s+not\s+available|not\s+served|not\s+found/i],
  ["timeout", /timeout|timed\s+out|ETIMEDOUT|no\s+answer|no\s+response/i],
  ["network", /ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|fetch\s+failed|socket\s+hang\s+up|unreachable/i],
  ["server", /\b5\d\d\b|internal\s+server|bad\s+gateway|service\s+unavailable|gateway\s+timeout/i],
]

// An empty balance is not a bad moment: the provider has said it will not serve
// this account until someone tops it up (or the reset date arrives). Retaining
// the slot only benches a seat forever, so credit exhaustion vacates it like a
// missing model. A later scan that answers re-admits it automatically. Rate
// limits and outages are the kinds that stay retained.
const TRANSIENT_KINDS = new Set(["rate-limited", "timeout", "network", "server"])

/**
 * Failure kinds that vacate a pool slot for good: the model is gone, the
 * credential is wrong, the terms are unsigned, or the balance is empty. Every
 * other failure mode keeps the slot — benched, not deleted.
 */
export const HARD_DEAD_KINDS = new Set(["not-served", "credential", "agreement", "credit"])

export const isTransientKind = (kind) => TRANSIENT_KINDS.has(String(kind ?? "").toLowerCase())

export function classifyFailure({ status, reason, kind } = {}) {
  if (kind) return String(kind).toLowerCase()
  const text = String(reason ?? "")
  const code = Number(status)
  if (code === 402) return "credit"
  if (code === 429) return "rate-limited"
  if (code === 401) return "credential"
  if (code === 403) {
    const named = FAILURE_KINDS.find(([, re]) => re.test(text))?.[0]
    return named === "agreement" || named === "credit" ? named : "credential"
  }
  if (code === 404) return "not-served"
  if (code >= 500 && code <= 599) return "server"
  for (const [name, re] of FAILURE_KINDS) if (re.test(text)) return name
  return "unknown"
}

export const isTransientFailure = (row) => {
  if (row?.ok !== false) return false
  if (row.kind) return isTransientKind(row.kind)
  return isTransientKind(classifyFailure({ status: row.status, reason: row.reason }))
}

const isLimitText = (text) =>
  /rate[\s_-]?limit|usage limit|too many requests|quota|freelimiterror|free[-\s]?tier|overloaded|limits?[\s_-]?(?:reached|exceeded)|\b429\b/i.test(
    String(text ?? ""),
  )

const isDailyLimit = (text) => /per[\s-]?day|daily|free-models-per-day|requests?\s+per\s+day/i.test(String(text ?? ""))

const isCreditText = /out of credits|insufficient credits|credit balance|requires more credits|payment required|billing|purchase|\b402\b/i

const limitCap = (text) => (isLimitText(text) ? MAX_LIMIT_COOLDOWN_MS : STATED_COOLDOWN_MAX_MS)
const bounded = (ms, cap = STATED_COOLDOWN_MAX_MS) =>
  Number.isFinite(ms) && ms > 0 && ms <= cap ? ms : undefined

export const statedCooldownMs = (text) => {
  const value = String(text ?? "")
  const cap = limitCap(value)
  const lead = /(?:resets?|retry(?:\s+again)?)\s+in\s+([\s\S]{0,80})/i.exec(value)
  if (!lead) return undefined
  const tail = lead[1]
  const unitRe = /(\d+(?:\.\d+)?)\s*(hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)/gi
  let total = 0
  let matched = 0
  let cursor = 0
  let lastRank = Infinity
  for (const part of tail.matchAll(unitRe)) {
    const amount = Number(part[1])
    if (!Number.isFinite(amount)) break
    const unit = part[2].toLowerCase()
    const rank = unit.startsWith("h") ? 3 : unit.startsWith("m") ? 2 : 1
    // Only the first contiguous, strictly descending h -> m -> s run describes the
    // window; later numbers belong to unrelated text (ids, counts, other clauses).
    if (matched > 0) {
      const gap = tail.slice(cursor, part.index)
      if (gap.trim() !== "" || rank >= lastRank) break
    }
    total += amount * (rank === 3 ? 60 * 60 * 1000 : rank === 2 ? 60 * 1000 : 1000)
    matched++
    cursor = part.index + part[0].length
    lastRank = rank
    if (matched >= 3) break
  }
  if (matched === 0) return undefined
  return bounded(Math.round(total), cap)
}

const retryAfterHeaderMs = (value, cap = STATED_COOLDOWN_MAX_MS) => {
  if (!value) return undefined
  const text = String(value).trim()
  if (/^\d+$/.test(text)) return bounded(Number(text) * 1000, cap)
  const at = Date.parse(text)
  return Number.isFinite(at) ? bounded(at - Date.now(), cap) : undefined
}

export function retryAfterMs(text, header, now = Date.now()) {
  const cap = limitCap(text)
  const headerMs = retryAfterHeaderMs(header, cap)
  if (headerMs) return now + headerMs
  const stated = statedCooldownMs(text)
  if (stated) return now + stated
  const normalized = String(text ?? "")
  if (isDailyLimit(text)) {
    const d = new Date(now)
    const next = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1, 0, 0, 0, 0)
    return next > now ? next : now + MAX_RETRY_DELAY_MS
  }
  if (isCreditText.test(normalized)) return now + CREDIT_RETRY_MS
  if (isLimitText(text)) return now + DEFAULT_QUOTA_RETRY_MS
  return undefined
}

const rowsOf = (providers) =>
  Array.isArray(providers)
    ? providers.flatMap((entry) => (Array.isArray(entry?.rows) ? entry.rows : []))
    : []

export const providerOf = (model) => String(model ?? "").split("/")[0]

/**
 * Standby candidates: scored, non-primary models used only to replace primary
 * capacity a trigger took offline. Caps are separate from the primary selection
 * (up to `perProviderCap` per non-zen provider, `zenCap` opencode models) so a
 * provider already holding two primaries can still donate standbys. Weight 1,
 * no ceilings, ordered by score.
 */
export function selectStandbys(
  scores,
  {
    exclude = new Set(),
    excludeProviders = new Set(),
    perProviderCap = 2,
    zenCap = 1,
    limit = 20,
    minScore = MIN_SCORE,
    minContext = MIN_CONTEXT,
  } = {},
) {
  const rows = []
  const failedThisScan = new Set()
  for (const provider of Array.isArray(scores?.providers) ? scores.providers : []) {
    for (const row of Array.isArray(provider?.rows) ? provider.rows : []) {
      if (row && row.ok === false && typeof row.model === "string") failedThisScan.add(row.model)
    }
  }
  for (const provider of Array.isArray(scores?.providers) ? scores.providers : []) {
    for (const row of Array.isArray(provider?.rows) ? provider.rows : []) {
      if (!row || row.ok !== true || typeof row.model !== "string" || !row.model.includes("/")) continue
      // A stale success carried beside a current failure is not a healthy
      // standby. A standalone single-scan streak is tolerated: one transient
      // scan hiccup should not remove a backup slot before it is ever needed.
      if (failedThisScan.has(row.model)) continue
      if (Number(row.failStreak ?? 0) > 1) continue
      const score = Number(row.score)
      if (!Number.isFinite(score) || score < minScore) continue
      const context = Number(row.context ?? 0)
      if (context < minContext) continue
      if (exclude.has(row.model)) continue
      if (excludeProviders.has(providerOf(row.model))) continue
      rows.push({ model: row.model, score, context: row.context ?? null })
    }
  }
  // Prefer one standby from every provider before giving any provider a second
  // one. This keeps the backup tier provider-diverse instead of stacking the
  // best-scoring account while other providers sit unused.
  const groups = new Map()
  for (const row of rows) {
    const provider = providerOf(row.model)
    const list = groups.get(provider) ?? []
    list.push(row)
    groups.set(provider, list)
  }
  const ordered = [...groups.entries()]
    .map(([provider, items]) => {
      const sorted = [...items].sort((a, b) => b.score - a.score || a.model.localeCompare(b.model))
      return { provider, rows: sorted, best: Number(sorted[0]?.score) || 0 }
    })
    .sort((a, b) => b.best - a.best || a.provider.localeCompare(b.provider))
  const out = []
  const maxCap = Math.max(perProviderCap, zenCap)
  for (let round = 0; round < maxCap && out.length < limit; round++) {
    for (const group of ordered) {
      if (out.length >= limit) break
      const cap = group.provider === "opencode" ? zenCap : perProviderCap
      if (round >= cap) continue
      const row = group.rows[round]
      if (!row) continue
      out.push({ model: row.model, weight: 1, context: row.context })
    }
  }
  return out
}

import { MEMBER_ONLY_ALIAS_PROVIDERS, PER_MODEL_PROVIDERS, SHARED_PROVIDER_BUCKETS, quotaClassFor } from "./provider-manifest.mjs"

// Which providers spend ONE shared quota window across their free models.
// `opencode` (Zen) is the known case: every free model draws from the same free
// bucket, which is why the primary selector tags it `b:opencode`. `opencode-go`
// publishes a per-model window. `openrouter` is shared: every `:free` model
// draws on the same account-wide free request window, and observed consecutive
// openrouter slots were rate-limited in ~1s after one sibling hit the limit.
// For any other provider the scorer cannot claim two models are independent, so
// it treats the provider as one shared window (the safe direction).
export { MEMBER_ONLY_ALIAS_PROVIDERS, SHARED_PROVIDER_BUCKETS, PER_MODEL_PROVIDERS }

export function isPerModelProvider(provider) {
  return PER_MODEL_PROVIDERS.has(String(provider ?? ""))
}

export function maxSlotsForProvider(provider) {
  return isPerModelProvider(provider) ? 2 : 1
}

export function t2WeightFor(row) {
  const provider = providerOf(row?.model)
  const score = Number(row?.score)
  const normal = quotaClassFor(provider) === "normal"
  if (normal && Number.isFinite(score) && score >= 70) return 2
  return 1
}

function compareRows(a, b) {
  return (Number(b?.score) || 0) - (Number(a?.score) || 0) || String(a?.model ?? "").localeCompare(String(b?.model ?? ""))
}

export function buildT2Rounds(rows) {
  const groups = new Map()
  for (const row of Array.isArray(rows) ? rows : []) {
    const provider = providerOf(row?.model)
    if (!provider) continue
    const list = groups.get(provider) ?? []
    list.push(row)
    groups.set(provider, list)
  }
  const ordered = [...groups.entries()].map(([provider, items]) => {
    const sorted = [...items].sort(compareRows)
    return { provider, rows: sorted, best: Number(sorted[0]?.score) || 0 }
  })
  ordered.sort((a, b) => b.best - a.best || a.provider.localeCompare(b.provider))
  const round1 = []
  const round2 = []
  for (const group of ordered) {
    const cap = maxSlotsForProvider(group.provider)
    if (group.rows[0]) round1.push(group.rows[0])
    if (cap > 1 && group.rows[1]) round2.push(group.rows[1])
  }
  return { round1, round2, groups: ordered }
}

export function pickT2(rows, budget) {
  const limit = Math.max(0, Number(budget) || 0)
  if (limit === 0) return []
  const { round1, round2 } = buildT2Rounds(rows)
  const picked = []
  // Round 1 guarantees one slot per distinct provider first (so when budget < provider count,
  // every picked slot comes from a different provider). Round 2 gives per-model providers a
  // second slot only after every provider has had a first.
  for (const row of round1) {
    if (picked.length >= limit) return picked
    picked.push(row)
  }
  for (const row of round2) {
    if (picked.length >= limit) return picked
    picked.push(row)
  }
  return picked
}

/** The quota group a candidate actually spends: declared, known-shared, or its own model. */
export function effectiveBucketFor(model, declared) {
  if (declared) return declared
  const provider = providerOf(model)
  if (PER_MODEL_PROVIDERS.has(provider)) return model
  return SHARED_PROVIDER_BUCKETS[provider] ?? provider
}

/**
 * The bucket that must be written into pool.txt for a slot. Per-model providers
 * (opencode-go, google, groq) are independent and get no token; every shared or
 * unknown provider gets its declared shared bucket or its provider id so a quota
 * death benches all of its models together.
 */
export function bucketToWriteFor(model, declared) {
  if (declared) return declared
  const provider = providerOf(model)
  if (PER_MODEL_PROVIDERS.has(provider)) return undefined
  return SHARED_PROVIDER_BUCKETS[provider] ?? provider
}

/**
 * Read `# exclude-provider: name[,name]` directives from a pool.txt header.
 *
 * A listed provider is not probed at all and is removed from the primary pool,
 * the fallback pool, and the retention source. The directive lives in the
 * header, which refresh preserves, so a provider whose account is out of budget
 * (or otherwise unwanted) stays out across regenerations without hand-editing
 * a generated file. Removing the line is all it takes to bring it back.
 */
export function parsePoolDirectives(text, now = Date.now()) {
  const excluded = new Set()
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const match = /^#\s*exclude-provider\s*:\s*(.+)$/i.exec(line.trim())
    if (!match) continue
    const rest = match[1].trim()
    const until = /\buntil\s+([0-9]{4}-[0-9]{2}-[0-9]{2}(?:[T ][0-9:.+-]+Z?)?)/i.exec(rest)
    const names = until ? rest.slice(0, until.index) : rest
    if (until) {
      const expiresAt = Date.parse(until[1].replace(" ", "T"))
      // An expired exclusion is lifted automatically; an unparseable date keeps it.
      if (Number.isFinite(expiresAt) && expiresAt <= Number(now)) continue
    }
    for (const name of names.split(/[,\s]+/)) {
      const provider = name.trim()
      if (provider) excluded.add(provider)
    }
  }
  return excluded
}

/**
 * Trim a selected slot table so no provider dominates it. opencode-go and
 * opencode are exempt entirely (head/tail contract). For T2, enforce shared 1 /
 * per-model 2 slot caps and a weight-share safety cap (0.3). Choose victim
 * within the violating provider by lowest score (tie later position, benched/missing before healthy).
 * Retained slots are dropped only as a last resort. Never removes healthy go/opencode slots.
 */
export function applyProviderDiversity(
  selection,
  { maxWeightShare = T2_WEIGHT_SHARE_CAP } = {},
) {
  const list = Array.isArray(selection) ? [...selection] : []
  const removed = []
  let changed = true
  while (changed && list.length > 1) {
    changed = false
    const totalWeight = list.reduce((sum, entry) => sum + Math.max(1, Number(entry?.weight) || 1), 0)
    const groups = new Map()
    for (const entry of list) {
      if (!entry || typeof entry.model !== "string") continue
      const provider = providerOf(entry.model)
      if (provider === "opencode-go" || provider === "opencode") continue
      const entries = groups.get(provider) ?? []
      entries.push(entry)
      groups.set(provider, entries)
    }
    let victim = null
    let victimProvider = null
    for (const [provider, entries] of groups) {
      const cap = maxSlotsForProvider(provider)
      const weight = entries.reduce((sum, entry) => sum + Math.max(1, Number(entry?.weight) || 1), 0)
      const share = totalWeight > 0 ? weight / totalWeight : 0
      const exceedsSlots = entries.length > cap
      const exceedsShare = entries.length > 1 && share > maxWeightShare
      if (!exceedsSlots && !exceedsShare) continue
      // victim: lowest score, tie later position, benched/missing before healthy.
      // retained only as last resort within this provider.
      const scoreOf = (entry) => {
        const s = Number(entry?.score)
        return Number.isFinite(s) ? s : Number.NEGATIVE_INFINITY
      }
      const healthRank = (entry) => (entry?.retained === true ? 2 : 0) // healthy fresh first (keep), retained last resort
      const byVictim = (a, b) =>
        healthRank(a) - healthRank(b) || scoreOf(a) - scoreOf(b) || list.indexOf(a) - list.indexOf(b)
      const sorted = [...entries].sort(byVictim)
      // prefer dropping a non-retained violating slot; if all retained, drop worst retained
      const nonRetained = sorted.filter((entry) => entry?.retained !== true)
      const pick = (nonRetained.length > 0 ? nonRetained : sorted)[0]
      if (!pick) continue
      // take the first offending provider's worst victim (deterministic group order)
      if (!victim) {
        victim = pick
        victimProvider = provider
      }
    }
    if (victim) {
      const index = list.indexOf(victim)
      if (index >= 0) {
        list.splice(index, 1)
        removed.push({ provider: victimProvider, model: victim.model, weight: Math.max(1, Number(victim.weight) || 1) })
        changed = true
      }
    }
  }
  return { selection: list, removed }
}

// The list is ONE ordered table: a later slot is the implicit fallback for the
// ones before it and is used only when every earlier usable slot is at its
// weight. A legacy `# --- fallback ---` marker is just a comment and is ignored.
const STANDBY_MARKER = /^(?:#\s*-*\s*standby(?:\s+slots)?\s*-*|\[standby\])$/i

export function parsePoolSlots(text) {
  const out = []
  let inStandby = false
  for (const line of String(text ?? "").split(/\r?\n/)) {
    if (STANDBY_MARKER.test(line.trim())) {
      inStandby = true
      continue
    }
    const code = line.split("#")[0].trim()
    if (!code || !code.includes("/")) continue
    const [model, weight] = code.split(/\s+/)
    if (!model || !model.includes("/")) continue
    const bucket = /b:([^\s]+)/.exec(code)?.[1]
    const context = /c:(\d+)/.exec(code)?.[1]
    const ceiling = /ceil:(\d+)/.exec(code)?.[1]
    const lastResort = /(?:^|\s)lastresort(?:\s|$)/i.test(code)
    out.push({
      model,
      weight: Number(weight) > 0 ? Number(weight) : 1,
      ...(ceiling ? { ceiling: Number(ceiling) } : {}),
      ...(bucket ? { bucket } : {}),
      context: context ? Number(context) : null,
      ...(lastResort ? { lastResort: true } : {}),
      ...(inStandby ? { standby: true } : {}),
    })
  }
  return out
}

/**
 * Pure structural verdict for a pool slot list (formatted lines or selection
 * entries). The opencode-go head/tail/10-slot layout is a Go-contract default
 * that only applies when opencode-go is available; other provider sets validate
 * generically.
 * Returns { valid, problems[] } — valid covers head+tail in Go mode; count is
 * reported separately so a short-but-structured pool reads as short, not broken.
 */
export function poolStructureValid(slots, options = {}) {
  const go = options.go !== false
  const problems = []
  const parsed =
    typeof slots === "string"
      ? parsePoolSlots(slots)
      : Array.isArray(slots)
        ? slots.flatMap((entry) => (typeof entry === "string" ? parsePoolSlots(entry) : [entry]))
        : []
  const lines = parsed.map((entry) => ({
    model: entry?.model ?? "",
    weight: Number(entry?.weight) || 0,
    bucket: entry?.bucket,
    lastResort: entry?.lastResort === true,
    standby: entry?.standby === true,
  })).filter((entry) => entry.model.includes("/") && !entry.lastResort && !entry.standby)
  if (!go) {
    if (lines.length === 0) problems.push("no slots")
    return { valid: lines.length > 0, problems, count: lines.length }
  }
  const goSlots = lines.filter((entry) => providerOf(entry.model) === "opencode-go")
  const tails = lines.filter((entry) => providerOf(entry.model) === "opencode")
  if (goSlots.length === 0) problems.push("missing opencode-go head")
  for (let i = 0; i < goSlots.length; i++) {
    if (lines[i] !== goSlots[i]) {
      problems.push("opencode-go slots must all come first")
      break
    }
    const expected = GO_SLOT_WEIGHTS[i] ?? GO_SLOT_WEIGHTS[GO_SLOT_WEIGHTS.length - 1]
    if (goSlots[i].weight !== expected) {
      problems.push(`opencode-go head slot ${i + 1} must have weight ${expected}`)
      break
    }
  }
  if (tails.length < 1 || tails.length > ZEN_MAX_SLOTS) {
    problems.push(`expected 1-${ZEN_MAX_SLOTS} opencode tail slots, found ${tails.length}`)
  } else {
    const tailStart = lines.length - tails.length
    for (let i = 0; i < tails.length; i++) {
      if (lines[tailStart + i] !== tails[i]) {
        problems.push("opencode tail slots must be last")
        break
      }
      if (tails[i].weight !== ZEN_SLOT_WEIGHT || tails[i].bucket !== ZEN_BUCKET) {
        problems.push(`opencode tail must be weight ${ZEN_SLOT_WEIGHT} with b:${ZEN_BUCKET}`)
        break
      }
    }
  }
  if (lines.length !== POOL_SIZE) problems.push(`expected ${POOL_SIZE} slots, found ${lines.length}`)
  const structural = problems.filter((p) => !p.startsWith(`expected ${POOL_SIZE}`))
  return { valid: structural.length === 0, problems, count: lines.length }
}

/**
 * Hard-dead check for retention: only these failure kinds vacate a slot.
 */
export const isHardDeadRow = (row) => {
  if (!row || row.ok !== false) return false
  const kind = String(row.kind ?? classifyFailure({ status: row.status, reason: row.reason }) ?? "").toLowerCase()
  return HARD_DEAD_KINDS.has(kind)
}

export function selectPool({
  providers,
  previousProviders,
  currentSlots = [],
  minContext = MIN_CONTEXT,
  minScore = MIN_SCORE,
  poolSize = POOL_SIZE,
  maxZen = ZEN_MAX_SLOTS,
  learnedTpm,
  excludedModels = [],
  goStructure,
  enforceDiversity = false,
  now = Date.now,
} = {}) {
  const excluded = new Set(excludedModels)
  // Learned TPM is the runtime's own measurement (`learned-tpm.json`). A value
  // below the slot floor means the model cannot serve a pooled request, so it is
  // not rankable; absent means no evidence and stays rankable.
  const learnedFor = (model) => {
    if (learnedTpm === undefined || learnedTpm === null) return undefined
    const raw = learnedTpm instanceof Map ? learnedTpm.get(model) : learnedTpm[model]
    const value = Number(raw)
    return Number.isFinite(value) ? value : undefined
  }
  const learnedOk = (model) => {
    const tpm = learnedFor(model)
    return tpm === undefined || tpm >= MIN_LEARNED_TPM
  }
  const nowMs = typeof now === "function" ? Number(now()) : Number(now)
  const normalize = (row) => {
    if (row?.ok !== false || !isTransientFailure(row)) return row
    const at = Number(row.retryAfter)
    if (Number.isFinite(at) && at > nowMs) return row
    return { ...row, retryAfter: nowMs + SYNTHETIC_RETRY_MS }
  }

  const rows = rowsOf(providers).map(normalize)
  // A model that just hit a confirmed rate limit/quota is not a candidate for a
  // fresh slot just because an older scan scored it. The stale success row
  // exists so a transient network/timeout hiccup does not erase a good ranking;
  // a rate limit is the provider saying "not now", and selecting the model in
  // the same pass that proved it limited fills the pool with dead seats (and
  // on a daily window, strands them for up to 24h). Retained current members
  // are handled separately below and stay benched in place.
  const rateLimitedUntil = new Map()
  for (const row of rows) {
    if (!row || row.ok !== false || typeof row.model !== "string") continue
    const kind = String(row.kind ?? classifyFailure({ status: row.status, reason: row.reason }) ?? "").toLowerCase()
    if (kind !== "rate-limited") continue
    const at = Number(row.retryAfter)
    rateLimitedUntil.set(row.model, Number.isFinite(at) ? Math.max(at, nowMs + 1) : Number.POSITIVE_INFINITY)
  }
  const baseEligible = (row, threshold) => {
    if (!row || row.ok !== true) return false
    const model = String(row.model ?? "")
    const limitedUntil = rateLimitedUntil.get(model)
    if (limitedUntil !== undefined && limitedUntil > nowMs) return false
    return (
      typeof row.score === "number" &&
      Number.isFinite(row.score) &&
      row.score >= threshold &&
      (row.context == null || row.context >= minContext) &&
      // A stale success carried beside a current failure is rankable only while the
      // failure streak is short. Once the model has failed MAX_TRANSIENT_STREAK
      // scans in a row, the old score stops being evidence about the present.
      Number(row?.failStreak ?? 0) < MAX_TRANSIENT_STREAK &&
      !excluded.has(model) &&
      learnedOk(model)
    )
  }
  const rankableProviders = new Set(
    rows.filter((row) => baseEligible(row, minScore)).map((row) => providerOf(row.model)),
  )
  const scarce = enforceDiversity && rankableProviders.size > 0 && rankableProviders.size < SCARCITY_PROVIDER_MIN
  const effectiveMinScore = scarce ? Math.max(0, minScore - SCARCITY_SCORE_RELAXATION) : minScore
  const rankable = (row) => baseEligible(row, effectiveMinScore)
  const byScore = (a, b) => b.score - a.score || String(a.model).localeCompare(String(b.model))

  const previousRows = rowsOf(previousProviders)
  const currentByModel = new Map(rows.map((row) => [row.model, row]))
  // A paid last-resort line is preserved/rewritten separately by the writer; it
  // is never part of the free selection or its retention.
  const freeCurrentSlots = (Array.isArray(currentSlots) ? currentSlots : []).filter((slot) => !slot?.lastResort && !slot?.standby)
  // A ceiling is the slot's hard concurrency cap (max parallel sessions). It is
  // carried from the current pool through the report so a refresh never silently
  // drops it; only a ceiling that still fits the slot's weight is kept.
  const ceilingByModel = new Map(
    freeCurrentSlots
      .filter((slot) => slot && typeof slot.model === "string" && Number.isFinite(Number(slot.ceiling)))
      .map((slot) => [slot.model, Number(slot.ceiling)]),
  )
  const scannedProviders = new Set(
    (Array.isArray(providers) ? providers : []).map((entry) => String(entry?.provider ?? "")),
  )
  const erroredProviders = new Set(
    (Array.isArray(providers) ? providers : [])
      .filter((entry) => entry?.error)
      .map((entry) => String(entry.provider ?? "")),
  )
  const truncatedProviders = new Set(
    (Array.isArray(providers) ? providers : [])
      .filter((entry) => entry?.truncated)
      .map((entry) => String(entry.provider ?? "")),
  )

  // A model the previous run scored is kept when this run could not reach it
  // for a transient reason, when its provider was not scanned at all (a
  // targeted scan), or when the scan budget cut that provider off. A model the
  // provider says is gone is not kept.
  const fallback = previousRows.filter((row) => {
    if (!rankable(row)) return false
    const current = currentByModel.get(row.model)
    if (current) return isTransientFailure(current)
    const provider = providerOf(row.model)
    return !scannedProviders.has(provider) || truncatedProviders.has(provider) || erroredProviders.has(provider)
  })

  const merge = (pick) => {
    const seen = new Set()
    const out = []
    for (const row of [...rows, ...fallback]) {
      if (!pick(row) || !rankable(row) || seen.has(row.model)) continue
      seen.add(row.model)
      out.push(row)
    }
    return out.sort(byScore)
  }

  // Composition (decided): go head + T2 middle (round-robin) + opencode tail.
  // Generic mode: when no go models exist (or goStructure is explicitly false),
  // head is empty and go is treated as T2; opencode tail still applies.
  const goAll = merge((row) => providerOf(row.model) === "opencode-go")
  const currentHasGo = freeCurrentSlots.some(
    (slot) => providerOf(slot?.model) === "opencode-go",
  )
  const useGoStructure = goStructure !== undefined ? !!goStructure : goAll.length > 0 || currentHasGo
  const zen = merge((row) => providerOf(row.model) === "opencode")
  const t2 = useGoStructure
    ? merge((row) => {
        const p = providerOf(row.model)
        return p !== "opencode-go" && p !== "opencode"
      })
    : merge((row) => providerOf(row.model) !== "opencode")
  const zenCap = Math.max(0, Math.min(ZEN_MAX_SLOTS, maxZen))
  const warnings = []
  if (scarce) {
    warnings.push(
      `only ${rankableProviders.size} rankable provider(s); relaxed minScore ${minScore} -> ${effectiveMinScore} to keep the pool populated`,
    )
  }
  if (excluded.size > 0) {
    warnings.push(`excluded ${excluded.size} observed hard-failure model(s): ${[...excluded].join(", ")}`)
  }

  // Primary composition: fresh healthy picks always win first — go head,
  // provider-diverse T2 middle, opencode tail. Retained current members only fill
  // left-over seats after fresh picks; they never exceed tier caps or poolSize.
  // A transiently failed, unscanned, or budget-cut model is retained and benched
  // in place by the writer; a cleanly scanned catalogue removal vacates the slot.
  const rowByModel = new Map(rows.map((row) => [row.model, row]))
  const cleanlyScanned = (model) => {
    const provider = providerOf(model)
    return scannedProviders.has(provider) && !truncatedProviders.has(provider) && !erroredProviders.has(provider)
  }
  const retainEligible = (slot) => {
    const model = String(slot?.model ?? "")
    if (!model.includes("/")) return false
    if (excluded.has(model)) return false
    // A below-floor learned TPM is a runtime fact: the model cannot serve a pooled
    // request, so retaining it writes a seat the router immediately drops.
    if (!learnedOk(model)) return false
    const row = rowByModel.get(model)
    if (row) {
      if (row.ok !== false || isHardDeadRow(row) || Number(row.failStreak ?? 0) >= MAX_TRANSIENT_STREAK) return false
      return true
    }
    return !cleanlyScanned(model)
  }

  // Head: fresh go rows first, then retained go rows for any unfilled head seat.
  const head = []
  const headSeen = new Set()
  const headCandidates = []
  if (useGoStructure) {
    for (const row of goAll.slice(0, GO_MAX_SLOTS)) {
      headCandidates.push({ model: row.model, context: row.context ?? null, score: row.score })
    }
    for (const slot of freeCurrentSlots) {
      if (providerOf(slot?.model) !== "opencode-go") continue
      if (!retainEligible(slot)) continue
      headCandidates.push({ model: slot.model, context: slot.context ?? null, retained: true })
    }
  }
  for (const entry of headCandidates) {
    if (head.length >= GO_MAX_SLOTS) break
    if (headSeen.has(entry.model)) continue
    headSeen.add(entry.model)
    head.push({
      model: entry.model,
      weight: GO_SLOT_WEIGHTS[head.length] ?? GO_SLOT_WEIGHTS[GO_SLOT_WEIGHTS.length - 1],
      context: entry.context ?? null,
      ...(entry.retained ? { retained: true } : {}),
    })
  }

  // Tail: fresh opencode rows first, then retained opencode rows for unfilled tail seats.
  // The tail budget shrinks when a tiny explicit poolSize leaves no room beyond the head.
  const tailCap = Math.max(0, Math.min(zenCap, poolSize - head.length))
  const tail = []
  const tailSeen = new Set()
  const tailCandidates = []
  for (const row of zen.slice(0, tailCap)) {
    tailCandidates.push({ model: row.model, context: row.context ?? null, score: row.score })
  }
  for (const slot of freeCurrentSlots) {
    if (providerOf(slot?.model) !== "opencode") continue
    if (!retainEligible(slot)) continue
    tailCandidates.push({ model: slot.model, context: slot.context ?? null, retained: true })
  }
  for (const entry of tailCandidates) {
    if (tail.length >= tailCap) break
    if (tailSeen.has(entry.model)) continue
    tailSeen.add(entry.model)
    tail.push({
      model: entry.model,
      weight: ZEN_SLOT_WEIGHT,
      bucket: ZEN_BUCKET,
      context: entry.context ?? null,
      ...(entry.retained ? { retained: true } : {}),
    })
  }

  // Middle: fresh round-robin picks first, then retained T2 rows for any empty
  // middle seat. Per-model providers may use two slots (w2/w1); shared providers
  // and unknown providers use one slot at w1 or w2 max.
  const middleBudget = Math.max(0, poolSize - head.length - tail.length)
  const pickedT2 = pickT2(t2, middleBudget)
  const middle = []
  const middleSeen = new Set()
  const countByProvider = new Map()
  for (const row of pickedT2) {
    if (middle.length >= middleBudget) break
    const provider = providerOf(row.model)
    const seen = countByProvider.get(provider) ?? 0
    if (seen >= maxSlotsForProvider(provider)) continue
    const weight = seen === 0 ? t2WeightFor(row) : 1
    const bucket = bucketToWriteFor(row.model)
    middle.push({
      model: row.model,
      weight,
      ...(bucket ? { bucket } : {}),
      context: row.context ?? null,
      ...(Number.isFinite(Number(row.score)) ? { score: Number(row.score) } : {}),
    })
    middleSeen.add(row.model)
    countByProvider.set(provider, seen + 1)
  }
  for (const slot of freeCurrentSlots) {
    if (middle.length >= middleBudget) break
    const model = String(slot?.model ?? "")
    const provider = providerOf(model)
    if (provider === "opencode") continue
    if (useGoStructure && provider === "opencode-go") continue
    if (!retainEligible(slot)) continue
    if (middleSeen.has(model)) continue
    const cap = maxSlotsForProvider(provider)
    const seen = countByProvider.get(provider) ?? 0
    if (seen >= cap) continue
    const raw = Number(slot?.weight)
    let weight = Number.isFinite(raw) && raw > 0 ? Math.min(2, Math.max(1, Math.round(raw))) : 1
    if (seen >= 1) weight = 1
    const bucket = bucketToWriteFor(model)
    middle.push({
      model,
      weight,
      ...(bucket ? { bucket } : {}),
      context: slot?.context ?? null,
      retained: true,
      ...(Number.isFinite(Number(slot?.score)) ? { score: Number(slot.score) } : {}),
    })
    middleSeen.add(model)
    countByProvider.set(provider, seen + 1)
  }

  let selection = [...head, ...middle, ...tail]
  // The report carries each slot's ceiling as a fact: a configured ceiling from
  // the current pool survives regeneration, and a slot with none stays weight-only.
  selection = selection.map((entry) => {
    const ceiling = ceilingByModel.get(entry.model)
    return ceiling !== undefined && ceiling >= Number(entry.weight) ? { ...entry, ceiling } : entry
  })
  // Two provider ids can front the same upstream model (an `openrouter` and a
  // `console-openrouter` alias, for example). They draw on one quota window, so
  // giving both a slot burns capacity twice and both fall over together. When
  // the provider names are aliases (one is a suffix of the other) and the model
  // id past the provider prefix is identical, keep only the first, score-ranked
  // occurrence. A plain `provider/model` id is never collapsed, so different
  // providers serving the same model name keep their independent slots.
  const upstreamOf = (model) => {
    const slash = String(model).indexOf("/")
    const upstream = slash < 0 ? "" : String(model).slice(slash + 1)
    return upstream.includes("/") ? upstream : ""
  }
  const seenUpstream = new Map()
  selection = selection.filter((entry) => {
    const upstream = upstreamOf(entry.model)
    if (!upstream) return true
    const provider = providerOf(entry.model)
    const prior = seenUpstream.get(upstream)
    if (prior && (provider.endsWith(prior) || prior.endsWith(provider))) return false
    seenUpstream.set(upstream, provider)
    return true
  })
  // Fit the contract size without ever vacating head or tail: trim T2 from the
  // back (including retained T2 if necessary). If even that cannot fit, the head
  // wins and a warning says so.
  while (selection.length > poolSize) {
    let index = -1
    for (let i = selection.length - 1; i >= 0; i--) {
      const entry = selection[i]
      if (providerOf(entry.model) !== "opencode-go" && providerOf(entry.model) !== "opencode") {
        index = i
        break
      }
    }
    if (index === -1) {
      warnings.push(`pool head exceeds the contract size ${poolSize}; keeping every head slot`)
      break
    }
    selection.splice(index, 1)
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

  const retainedCount = selection.filter((entry) => entry.retained).length
  if (retainedCount > 0) {
    warnings.push(
      `retained ${retainedCount} current slot(s) benched in place: ${selection
        .filter((entry) => entry.retained)
        .map((entry) => entry.model)
        .join(", ")}`,
    )
  }

  for (const entry of Array.isArray(providers) ? providers : []) {
    if (entry?.error) {
      warnings.push(`${entry.provider}: ${entry.error}`)
      continue
    }
    const entryRows = Array.isArray(entry?.rows) ? entry.rows : []
    if (entry?.degraded) {
      warnings.push(`${entry.provider}: degraded — stopped after consecutive transient failures; previous rows kept`)
    }
    if (entryRows.length === 0 || entryRows.some(rankable)) continue
    const kinds = new Map()
    for (const row of entryRows) {
      if (row?.ok !== false) continue
      const kind = row.kind ?? classifyFailure({ status: row.status, reason: row.reason })
      kinds.set(kind, (kinds.get(kind) ?? 0) + 1)
    }
    const [dominant, count] = [...kinds.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0] ?? [
      "unknown",
      0,
    ]
    warnings.push(`${entry.provider}: ${entryRows.length} probed, 0 rankable — dominant failure: ${dominant} (${count})`)
  }
  const total = selection.length
  if (total === 0) warnings.push("no scorable model at or above the minimum score is available")
  else if (useGoStructure && total < poolSize) warnings.push(`only ${total} scorable model(s) available, wanted ${poolSize}`)

  const limited = rows.filter((row) => row?.ok === false && isTransientFailure(row) && Number.isFinite(row.retryAfter))
  const retry =
    limited.length > 0
      ? {
          after: new Date(Math.min(...limited.map((row) => row.retryAfter))).toISOString(),
          models: limited.map((row) => row.model),
        }
      : undefined

  return { selection, warnings, retry }
}

/**
 * Gateway aliases (`console-openrouter`, `cloudflare-ai-gateway`) mirror the same
 * upstream catalogue as `openrouter`. Scanning all of them is duplicate spend, so
 * only their current pool members are probed; a provider with no member is dropped
 * from the scan. `openrouter` itself keeps the full catalogue scan.
 */
export function restrictAliasCatalogues(scanned, currentSlotModels, aliases = MEMBER_ONLY_ALIAS_PROVIDERS) {
  const members = currentSlotModels instanceof Set ? currentSlotModels : new Set(currentSlotModels ?? [])
  const aliasSet = aliases instanceof Set ? aliases : new Set(Object.keys(aliases ?? {}))
  return (Array.isArray(scanned) ? scanned : []).flatMap((entry) => {
    if (!entry || !aliasSet.has(entry.provider)) return [entry]
    const models = (entry.models ?? []).filter((candidate) => members.has(candidate.model))
    if (models.length === 0) return []
    return [{ ...entry, models }]
  })
}
