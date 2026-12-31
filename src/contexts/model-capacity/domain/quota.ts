import type { ModelSlot } from "./slot.ts"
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

/**
 * Runtime failure state is model-specific. The slots argument is retained for
 * call-site compatibility, but quota bucket membership is deliberately not
 * consulted: bucket topology belongs to pool construction and telemetry only.
 */
export function recordModelFailure(
  _slots: readonly ModelSlot[],
  state: QuotaState,
  input: { model: string; kind: ModelFailureKind; reason: string; now: number; retryAfterMs?: number },
): { state: QuotaState; decision: CooldownDecision } {
  const model = input.model
  const previous = state.strikes[model]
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
  if (countable) next.strikes[model] = { count: strikes, lastFailureAt: input.now, reason: input.reason }
  next.cooldowns[model] = { model, until, strikes, reason: input.reason, lastFailureAt: input.now }
  if (quarantined) next.quarantined.push(model)
  next.quarantined = [...new Set(next.quarantined)]
  return {
    state: next,
    decision: { affectedModels: [model], until, strikes, quarantined, reason: input.reason },
  }
}

export function clearCooldownAfterAuthoritativeSuccess(
  _slots: readonly ModelSlot[],
  state: QuotaState,
  model: string,
): QuotaState {
  const cooldowns = { ...state.cooldowns }
  delete cooldowns[model]
  const strikes = { ...state.strikes }
  delete strikes[model]
  return {
    cooldowns,
    strikes,
    quarantined: state.quarantined.filter(item => item !== model),
  }
}
