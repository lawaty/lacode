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
    let snapshotError: unknown
    try { await deps.persistSnapshot() } catch (error) { snapshotError = error }
    await deps.releaseCapacity(observation.workerId)
    if (snapshotError) throw snapshotError
    return decision
  }
}
