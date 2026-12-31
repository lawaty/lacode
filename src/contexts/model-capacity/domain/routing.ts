import type { ModelSlot } from "./slot.ts"

export type ModelCooldown = { model: string; slotIndex?: number; until: number; strikes: number; reason: string; lastFailureAt: number }
export type ModelAvailability = {
  connectedProviders?: ReadonlySet<string>
  catalog?: ReadonlyMap<string, string>
  quarantined?: ReadonlySet<string>
  quarantinedSlots?: ReadonlySet<string>
}
export type CapacitySnapshot = { claims: readonly { slotIndex: number }[]; cooldowns: ReadonlyMap<string, ModelCooldown> }
export type RoutingResult = { primary: ModelSlot[]; lastResort: ModelSlot[] }

export const providerOf = (model: string) => model.split("/", 1)[0] ?? ""
export const quotaBucket = (slot: ModelSlot) => slot.bucket ?? slot.model
export const slotCeiling = (slot: ModelSlot) => slot.ceiling ?? slot.weight
export const slotCooldownKey = (slot: ModelSlot) => "slot:" + slot.index + ":" + slot.model

function cooldownFor(slot: ModelSlot, snapshot: CapacitySnapshot): ModelCooldown | undefined {
  return snapshot.cooldowns.get(slotCooldownKey(slot)) ??
    snapshot.cooldowns.get("model:" + slot.model) ??
    snapshot.cooldowns.get(slot.model)
}

export function providerReady(model: string, availability: ModelAvailability): boolean {
  const provider = providerOf(model)
  if (!availability.connectedProviders) return true
  return provider === "opencode" || availability.connectedProviders.has(provider)
}

export function modelAvailable(slot: ModelSlot, snapshot: CapacitySnapshot, availability: ModelAvailability, now: number): boolean {
  if (!providerReady(slot.model, availability)) return false
  if ((availability.quarantined ?? new Set()).has(slot.model)) return false
  if ((availability.quarantinedSlots ?? new Set()).has(slotCooldownKey(slot))) return false
  const cooldown = cooldownFor(slot, snapshot)
  if (cooldown && cooldown.until > now) return false
  const status = availability.catalog?.get(slot.model)
  // OpenCode also labels preview models alpha/beta; those remain valid choices.
  // Only explicit absence or deprecation should exclude a configured slot.
  return status !== "missing" && status !== "deprecated"
}

export function routingSlots(
  slots: readonly ModelSlot[],
  snapshot: CapacitySnapshot,
  availability: ModelAvailability = {},
  now = Date.now(),
): RoutingResult {
  const available = slots.filter(slot => modelAvailable(slot, snapshot, availability, now))
  const ordinary = available.filter(slot => !slot.lastResort)
  const primary = ordinary.filter(slot => !slot.standby)
  const standbys = ordinary.filter(slot => slot.standby)
  const allPrimaries = slots.filter(slot => !slot.standby && !slot.lastResort)
  const blockedCapacity = allPrimaries
    .filter(slot => {
      if (availability.quarantined?.has(slot.model)) return true
      if (availability.quarantinedSlots?.has(slotCooldownKey(slot))) return true
      const cooldown = cooldownFor(slot, snapshot)
      return !!cooldown && cooldown.until - now >= 60 * 60_000
    })
    .reduce((total, slot) => total + slotCeiling(slot), 0)
  let standbyBudget = primary.length === 0 ? Number.POSITIVE_INFINITY : blockedCapacity
  const allowedStandbys: ModelSlot[] = []
  for (const slot of standbys) {
    if (standbyBudget <= 0) break
    allowedStandbys.push(slot)
    standbyBudget -= slotCeiling(slot)
  }
  const usable = [...primary, ...allowedStandbys]
  return {
    primary: usable,
    lastResort: usable.length === 0 ? available.filter(slot => slot.lastResort) : [],
  }
}

const loadOf = (snapshot: CapacitySnapshot, index: number) =>
  snapshot.claims.filter(claim => claim.slotIndex === index).length
const passOf = (slot: ModelSlot, snapshot: CapacitySnapshot) => Math.floor(loadOf(snapshot, slot.index) / slot.weight)
const effectiveCapacity = (slot: ModelSlot) => Math.min(slot.context ?? Infinity, slot.tpm ?? Infinity)

export function pickSlot(
  slots: readonly ModelSlot[],
  snapshot: CapacitySnapshot,
  availability: ModelAvailability = {},
  options: { now?: number; neededContext?: number; preferProvider?: string; includeLastResort?: boolean } = {},
): ModelSlot | undefined {
  const { primary, lastResort } = routingSlots(slots, snapshot, availability, options.now)
  let candidates = primary.length ? primary : options.includeLastResort ? lastResort : []
  if (!candidates.length) return
  if (options.preferProvider) {
    const preferred = candidates.filter(slot => providerOf(slot.model) === options.preferProvider)
    if (preferred.length) candidates = preferred
  }
  const needed = options.neededContext
  if (needed !== undefined) {
    const adequate = candidates.filter(slot => effectiveCapacity(slot) >= needed)
    if (adequate.length) candidates = adequate
    else {
      const known = candidates.filter(slot => Number.isFinite(effectiveCapacity(slot)))
      if (known.length) {
        const largest = Math.max(...known.map(effectiveCapacity))
        candidates = known.filter(slot => effectiveCapacity(slot) === largest)
      }
    }
  }
  const open = candidates.filter(slot => loadOf(snapshot, slot.index) < slotCeiling(slot))
  if (!open.length) return candidates.reduce((best, slot) => loadOf(snapshot, slot.index) < loadOf(snapshot, best.index) ? slot : best)
  const lowestPass = Math.min(...open.map(slot => passOf(slot, snapshot)))
  const passCandidates = open.filter(slot => passOf(slot, snapshot) === lowestPass)
  if (needed !== undefined) {
    return passCandidates.reduce((best, slot) =>
      effectiveCapacity(slot) < effectiveCapacity(best) ? slot : best,
    )
  }
  return passCandidates[0]
}

export function orderedCandidates(
  slots: readonly ModelSlot[],
  snapshot: CapacitySnapshot,
  availability: ModelAvailability = {},
  options: { now?: number; neededContext?: number; preferProvider?: string; includeLastResort?: boolean } = {},
): ModelSlot[] {
  const first = pickSlot(slots, snapshot, availability, options)
  if (!first) return []
  const { primary, lastResort } = routingSlots(slots, snapshot, availability, options.now)
  const group = primary.length ? primary : options.includeLastResort ? lastResort : []
  const rest = group.filter(slot => slot.index !== first.index)
  rest.sort((a, b) => {
    const aFits = options.neededContext === undefined || effectiveCapacity(a) >= options.neededContext
    const bFits = options.neededContext === undefined || effectiveCapacity(b) >= options.neededContext
    return Number(bFits) - Number(aFits) ||
      loadOf(snapshot, a.index) - loadOf(snapshot, b.index) ||
      a.index - b.index
  })
  return [first, ...rest]
}
