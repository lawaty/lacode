import type { ModelSlot } from "./slot.ts"
import { quotaBucket } from "./routing.ts"
import type { ModelCooldown } from "./routing.ts"

export type ModelFailureKind =
  | "rate-limit" | "quota" | "daily-quota" | "provider-error" | "timeout"
  | "empty-response" | "model-missing" | "auth" | "unavailable"
  | "context-overflow" | "protocol" | "unknown"
export type QuotaState = {
  cooldowns: Record<string, ModelCooldown>
  strikes: Record<string, { count: number; lastFailureAt: number; reason: string }>
  quarantined: string[]
}
export type CooldownDecision = { affectedModels: string[]; until: number; strikes: number; quarantined: boolean; reason: string }

const STRIKE_DECAY_MS = 30 * 60_000
const QUARANTINE_AT = 4
const BASE: Record<ModelFailureKind, number> = {
  "rate-limit": 60_000, quota: 15 * 60_000, "daily-quota": 24 * 60 * 60_000,
  "provider-error": 60_000, timeout: 10 * 60_000, "empty-response": 10 * 60_000,
  "model-missing": 6 * 60 * 60_000, auth: 6 * 60 * 60_000, unavailable: 60_000,
  "context-overflow": 10 * 60_000, protocol: 7 * 24 * 60 * 60_000, unknown: 60_000,
}
const CAP: Record<ModelFailureKind, number> = {
  "rate-limit": 15 * 60_000, quota: 6 * 60 * 60_000, "daily-quota": 24 * 60 * 60_000,
  "provider-error": 15 * 60_000, timeout: 60 * 60_000, "empty-response": 60 * 60_000,
  "model-missing": 24 * 60 * 60_000, auth: 24 * 60 * 60_000, unavailable: 60_000,
  "context-overflow": 60 * 60_000, protocol: 7 * 24 * 60 * 60_000, unknown: 15 * 60_000,
}

export const emptyQuotaState = (): QuotaState => ({ cooldowns: {}, strikes: {}, quarantined: [] })

function affectedByBucket(slots: readonly ModelSlot[], model: string): string[] {
  const matching = slots.filter(slot => slot.model === model)
  if (!matching.length) return [model]
  const buckets = new Set(matching.map(quotaBucket))
  return [...new Set(slots.filter(slot => buckets.has(quotaBucket(slot))).map(slot => slot.model))]
}

export function recordModelFailure(
  slots: readonly ModelSlot[],
  state: QuotaState,
  input: { model: string; kind: ModelFailureKind; reason: string; now: number; retryAfterMs?: number },
): { state: QuotaState; decision: CooldownDecision } {
  const bucketIds = new Set(slots.filter(slot => slot.model === input.model).map(quotaBucket))
  const affectedModels = bucketIds.size
    ? [...new Set(slots.filter(slot => bucketIds.has(quotaBucket(slot))).map(slot => slot.model))]
    : [input.model]
  const bucketKey = [...bucketIds].sort().join("|") || input.model
  const previous = state.strikes[bucketKey]
  const countable = input.kind !== "unavailable"
  const strikes = !countable ? previous?.count ?? 0
    : previous && input.now - previous.lastFailureAt < STRIKE_DECAY_MS ? previous.count + 1 : 1
  const duration = input.kind === "unavailable"
    ? BASE.unavailable
    : Math.min(CAP[input.kind], BASE[input.kind] * 2 ** Math.max(0, strikes - 1))
  const stated = input.retryAfterMs !== undefined && input.retryAfterMs > 0 && input.retryAfterMs <= 24 * 60 * 60_000
    ? input.retryAfterMs : undefined
  const nextUtcMidnight = Date.UTC(
    new Date(input.now).getUTCFullYear(),
    new Date(input.now).getUTCMonth(),
    new Date(input.now).getUTCDate() + 1,
  )
  const until = input.now + (stated ?? (input.kind === "daily-quota" ? nextUtcMidnight - input.now : duration))
  const quarantined = countable && strikes >= QUARANTINE_AT && input.now - (previous?.lastFailureAt ?? input.now) < STRIKE_DECAY_MS
  const next: QuotaState = {
    cooldowns: { ...state.cooldowns },
    strikes: { ...state.strikes },
    quarantined: [...new Set(state.quarantined)],
  }
  if (countable) next.strikes[bucketKey] = { count: strikes, lastFailureAt: input.now, reason: input.reason }
  for (const model of affectedModels) {
    next.cooldowns[model] = { model, until, strikes, reason: input.reason, lastFailureAt: input.now }
    if (quarantined) next.quarantined.push(model)
  }
  next.quarantined = [...new Set(next.quarantined)]
  return {
    state: next,
    decision: { affectedModels, until, strikes, quarantined, reason: input.reason },
  }
}

export function clearCooldownAfterAuthoritativeSuccess(
  slots: readonly ModelSlot[],
  state: QuotaState,
  model: string,
): QuotaState {
  const affected = new Set(affectedByBucket(slots, model))
  const cooldowns = { ...state.cooldowns }
  for (const key of affected) delete cooldowns[key]
  const bucketIds = new Set(slots.filter(slot => affected.has(slot.model)).map(quotaBucket))
  const strikes = { ...state.strikes }
  const bucketKey = [...bucketIds].sort().join("|") || model
  delete strikes[bucketKey]
  return {
    cooldowns,
    strikes,
    quarantined: state.quarantined.filter(item => !affected.has(item)),
  }
}
