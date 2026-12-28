import type { ActionObservation } from "../domain/action.ts"
import type { ActionRecurrenceDetector } from "../domain/action-recurrence.ts"
import type { WorkerRepository, RuntimeWorkerControl } from "./ports.ts"

/** A recurrence trip stops this worker only; it never dispatches a replacement. */
export function createObserveAction(deps: { detector: ActionRecurrenceDetector; workers: WorkerRepository; runtime: RuntimeWorkerControl }) {
  return async (action: ActionObservation) => {
    const recurrence = deps.detector.observe(action)
    let persistenceError: unknown
    try { await deps.workers.recordAction(action.workerId, action, recurrence) } catch (error) { persistenceError = error }
    if (!recurrence) {
      if (persistenceError) throw persistenceError
      return { kind: "continue" as const }
    }
    const worker = await deps.workers.find(action.workerId)
    if (!worker) {
      if (persistenceError) throw persistenceError
      return { kind: "trip" as const, stopped: false, detail: "Worker reference unavailable; stop requires reconciliation." }
    }
    let stopped = false
    let detail: string | undefined
    try {
      const result = await deps.runtime.stop(worker.reference)
      stopped = result.stopped
      detail = result.detail
    } catch (error) {
      detail = error instanceof Error ? error.message : String(error)
    }
    await deps.workers.recordRecurrenceStop(worker.id, worker.reference, recurrence, stopped, detail)
    if (persistenceError) throw persistenceError
    return { kind: "trip" as const, stopped, recurrence, detail }
  }
}
