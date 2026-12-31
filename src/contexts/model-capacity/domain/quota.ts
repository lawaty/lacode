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
  quarantinedSlots?: string[]
}
export type CooldownDecision = {
  affectedModels: string[]
  affectedSlotIndices?: number[]
  until: number
  strikes: number
  quarantined: boolean
  reason: string
}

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

export const emptyQuotaState = (): QuotaState => ({
  cooldowns: {}, strikes: {}, quarantined: [], quarantinedSlots: [],
})

const slotKey = (index: number, model: string) => "slot:" + index + ":" + model
const modelKey = (model: string) => "model:" + model

export function recordModelFailure(
  slots: readonly ModelSlot[],
  state: QuotaState,
  input: { model: string; slotIndex?: number; kind: ModelFailureKind; reason: string; now: number; retryAfterMs?: number },
): { state: QuotaState; decision: CooldownDecision } {
  const matchedSlot = input.slotIndex === undefined
    ? undefined
    : slots.find(slot => slot.index === input.slotIndex && slot.model === input.model)
  const key = matchedSlot ? slotKey(matchedSlot.index, matchedSlot.model) : modelKey(input.model)
  const previous = state.strikes[key]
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
    quarantined: [...new Set(state.quarantined ?? [])],
    quarantinedSlots: [...new Set(state.quarantinedSlots ?? [])],
  }
  if (countable) next.strikes[key] = { count: strikes, lastFailureAt: input.now, reason: input.reason }
  next.cooldowns[key] = {
    model: input.model,
    ...(matchedSlot ? { slotIndex: matchedSlot.index } : {}),
    until, strikes, reason: input.reason, lastFailureAt: input.now,
  }
  if (quarantined) {
    if (matchedSlot) next.quarantinedSlots!.push(slotKey(matchedSlot.index, matchedSlot.model))
    else next.quarantined.push(input.model)
  }
  next.quarantined = [...new Set(next.quarantined)]
  next.quarantinedSlots = [...new Set(next.quarantinedSlots)]
  return {
    state: next,
    decision: {
      affectedModels: [input.model],
      ...(matchedSlot ? { affectedSlotIndices: [matchedSlot.index] } : {}),
      until, strikes, quarantined, reason: input.reason,
    },
  }
}

export function clearCooldownAfterAuthoritativeSuccess(
  slots: readonly ModelSlot[],
  state: QuotaState,
  model: string,
  slotIndex?: number,
): QuotaState {
  const matchedSlot = slotIndex === undefined
    ? undefined
    : slots.find(slot => slot.index === slotIndex && slot.model === model)
  const key = matchedSlot ? slotKey(matchedSlot.index, matchedSlot.model) : modelKey(model)
  const cooldowns = { ...state.cooldowns }
  delete cooldowns[key]
  delete cooldowns[model] // Remove legacy model-keyed cooldown state for this model only.
  const strikes = { ...state.strikes }
  delete strikes[key]
  delete strikes[model]
  return {
    cooldowns,
    strikes,
    quarantined: (state.quarantined ?? []).filter(item => item !== model),
    quarantinedSlots: matchedSlot
      ? (state.quarantinedSlots ?? []).filter(item => item !== slotKey(matchedSlot.index, matchedSlot.model))
      : [...(state.quarantinedSlots ?? [])],
  }
}
