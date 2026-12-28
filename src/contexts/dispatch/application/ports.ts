import type { ModelSlot } from "../../model-capacity/domain/slot.ts"
import type { CapacityClaim } from "../../model-capacity/domain/state.ts"
import type { Worker, WorkerReference, WorkerHandoff } from "../../worker-lifecycle/domain/worker.ts"
import type {
  DispatchAttemptRecord,
  DispatchReconciliation,
  DispatchRequest,
  DispatchStartResult,
} from "../domain/dispatch.ts"

export interface DispatchRepository {
  findAttempt(attemptId: string): Promise<DispatchAttemptRecord | undefined>
  saveAttempt(attempt: DispatchAttemptRecord): Promise<void>
}
export interface DispatchCapacity {
  candidates(request: { neededContext?: number; preferProvider?: string }): Promise<{
    candidates: ModelSlot[]
    reason?: string
  }>
  claim(input: { id: string; slotIndex: number; ownerSession: string; workerSession?: string; model?: string }): Promise<{
    acquired: boolean; claim?: CapacityClaim; reason?: string
  }>
  restoreClaim(input: { id: string; slotIndex: number; ownerSession: string; workerSession?: string; model?: string }): Promise<{ acquired: boolean; claim?: CapacityClaim; reason?: string }>
  bindWorkerSession(claimId: string, workerSession: string): Promise<boolean>
  release(claimId: string): Promise<boolean>
  recordFailure(input: { model: string; kind: import("../../model-capacity/domain/quota.ts").ModelFailureKind; reason: string; retryAfterMs?: number }): Promise<unknown>
}
export interface DispatchWorkerLifecycle {
  register(input: {
    id: string; targetId: string; reference: WorkerReference; agent: string; actualModel: string
    role: "delegated"; capacityClaimId: string; capacitySlotIndex: number; handoff?: WorkerHandoff
  }): Promise<Worker>
  findBySession(sessionHandle: string): Promise<Worker | undefined>
  resumeReference(workerId: string): Promise<WorkerReference>
  markResumed(workerId: string): Promise<Worker>
  transition(workerId: string, status: import("../../worker-lifecycle/domain/worker.ts").WorkerStatus, reason?: string): Promise<Worker>
  progress(workerId: string, meaningful?: boolean): Promise<Worker>
  setActualModel(workerId: string, model: string): Promise<Worker>
  recordFailure(observation: { workerId: string; targetId: string; actualModel: string; cause: import("../../worker-lifecycle/domain/failure-recurrence.ts").FailureCause; occurredAt: number }): Promise<unknown>
}
export interface DispatchRuntime {
  start(input: { request: DispatchRequest; slot: ModelSlot; attemptId: string }): Promise<DispatchStartResult>
  reconcile(attempt: DispatchAttemptRecord): Promise<DispatchReconciliation>
  resume(input: { request: DispatchRequest; worker: Worker }): Promise<DispatchStartResult>
}
