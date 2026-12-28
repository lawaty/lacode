export type WorkerReference = {
  runtime: string
  sessionHandle: string
  taskHandle?: string
}
export type WorkerRole = "root" | "delegated"
export type WorkerHandoff = {
  attemptId: string
  description: string
  parentAgent: string
  parentVariant?: string
  notifyOnCompletion: boolean
}
export type WorkerStatus =
  | "idle" | "starting" | "running" | "handed-off" | "waiting" | "stopping"
  | "stopped" | "completed" | "failed" | "unknown"
export type Worker = {
  id: string
  targetId: string
  role: WorkerRole
  reference: WorkerReference
  agent: string
  actualModel: string
  status: WorkerStatus
  createdAt: number
  runStartedAt: number
  updatedAt: number
  lastActivityAt: number
  lastProgressAt?: number
  terminalReason?: string
  capacityClaimId?: string
  capacitySlotIndex?: number
  capacityModel?: string
  handoff?: WorkerHandoff
  parentNotifiedAt?: number
  parentNotificationAttemptedAt?: number
  activeToolCalls: string[]
  lastFailureCause?: string
  stopAttempts?: number
  stopRequestedAt?: number
}
export type WorkerTransition = { worker: Worker; previous: WorkerStatus; next: WorkerStatus }

const transitions: Record<WorkerStatus, readonly WorkerStatus[]> = {
  idle: ["running", "waiting", "stopping", "stopped", "completed", "failed", "unknown"],
  starting: ["running", "idle", "waiting", "stopping", "stopped", "failed", "unknown"],
  running: ["idle", "handed-off", "waiting", "stopping", "stopped", "completed", "failed", "unknown"],
  "handed-off": ["running", "idle", "waiting", "stopping", "stopped", "completed", "failed", "unknown"],
  waiting: ["running", "idle", "stopping", "stopped", "completed", "failed", "unknown"],
  stopping: ["stopped", "completed", "failed", "unknown"],
  stopped: ["starting", "running", "idle", "waiting", "completed", "failed", "unknown"],
  completed: [],
  failed: [],
  unknown: ["starting", "running", "idle", "waiting", "stopping", "stopped", "completed", "failed"],
}

export type CreateWorkerInput = {
  id: string
  targetId: string
  role?: WorkerRole
  reference: WorkerReference
  agent: string
  actualModel?: string
  capacityClaimId?: string
  capacitySlotIndex?: number
  capacityModel?: string
  handoff?: WorkerHandoff
  now: number
}

export function createWorker(input: CreateWorkerInput): Worker {
  if (!input.id.trim() || !input.targetId.trim()) throw new Error("Worker and target IDs are required")
  if (!input.reference.runtime.trim() || !input.reference.sessionHandle.trim()) throw new Error("Worker runtime reference is incomplete")
  if (!Number.isFinite(input.now) || input.now < 0) throw new Error("Worker timestamp must be a non-negative finite number")
  return {
    id: input.id,
    targetId: input.targetId,
    role: input.role ?? "delegated",
    reference: { ...input.reference },
    agent: input.agent,
    actualModel: input.actualModel || "unknown",
    status: (input.role ?? "delegated") === "root" ? "idle" : "starting",
    activeToolCalls: [],
    createdAt: input.now,
    runStartedAt: input.now,
    updatedAt: input.now,
    lastActivityAt: input.now,
    ...(input.capacityClaimId ? { capacityClaimId: input.capacityClaimId } : {}),
    ...(input.capacitySlotIndex === undefined ? {} : { capacitySlotIndex: input.capacitySlotIndex }),
    ...(input.capacityModel ? { capacityModel: input.capacityModel } : {}),
    ...(input.handoff ? { handoff: input.handoff } : {}),
  }
}

export function transitionWorker(worker: Worker, next: WorkerStatus, now: number, reason?: string): WorkerTransition {
  if (!Number.isFinite(now) || now < worker.updatedAt) throw new Error("Worker transitions require monotonic timestamps")
  if (worker.status !== next && !transitions[worker.status].includes(next)) {
    throw new Error(`Invalid worker transition: ${worker.status} -> ${next}`)
  }
  const updated: Worker = {
    ...worker,
    status: next,
    ...(next === "running" && worker.status !== "running" ? { runStartedAt: now } : {}),
    updatedAt: now,
    lastActivityAt: now,
    ...(reason ? { terminalReason: reason } : next === "running" || next === "starting" ? { terminalReason: undefined } : {}),

  }
  return { worker: updated, previous: worker.status, next }
}

export function recordWorkerActivity(worker: Worker, now: number, meaningfulProgress = false): Worker {
  if (!Number.isFinite(now) || now < worker.updatedAt) throw new Error("Worker activity requires monotonic timestamps")
  if (["completed", "failed"].includes(worker.status)) return worker
  return {
    ...worker,
    updatedAt: now,
    lastActivityAt: now,
    ...(meaningfulProgress ? { lastProgressAt: now } : {}),
  }
}

export function isTerminal(worker: Worker): boolean {
  return worker.status === "stopped" || worker.status === "completed" || worker.status === "failed"
}

export function assertResumable(worker: Worker): WorkerReference {
  if (!worker.reference.runtime || !worker.reference.sessionHandle) throw new Error("Worker has no resumable runtime reference")
  if (worker.status === "completed" || worker.status === "failed") throw new Error("Terminal worker cannot be resumed")
  return { ...worker.reference }
}
