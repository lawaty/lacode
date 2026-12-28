import { actionSignature } from "../domain/action.ts"
import type { ActionObservation } from "../domain/action.ts"
import type { ActionRecurrenceDetector } from "../domain/action-recurrence.ts"
import type { WorkerRepository, RuntimeWorkerControl } from "./ports.ts"

export function createObserveAction(deps: {
  detector: ActionRecurrenceDetector
  workers: WorkerRepository
  runtime: RuntimeWorkerControl
  now: () => number
  persistSnapshot: () => Promise<void>
  releaseCapacity: (workerId: string) => Promise<void>
}) {
  return async (action: ActionObservation) => {
    const recurrence = deps.detector.observe(action)
    if (!action.completed) return { kind: "continue" as const }
    let persistenceWarning: string | undefined
    try {
      const signature = actionSignature(action)
      await deps.workers.recordAction(action.workerId, action, JSON.stringify(signature), recurrence)
      await deps.persistSnapshot()
    } catch (error) {
      persistenceWarning = error instanceof Error ? error.message : String(error)
    }
    if (!recurrence) {
      if (persistenceWarning) throw new Error(`Unable to persist worker action observation: ${persistenceWarning}`)
      return { kind: "continue" as const }
    }

    const worker = await deps.workers.find(action.workerId)
    if (!worker) {
      return {
        kind: "trip" as const,
        stopped: false,
        recurrence,
        detail: "Worker reference unavailable; stop requires reconciliation.",
        persistenceWarning,
      }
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
    try {
      await deps.workers.recordRecurrenceStop(worker.id, worker.reference, recurrence, stopped, deps.now(), detail)
    } catch (error) {
      const warning = error instanceof Error ? error.message : String(error)
      persistenceWarning = [persistenceWarning, warning].filter(Boolean).join("; ")
    }
    if (stopped) {
      try { await deps.releaseCapacity(worker.id) }
      catch (error) {
        const warning = error instanceof Error ? error.message : String(error)
        persistenceWarning = [persistenceWarning, warning].filter(Boolean).join("; ")
      }
    }
    return { kind: "trip" as const, stopped, recurrence, detail, observedAt: deps.now(), persistenceWarning }
  }
}
