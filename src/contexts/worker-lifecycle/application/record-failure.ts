import type { FailureObservation, FailureRecurrencePolicy } from "../domain/failure-recurrence.ts"
import type { WorkerRepository } from "./ports.ts"

/** Persist the attributed failure and its retry/resume decision before replying upstream. */
export function createRecordFailure(deps: { policy: FailureRecurrencePolicy; workers: WorkerRepository }) {
  return async (observation: FailureObservation) => {
    const decision = deps.policy.record(observation)
    await deps.workers.recordFailure(observation, decision)
    return decision
  }
}
