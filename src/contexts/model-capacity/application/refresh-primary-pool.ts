import { selectPrimaryPool, type PrimaryPoolPolicy } from "../domain/pool-selection.ts"
import { scoreDiscoveredModels, type DiscoveredPoolModel } from "../domain/pool-scoring.ts"
import type { OperationalStatistics } from "../domain/operational-statistics.ts"
import type { ModelSlot } from "../domain/slot.ts"
import { slotCooldownKey } from "../domain/routing.ts"

export interface PoolCatalogueReader {
  discover(): Promise<{ authoritative: boolean; models: DiscoveredPoolModel[]; reason?: string }>
}
export interface PoolStatisticsReader {
  snapshot(): Promise<OperationalStatistics>
}
export interface PoolPolicyReader {
  read(): Promise<PrimaryPoolPolicy>
}
export interface PoolSlotWriter {
  snapshot(): Promise<{
    slots: ModelSlot[]
    quota: { cooldowns: Record<string, { until: number }>; quarantinedSlots?: string[] }
  }>
  replaceSlots(slots: ModelSlot[]): Promise<unknown>
}

export function createPrimaryPoolRefresher(options: {
  catalogue: PoolCatalogueReader
  statistics: PoolStatisticsReader
  policy: PoolPolicyReader
  slots: PoolSlotWriter
  now?: () => number
}) {
  const now = options.now ?? Date.now
  return {
    async refresh() {
      const catalogue = await options.catalogue.discover()
      if (!catalogue.authoritative) {
        return { applied: false, reason: catalogue.reason ?? "Provider catalogue was not authoritative.", selected: 0 }
      }
      const statistics = await options.statistics.snapshot()
      const policy = await options.policy.read()
      const current = await options.slots.snapshot()
      const timestamp = now()
      const explicitExclusions = policy.excludedModels ?? new Set<string>()
      const protectedSlots = current.slots.filter(slot => {
        if (explicitExclusions.has(slot.model)) return false
        if (slot.standby || slot.lastResort) return true
        const key = slotCooldownKey(slot)
        const cooling = (current.quota.cooldowns[key]?.until ?? 0) > timestamp
        const quarantined = (current.quota.quarantinedSlots ?? []).includes(key)
        return cooling || quarantined
      })
      const protectedModels = new Set(protectedSlots.map(slot => slot.model))
      const protectedOrdinaryCount = protectedSlots.filter(slot => !slot.standby && !slot.lastResort).length
      // Cooldown/quarantine slots retain their identity until recovery, and
      // consume a pool position rather than silently resetting their evidence.
      const effectivePolicy = {
        ...policy,
        poolSize: Math.max(0, policy.poolSize - protectedOrdinaryCount),
      }
      // Ordinary pool slots must be demonstrably free. Paid capacity stays in the explicit last-resort path.
      const freeModels = catalogue.models.filter(model =>
        model.costInput === 0 && model.costOutput === 0 && !protectedModels.has(model.model),
      )
      const candidates = scoreDiscoveredModels(freeModels, statistics, policy.providerPolicies)
      const selected = selectPrimaryPool(candidates, effectivePolicy)
      if (!selected.length) {
        const excludedCurrent = current.slots.filter(slot => explicitExclusions.has(slot.model))
        if (excludedCurrent.length) {
          const retained = current.slots.filter(slot => !explicitExclusions.has(slot.model))
          await options.slots.replaceSlots(retained)
          return {
            applied: true,
            selected: 0,
            removedExcluded: excludedCurrent.length,
            models: retained.map(slot => slot.model),
          }
        }
        return { applied: false, reason: "No eligible unprotected provider models were found; retaining the previous pool.", selected: 0 }
      }

      // Keep slot identity stable across refreshes and never discard standby or paid reserve entries.
      const existingByModel = new Map<string, ModelSlot>(current.slots
        .filter(slot => !slot.standby && !slot.lastResort)
        .map(slot => [slot.model, slot] as const))
      const usedIndices = new Set(protectedSlots.map(slot => slot.index))
      let nextIndex = Math.max(0, ...current.slots.map(slot => slot.index))
      const generated = selected.filter(slot => !protectedModels.has(slot.model)).map(slot => {
        const existing = existingByModel.get(slot.model)
        let index = existing?.index
        if (index === undefined || usedIndices.has(index)) {
          do { index = ++nextIndex } while (usedIndices.has(index))
        }
        usedIndices.add(index)
        return { ...slot, index }
      })
      const replacement = [...generated, ...protectedSlots]
      await options.slots.replaceSlots(replacement)
      const selectedScores = candidates.filter(candidate => generated.some(slot => slot.model === candidate.model))
      return {
        applied: true,
        selected: generated.length,
        preservedStandby: protectedSlots.filter(slot => slot.standby && !slot.lastResort).length,
        preservedLastResort: protectedSlots.filter(slot => slot.lastResort).length,
        preservedCoolingOrQuarantined: protectedOrdinaryCount,
        models: replacement.map(slot => slot.model),
        scoreRange: selectedScores.length ? {
          minimum: Math.min(...selectedScores.map(candidate => candidate.score)),
          maximum: Math.max(...selectedScores.map(candidate => candidate.score)),
        } : undefined,
      }
    },
  }
}
