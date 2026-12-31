import { selectPrimaryPool, type PrimaryPoolPolicy } from "../domain/pool-selection.ts"
import { scoreDiscoveredModels, type DiscoveredPoolModel } from "../domain/pool-scoring.ts"
import type { OperationalStatistics } from "../domain/operational-statistics.ts"
import type { ModelSlot } from "../domain/slot.ts"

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
  snapshot(): Promise<{ slots: ModelSlot[] }>
  replaceSlots(slots: ModelSlot[]): Promise<unknown>
}

export function createPrimaryPoolRefresher(options: {
  catalogue: PoolCatalogueReader
  statistics: PoolStatisticsReader
  policy: PoolPolicyReader
  slots: PoolSlotWriter
}) {
  return {
    async refresh() {
      const catalogue = await options.catalogue.discover()
      if (!catalogue.authoritative) {
        return { applied: false, reason: catalogue.reason ?? "Provider catalogue was not authoritative.", selected: 0 }
      }
      const statistics = await options.statistics.snapshot()
      const policy = await options.policy.read()
      // Ordinary pool slots must be demonstrably free. Paid capacity stays in the explicit last-resort path.
      const freeModels = catalogue.models.filter(model => model.costInput === 0 && model.costOutput === 0)
      const candidates = scoreDiscoveredModels(freeModels, statistics)
      const selected = selectPrimaryPool(candidates, policy)
      if (!selected.length) {
        return { applied: false, reason: "No eligible provider models were found; retaining the previous healthy pool.", selected: 0 }
      }

      // Keep slot identity stable across refreshes and never discard standby or paid reserve entries.
      const current = await options.slots.snapshot()
      const protectedSlots = current.slots.filter(slot => slot.standby || slot.lastResort)
      const protectedModels = new Set(protectedSlots.map(slot => slot.model))
      const existingByModel = new Map(current.slots
        .filter(slot => !slot.standby && !slot.lastResort)
        .map(slot => [slot.model, slot]))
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
        models: replacement.map(slot => slot.model),
        scoreRange: selectedScores.length ? {
          minimum: Math.min(...selectedScores.map(candidate => candidate.score)),
          maximum: Math.max(...selectedScores.map(candidate => candidate.score)),
        } : undefined,
      }
    },
  }
}
