import type { Worker, WorkerReference } from "../domain/worker.ts"
import type { ActionObservation } from "../domain/action.ts"
import type { ActionRecurrence } from "../domain/action-recurrence.ts"
import type { FailureObservation, FailureDecision } from "../domain/failure-recurrence.ts"

export interface WorkerRepository {
  find(workerId: string): Promise<Worker | undefined>
  recordAction(workerId: string, action: ActionObservation, recurrence?: ActionRecurrence): Promise<void>
  recordFailure(observation: FailureObservation, decision: FailureDecision): Promise<void>
  recordRecurrenceStop(workerId: string, reference: WorkerReference, recurrence: ActionRecurrence, stopped: boolean, detail?: string): Promise<void>
}

export interface RuntimeWorkerControl {
  stop(reference: WorkerReference): Promise<{ stopped: boolean; detail?: string }>
}
