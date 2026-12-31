import type { ModelSlot } from "./slot.ts"
import type { CapacityClaim, ModelCapacityState } from "./state.ts"
import { providerOf, routingSlots, slotCeiling, slotCooldownKey, type ModelAvailability } from "./routing.ts"

export type ModelSlotStatus = {
  index: number
  model: string
  role: "ordinary" | "standby" | "last-resort"
  state: "available" | "busy" | "cooling-down" | "disabled" | "unavailable" | "unknown"
  activeSessions: number
  maxParallelSessions: number
  remainingSessions: number
  cooldownUntil?: number
  cooldownRemainingMs?: number
  reason?: string
}
export type ModelPoolStatus = {
  observedAt: number
  slots: ModelSlotStatus[]
  activeSessions: number
  maxParallelSessions: number
  dispatchableSlots: number
  configuredSlots: number
}

function statusForSlot(
  slot: ModelSlot,
  claims: readonly CapacityClaim[],
  state: ModelCapacityState,
  availability: ModelAvailability,
  now: number,
): ModelSlotStatus {
  const activeSessions = claims.filter(claim => claim.slotIndex === slot.index && claim.model === slot.model).length
  const maxParallelSessions = slotCeiling(slot)
  const cooldown = state.quota.cooldowns[slotCooldownKey(slot)] ??
    state.quota.cooldowns["model:" + slot.model] ?? state.quota.cooldowns[slot.model]
  const cooling = cooldown && cooldown.until > now ? cooldown : undefined
  const quarantined = (state.quota.quarantined ?? []).includes(slot.model) ||
    (state.quota.quarantinedSlots ?? []).includes(slotCooldownKey(slot))
  const provider = providerOf(slot.model)
  const providerKnown = availability.connectedProviders !== undefined
  const providerReady = !providerKnown || provider === "opencode" || availability.connectedProviders?.has(provider) === true
  const catalogStatus = availability.catalog?.get(slot.model)
  let status: ModelSlotStatus["state"] = "available"
  let reason: string | undefined
  if (quarantined) {
    status = "disabled"
    reason = "Quarantined after repeated provider failures."
  } else if (cooling) {
    status = "cooling-down"
    reason = cooling.reason
  } else if (!providerReady) {
    status = providerKnown ? "unavailable" : "unknown"
    reason = "Provider is not connected."
  } else if (catalogStatus === "missing" || catalogStatus === "deprecated") {
    status = "unavailable"
    reason = catalogStatus === "missing" ? "Model is absent from the provider catalog." : "Model is deprecated."
  } else if (activeSessions >= maxParallelSessions) {
    status = "busy"
    reason = "Parallel-session capacity is fully occupied."
  } else if (activeSessions > 0) {
    status = "busy"
  }
  return {
    index: slot.index,
    model: slot.model,
    role: slot.lastResort ? "last-resort" : slot.standby ? "standby" : "ordinary",
    state: status,
    activeSessions,
    maxParallelSessions,
    remainingSessions: Math.max(0, maxParallelSessions - activeSessions),
    ...(cooling ? { cooldownUntil: cooling.until, cooldownRemainingMs: Math.max(0, cooling.until - now) } : {}),
    ...(reason ? { reason } : {}),
  }
}

/** Pure projection from authoritative capacity state; safe for CLI and sidebar consumers. */
export function projectModelPoolStatus(input: {
  state: ModelCapacityState
  availability?: ModelAvailability
  now?: number
}): ModelPoolStatus {
  const now = input.now ?? Date.now()
  const availability = input.availability ?? {}
  const claims = input.state.claims
  const slots = input.state.slots.map(slot => statusForSlot(slot, claims, input.state, availability, now))
  const routed = routingSlots(input.state.slots, { claims, cooldowns: new Map(Object.entries(input.state.quota.cooldowns)) }, {
    ...availability,
    quarantined: new Set(input.state.quota.quarantined ?? []),
    quarantinedSlots: new Set(input.state.quota.quarantinedSlots ?? []),
  }, now)
  const dispatchable = new Set((routed.primary.length ? routed.primary : routed.lastResort).map(slot => slot.index))
  return {
    observedAt: now,
    slots,
    activeSessions: slots.reduce((total, slot) => total + slot.activeSessions, 0),
    maxParallelSessions: slots.reduce((total, slot) => total + slot.maxParallelSessions, 0),
    dispatchableSlots: slots.filter(slot => dispatchable.has(slot.index) && slot.remainingSessions > 0 && slot.state !== "unavailable" && slot.state !== "disabled" && slot.state !== "cooling-down").length,
    configuredSlots: slots.length,
  }
}
