import { evaluatePaidReserve, normalizePaidReserve, paidCostCents, type PaidAssistantUsage } from "../domain/paid-reserve.ts"
import { clearCooldownAfterAuthoritativeSuccess, emptyQuotaState, recordModelFailure, type ModelFailureKind } from "../domain/quota.ts"
import { orderedCandidates, quotaBucket, routingSlots, type ModelAvailability } from "../domain/routing.ts"
import { activeClaims, currentPaidSpend, type CapacityClaim, type ModelCapacityState } from "../domain/state.ts"
import type { ModelSlot } from "../domain/slot.ts"
import type { ModelCapacityAvailability, ModelCapacityRepository } from "./ports.ts"
import { projectModelPoolStatus } from "../domain/pool-status.ts"

export async function createModelCapacity(options: {
  repository: ModelCapacityRepository
  availability?: ModelCapacityAvailability
  paidReserve?: unknown
  now?: () => number
  processId?: string
  claimTtlMs?: number
}) {
  const now = options.now ?? Date.now
  const processId = options.processId ?? "opencode"
  let paidPolicy = normalizePaidReserve(options.paidReserve)
  const availability = async (): Promise<ModelAvailability> => options.availability ? options.availability() : {}

  async function prune(state: ModelCapacityState, timestamp: number) {
    state.paidSpendEvents ??= []
    state.paidSpendEvents = state.paidSpendEvents.filter(event => event.at > timestamp - 60 * 60_000 && event.at <= timestamp)
    const active = activeClaims(state, timestamp, options.claimTtlMs)
    const activeIds = new Set(active.map(claim => claim.id))
    const expiredPaid = state.claims.filter(claim => !activeIds.has(claim.id) && claim.lastResort)
    if (expiredPaid.length) {
      const fallbackCharge = expiredPaid.reduce((total, claim) => total + (claim.paidAllowanceCents ?? paidPolicy.centsPerSlotPerHour), 0)
      state.paidSpendEvents.push({ at: timestamp, cents: fallbackCharge })
    }
    state.paidSpend = currentPaidSpend(state, timestamp)
    state.claims = active
  }

  async function snapshot() {
    return options.repository.transact(async state => {
      const timestamp = now()
      await prune(state, timestamp)
      state.paidSpend = currentPaidSpend(state, timestamp)
      return structuredClone(state)
    })
  }

  async function status() {\n    const timestamp = now()\n    const available = await availability()\n    const state = await options.repository.transact(async current => {\n      await prune(current, timestamp)\n      return structuredClone(current)\n    })\n    return projectModelPoolStatus({ state, availability: available, now: timestamp })\n  }\n\n  async function candidates(request: {
    neededContext?: number
    preferProvider?: string
  } = {}) {
    const timestamp = now()
    const available = await availability()
    return options.repository.transact(async state => {
      await prune(state, timestamp)
      const claims = state.claims
      const cooldowns = new Map(Object.entries(state.quota.cooldowns))
      const view = { claims, cooldowns }
      const ordinary = orderedCandidates(state.slots, view, { ...available, quarantined: new Set(state.quota.quarantined), quarantinedSlots: new Set(state.quota.quarantinedSlots ?? []) }, {
        now: timestamp, neededContext: request.neededContext, preferProvider: request.preferProvider,
      })
      if (ordinary.length) return { candidates: ordinary, paidReserve: undefined, reason: undefined }
      const paidSlots = state.slots.filter(slot => slot.lastResort)
      if (!paidSlots.length) return { candidates: [], paidReserve: undefined, reason: "No ordinary or standby model is routable and no paid last-resort slots are configured." }
      const paidClaims = state.claims.filter(claim => claim.lastResort).length
      const decision = evaluatePaidReserve({
        policy: paidPolicy,
        paidSlotCount: paidSlots.length,
        spentCents: currentPaidSpend(state, timestamp).cents,
        inFlightPaidClaims: paidClaims,
        ordinaryCapacityAvailable: routingSlots(state.slots, view, { ...available, quarantined: new Set(state.quota.quarantined), quarantinedSlots: new Set(state.quota.quarantinedSlots ?? []) }, timestamp).primary.length > 0,
      })
      if (!decision.allowed) return { candidates: [], paidReserve: decision, reason: decision.reason }
      const reserve = orderedCandidates(state.slots, view, { ...available, quarantined: new Set(state.quota.quarantined), quarantinedSlots: new Set(state.quota.quarantinedSlots ?? []) }, {
        now: timestamp, neededContext: request.neededContext, preferProvider: request.preferProvider, includeLastResort: true,
      })
      return { candidates: reserve, paidReserve: decision, reason: reserve.length ? undefined : "No paid last-resort model is currently available." }
    })
  }

  async function claim(input: {
    id: string
    slotIndex: number
    ownerSession: string
    workerSession?: string
    model?: string
  }): Promise<{ acquired: boolean; claim?: CapacityClaim; reason?: string }> {
    const timestamp = now()
    const available = await availability()
    return options.repository.transact(async state => {
      await prune(state, timestamp)
      const existing = state.claims.find(item => item.id === input.id)
      if (existing) {
        const matches = existing.slotIndex === input.slotIndex && existing.ownerSession === input.ownerSession &&
          (!input.model || existing.model === input.model) &&
          (!input.workerSession || !existing.workerSession || existing.workerSession === input.workerSession)
        if (matches) {
          existing.heartbeatAt = timestamp
          if (input.workerSession) existing.workerSession = input.workerSession
        }
        return { acquired: matches, claim: existing, reason: matches ? undefined : "Claim ID already belongs to another owner, worker, or slot." }
      }
      const slot = state.slots.find(item => item.index === input.slotIndex)
      if (!slot) return { acquired: false, reason: "Selected model slot no longer exists." }
      if (input.model && slot.model !== input.model) return { acquired: false, reason: "Selected model slot changed after candidate selection." }
      const view = { claims: state.claims, cooldowns: new Map(Object.entries(state.quota.cooldowns)) }
      const routes = routingSlots(state.slots, view, { ...available, quarantined: new Set(state.quota.quarantined), quarantinedSlots: new Set(state.quota.quarantinedSlots ?? []) }, timestamp)
      const candidates = slot.lastResort ? routes.lastResort : routes.primary
      const currentlyRoutable = slot.lastResort
        ? routes.primary.length === 0 && candidates.some(candidate => candidate.index === slot.index)
        : candidates.some(candidate => candidate.index === slot.index)
      if (!currentlyRoutable) return { acquired: false, reason: "Selected model slot is no longer routable." }
      const slotLoad = state.claims.filter(claim => claim.slotIndex === slot.index).length
      const hasOpenCapacity = candidates.some(candidate =>
        state.claims.filter(claim => claim.slotIndex === candidate.index).length < (candidate.ceiling ?? candidate.weight),
      )
      if (hasOpenCapacity && slotLoad >= (slot.ceiling ?? slot.weight)) {
        return { acquired: false, reason: "Selected model slot reached its weighted capacity ceiling." }
      }
      if (slot.lastResort) {
        const ordinaryAvailable = routes.primary.length > 0
        const paidClaims = state.claims.filter(item => item.lastResort).length
        const decision = evaluatePaidReserve({
          policy: paidPolicy,
          paidSlotCount: state.slots.filter(item => item.lastResort).length,
          spentCents: currentPaidSpend(state, timestamp).cents,
          inFlightPaidClaims: paidClaims,
          ordinaryCapacityAvailable: ordinaryAvailable,
        })
        if (!decision.allowed) return { acquired: false, reason: decision.reason }
      }
      const record: CapacityClaim = {
        id: input.id,
        slotIndex: slot.index,
        model: slot.model,
        quotaBucket: quotaBucket(slot),
        ownerSession: input.ownerSession,
        ...(input.workerSession ? { workerSession: input.workerSession } : {}),
        acquiredAt: timestamp,
        heartbeatAt: timestamp,
        processId,
        lastResort: slot.lastResort === true,
        ...(slot.lastResort ? { paidAllowanceCents: paidPolicy.centsPerSlotPerHour } : {}),
      }
      state.claims.push(record)
      return { acquired: true, claim: record }
    })
  }

  async function restoreClaim(input: {
    id: string
    slotIndex: number
    ownerSession: string
    workerSession?: string
    model?: string
  }): Promise<{ acquired: boolean; claim?: CapacityClaim; reason?: string }> {
    const timestamp = now()
    return options.repository.transact(async state => {
      const existing = state.claims.find(item => item.id === input.id)
      if (existing) {
        const matches = existing.slotIndex === input.slotIndex && existing.ownerSession === input.ownerSession &&
          (!input.model || existing.model === input.model) &&
          (!input.workerSession || !existing.workerSession || existing.workerSession === input.workerSession)
        if (matches) {
          existing.heartbeatAt = timestamp
          if (input.workerSession) existing.workerSession = input.workerSession
        }
        return { acquired: matches, claim: existing, reason: matches ? undefined : "Existing claim identity conflicts with the worker being reconciled." }
      }
      await prune(state, timestamp)
      const slot = state.slots.find(item => item.index === input.slotIndex)
      if (!slot) return { acquired: false, reason: "The worker's original model slot no longer exists." }
      if (input.model && slot.model !== input.model) return { acquired: false, reason: "The worker's original model slot now refers to a different model." }
      const claim: CapacityClaim = {
        id: input.id,
        slotIndex: slot.index,
        model: slot.model,
        quotaBucket: quotaBucket(slot),
        ownerSession: input.ownerSession,
        ...(input.workerSession ? { workerSession: input.workerSession } : {}),
        acquiredAt: timestamp,
        heartbeatAt: timestamp,
        processId,
        lastResort: slot.lastResort === true,
        ...(slot.lastResort ? { paidAllowanceCents: paidPolicy.centsPerSlotPerHour } : {}),
      }
      state.claims.push(claim)
      return { acquired: true, claim }
    })
  }

  async function releaseWithUsage(claimId: string, usage?: PaidAssistantUsage): Promise<{ released: boolean; chargedCents?: number }> {
    return options.repository.transact(state => {
      const claim = state.claims.find(item => item.id === claimId)
      if (!claim) return { released: false }
      state.paidUsage ??= {}
      state.paidSpendEvents ??= []
      let chargedCents: number | undefined
      if (claim.lastResort) {
        const slot = state.slots.find(item => item.index === claim.slotIndex && item.model === claim.model)
        const usageKey = claim.workerSession ?? claim.id
        const previousUsage = state.paidUsage[usageKey] ?? { inputTokens: 0, outputTokens: 0, updatedAt: 0 }
        const modelUsage = usage?.byModel?.[claim.model]
        const singleModelUsage = usage && (
          usage.models.length === 0 || (usage.models.length === 1 && usage.models[0] === claim.model)
        ) ? usage : undefined
        const attributedUsage = modelUsage ?? singleModelUsage
        const totalInput = attributedUsage?.input ?? previousUsage.inputTokens
        const totalOutput = attributedUsage?.output ?? previousUsage.outputTokens
        if (usage) {
          state.paidUsage[usageKey] = {
            inputTokens: Math.max(previousUsage.inputTokens, totalInput),
            outputTokens: Math.max(previousUsage.outputTokens, totalOutput),
            updatedAt: now(),
          }
          const ledgerEntries = Object.entries(state.paidUsage)
          if (ledgerEntries.length > 2000) {
            ledgerEntries.sort((a, b) => a[1].updatedAt - b[1].updatedAt)
            for (const [key] of ledgerEntries.slice(0, ledgerEntries.length - 2000)) delete state.paidUsage[key]
          }
        }
        const attributedDeltaInput = Math.max(0, totalInput - previousUsage.inputTokens)
        const attributedDeltaOutput = Math.max(0, totalOutput - previousUsage.outputTokens)
        const hasPreviousUsage = previousUsage.inputTokens > 0 || previousUsage.outputTokens > 0
        const cost = slot && attributedUsage && slot.paidInput !== undefined && slot.paidOutput !== undefined
          ? (attributedDeltaInput > 0 || attributedDeltaOutput > 0 || hasPreviousUsage
            ? paidCostCents({
                inputTokens: attributedDeltaInput, outputTokens: attributedDeltaOutput,
                inputPrice: slot.paidInput, outputPrice: slot.paidOutput,
              })
            : undefined)
          : undefined
        chargedCents = cost ?? (claim.paidAllowanceCents ?? paidPolicy.centsPerSlotPerHour)
        const timestamp = now()
        state.paidSpendEvents ??= []
        state.paidSpendEvents = state.paidSpendEvents.filter(event => event.at > timestamp - 60 * 60_000 && event.at <= timestamp)
        state.paidSpendEvents.push({ at: timestamp, cents: chargedCents })
        state.paidSpend = currentPaidSpend(state, timestamp)
      }
      state.claims = state.claims.filter(item => item.id !== claimId)
      return { released: true, ...(chargedCents === undefined ? {} : { chargedCents }) }
    })
  }

  async function release(claimId: string): Promise<boolean> {
    return (await releaseWithUsage(claimId)).released
  }

  async function bindWorkerSession(claimId: string, workerSession: string): Promise<boolean> {
    return options.repository.transact(state => {
      const claim = state.claims.find(item => item.id === claimId)
      if (!claim || (claim.workerSession && claim.workerSession !== workerSession)) return false
      claim.workerSession = workerSession
      claim.heartbeatAt = now()
      return true
    })
  }

  async function heartbeat(claimId: string, timestamp = now()): Promise<boolean> {
    return options.repository.transact(state => {
      const claim = state.claims.find(item => item.id === claimId)
      if (!claim) return false
      claim.heartbeatAt = Math.max(claim.heartbeatAt, timestamp)
      return true
    })
  }

  async function recordFailure(input: { model: string; slotIndex?: number; kind: ModelFailureKind; reason: string; retryAfterMs?: number }) {
    return options.repository.transact(state => {
      const result = recordModelFailure(state.slots, state.quota ?? emptyQuotaState(), { ...input, now: now() })
      state.quota = result.state
      return result.decision
    })
  }

  async function authoritativeSuccess(model: string, slotIndex?: number) {
    return options.repository.transact(state => {
      state.quota = clearCooldownAfterAuthoritativeSuccess(state.slots, state.quota ?? emptyQuotaState(), model, slotIndex)
    })
  }

  async function recordPaidUsage(cents: number) {
    if (!Number.isFinite(cents) || cents < 0) throw new Error("Paid usage must be a non-negative amount in cents")
    return options.repository.transact(async state => {
      const timestamp = now()
      await prune(state, timestamp)
      state.paidSpendEvents ??= []
      state.paidSpendEvents.push({ at: timestamp, cents })
      state.paidSpend = currentPaidSpend(state, timestamp)
      return { ...state.paidSpend }
    })
  }

  async function updatePaidReserve(value: unknown) {
    paidPolicy = normalizePaidReserve(value)
  }

  async function replaceSlots(slots: ModelSlot[]) {
    return options.repository.transact(async state => {
      await prune(state, now())
      const claimed = state.claims
      for (const claim of claimed) {
        const previous = state.slots.find(slot => slot.index === claim.slotIndex && slot.model === claim.model)
        const replacement = slots.find(slot => slot.index === claim.slotIndex && slot.model === claim.model)
        if (!previous || !replacement || JSON.stringify(previous) !== JSON.stringify(replacement)) {
          throw new Error("Cannot change a model slot while a capacity claim is active")
        }
      }
      state.slots = slots
    })
  }

  return { snapshot, status, candidates, claim, restoreClaim, release, releaseWithUsage, bindWorkerSession, heartbeat, recordFailure, authoritativeSuccess, recordPaidUsage, replaceSlots, updatePaidReserve }
}
