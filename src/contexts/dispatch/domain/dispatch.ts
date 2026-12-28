import type { ModelFailureKind } from "../../model-capacity/domain/quota.ts"
import type { ModelSlot } from "../../model-capacity/domain/slot.ts"
import type { Worker, WorkerReference } from "../../worker-lifecycle/domain/worker.ts"

export type DispatchRequest = {
  id: string
  parentSessionId: string
  parentMessageId: string
  parentAgent: string
  parentPermission?: Array<{ permission: string; pattern: string; action: "allow" | "ask" | "deny" }>
  parentVariant?: string
  description: string
  prompt: string
  subagentType: string
  neededContext?: number
  preferProvider?: string
  taskId?: string
  background: boolean
}
export type DispatchAttemptStatus = "starting" | "ambiguous" | "started" | "rejected"
export type DispatchAttemptRecord = {
  id: string
  requestId: string
  parentSessionId: string
  slotIndex: number
  model: string
  status: DispatchAttemptStatus
  createdAt: number
  updatedAt: number
  sessionHandle?: string
  taskHandle?: string
  workerId?: string
  reason?: string
  cause?: ModelFailureKind
}
export type WorkerReceipt = {
  workerId: string
  taskId: string
  model: string
  slotIndex: number
  claimId: string
  status: "pending" | "running" | "completed" | "stopped" | "failed"
  background: boolean
  output?: string
}
export type DispatchResult =
  | { kind: "dispatched"; receipt: WorkerReceipt }
  | { kind: "resumed"; receipt: WorkerReceipt }
  | { kind: "unresolved"; attemptId: string; reason: string }
  | { kind: "failed"; reason: string; attempts: Array<{ model: string; reason: string }> }

export type DispatchStartResult =
  | { kind: "rejected"; reason: string; cause: ModelFailureKind; retryable: boolean; retryAfterMs?: number }
  | { kind: "ambiguous"; reason: string }
  | {
      kind: "started"
      reference: WorkerReference
      actualModel: string
      meaningfulProgress: boolean
      output?: string
    }
export type DispatchReconciliation =
  | { kind: "started"; reference: WorkerReference; actualModel: string; meaningfulProgress: boolean; output?: string }
  | { kind: "not-started"; reason: string; cause?: ModelFailureKind }
  | { kind: "unknown"; reason: string }

export type DispatchCandidate = ModelSlot
export type DispatchWorker = Worker
