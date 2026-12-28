import type { Worker, WorkerReference } from "../domain/worker.ts"
import type { ActionObservation } from "../domain/action.ts"
import type { ActionRecurrence, ActionDetectorSnapshot } from "../domain/action-recurrence.ts"
import type { FailureObservation, FailureDecision, FailurePolicySnapshot } from "../domain/failure-recurrence.ts"

export type WorkerActionRecord = { workerId: string; callId: string; signature: string; occurredAt: number; recurrence?: ActionRecurrence }
export type WorkerFailureRecord = { observation: FailureObservation; decision: FailureDecision }

export interface WorkerRepository {
  find(workerId: string): Promise<Worker | undefined>
  findBySession(sessionHandle: string): Promise<Worker | undefined>
  list(): Promise<Worker[]>
  create(worker: Worker): Promise<void>
  save(worker: Worker): Promise<void>
  recordAction(workerId: string, action: ActionObservation, signature: string, recurrence?: ActionRecurrence): Promise<void>
  recordFailure(observation: FailureObservation, decision: FailureDecision): Promise<void>
  recordRecurrenceStop(workerId: string, reference: WorkerReference, recurrence: ActionRecurrence, stopped: boolean, now: number, detail?: string): Promise<void>
  recordStop(workerId: string, stopped: boolean, now: number, reason: string): Promise<void>
  loadPolicySnapshots(): Promise<{ actions?: ActionDetectorSnapshot; failures?: FailurePolicySnapshot }>
  savePolicySnapshots(snapshots: { actions: ActionDetectorSnapshot; failures: FailurePolicySnapshot }): Promise<void>
}

export interface RuntimeWorkerControl {
  stop(reference: WorkerReference): Promise<{ stopped: boolean; detail?: string }>
}
