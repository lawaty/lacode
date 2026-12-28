import type { ActionObservation } from "../domain/action.ts"
import type { ActionRecurrenceDetector } from "../domain/action-recurrence.ts"
import type { WorkerRepository, RuntimeWorkerControl } from "./ports.ts"

/** Persist every completed observation; a recurrence trip stops this worker only. */
export function createObserveAction(deps: { detector: ActionRecurrenceDetector; workers: WorkerRepository; runtime: RuntimeWorkerControl }) {
  return async (action: ActionObservation) => {
    const recurrence = deps.detector.observe(action)
    await deps.workers.recordAction(action.workerId, action, recurrence)
    if (!recurrence) return { kind: "continue" as const }
    const worker = await deps.workers.find(action.workerId)
    if (!worker) return { kind: "trip" as const, stopped: false, detail: "Worker reference unavailable; stop requires reconciliation." }
    try {
      const result = await deps.runtime.stop(worker.reference)
      await deps.workers.recordRecurrenceStop(worker.id, worker.reference, recurrence, result.stopped, result.detail)
      return { kind: "trip" as const, stopped: result.stopped, recurrence, detail: result.detail }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      await deps.workers.recordRecurrenceStop(worker.id, worker.reference, recurrence, false, detail)
      return { kind: "trip" as const, stopped: false, recurrence, detail }
    }
  }
}
