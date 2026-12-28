import { ActionRecurrenceDetector, type ActionRecurrencePolicy } from "../domain/action-recurrence.ts"
import type { ActionObservation } from "../domain/action.ts"
import { FailureRecurrencePolicy, type FailureObservation } from "../domain/failure-recurrence.ts"
import { createObserveAction } from "./observe-action.ts"
import { createRecordFailure } from "./record-failure.ts"
import type { RuntimeWorkerControl, WorkerRepository } from "./ports.ts"

export async function createWorkerLifecycle(options: {
  workers: WorkerRepository
  runtime: RuntimeWorkerControl
  now?: () => number
  actionPolicy?: ActionRecurrencePolicy
  failureBlockAt?: number
}) {
  const now = options.now ?? Date.now
  const actions = new ActionRecurrenceDetector(options.actionPolicy)
  const failures = new FailureRecurrencePolicy(options.failureBlockAt)
  const saved = await options.workers.loadPolicySnapshots()
  if (saved.actions) actions.restore(saved.actions)
  if (saved.failures) failures.restore(saved.failures)
  const persistSnapshot = () => options.workers.savePolicySnapshots({ actions: actions.snapshot(), failures: failures.snapshot() })
  const observeAction = createObserveAction({ detector: actions, workers: options.workers, runtime: options.runtime, now, persistSnapshot })
  const recordFailure = createRecordFailure({ policy: failures, workers: options.workers, persistSnapshot })
  return {
    observeAction,
    recordFailure,
    recordSuccessfulProgress: async (targetId: string, model: string) => {
      failures.recordSuccessfulProgress(targetId, model)
      await persistSnapshot()
    },
    observeFailure: (event: FailureObservation) => recordFailure(event),
    observe: (event: ActionObservation) => observeAction(event),
    snapshot: () => ({ actions: actions.snapshot(), failures: failures.snapshot() }),
  }
}
