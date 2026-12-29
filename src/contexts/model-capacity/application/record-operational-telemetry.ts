import {
  emptyOperationalStatistics, recordExecution, recordRateLimit,
  type ExecutionObservation, type OperationalStatistics,
} from "../domain/operational-statistics.ts"
import type { ModelCapacityRepository } from "./ports.ts"

export function createOperationalTelemetry(options: {
  repository: ModelCapacityRepository
  now?: () => number
}) {
  const now = options.now ?? Date.now

  return {
    async recordExecution(observation: Omit<ExecutionObservation, "occurredAt"> & { occurredAt?: number }) {
      return options.repository.transact(state => {
        const result = recordExecution(state.operational ?? emptyOperationalStatistics(), {
          ...observation, occurredAt: observation.occurredAt ?? now(),
        })
        state.operational = result.statistics
        return result.recorded
      })
    },

    async recordRateLimit(input: {
      eventId: string
      model: string
      provider: string
      quotaBucket: string
      occurredAt?: number
    }) {
      return options.repository.transact(state => {
        const result = recordRateLimit(state.operational ?? emptyOperationalStatistics(), {
          ...input, occurredAt: input.occurredAt ?? now(),
        })
        state.operational = result.statistics
        return result.recorded
      })
    },

    async snapshot(): Promise<OperationalStatistics> {
      const state = await options.repository.load()
      return structuredClone(state.operational ?? emptyOperationalStatistics())
    },
  }
}
