import type { FailureObservation, FailureRecurrencePolicy } from "../domain/failure-recurrence.ts"
import type { WorkerRepository } from "./ports.ts"

export function createRecordFailure(deps: {
  policy: FailureRecurrencePolicy
  workers: WorkerRepository
  persistSnapshot: () => Promise<void>
  releaseCapacity: (workerId: string) => Promise<void>
}) {
  return async (observation: FailureObservation) => {
    const decision = deps.policy.record(observation)
    await deps.workers.recordFailure(observation, decision)
    await deps.persistSnapshot()
    await deps.releaseCapacity(observation.workerId)
    return decision
  }
}
