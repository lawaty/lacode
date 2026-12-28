import { ActionRecurrenceDetector, type ActionRecurrencePolicy } from "../domain/action-recurrence.ts"
import type { ActionObservation } from "../domain/action.ts"
import { FailureRecurrencePolicy, type FailureObservation } from "../domain/failure-recurrence.ts"
import { createObserveAction } from "./observe-action.ts"
import { createRecordFailure } from "./record-failure.ts"
import { createWorker, recordWorkerActivity, transitionWorker, assertResumable, type Worker, type WorkerReference, type WorkerStatus, type WorkerHandoff } from "../domain/worker.ts"
import type { RuntimeWorkerControl, WorkerRepository } from "./ports.ts"

export async function createWorkerLifecycle(options: {
  workers: WorkerRepository
  runtime: RuntimeWorkerControl
  now?: () => number
  actionPolicy?: ActionRecurrencePolicy
  failureBlockAt?: number
  capacityHeartbeat?: (claimId: string, timestamp: number) => Promise<boolean>
  capacityRelease?: (claimId: string, worker?: Worker) => Promise<boolean>
  capacityReacquire?: (worker: Worker) => Promise<boolean>
  capacityRestore?: (worker: Worker) => Promise<boolean>
}) {
  const now = options.now ?? Date.now
  const actions = new ActionRecurrenceDetector(options.actionPolicy)
  const failures = new FailureRecurrencePolicy(options.failureBlockAt)
  const saved = await options.workers.loadPolicySnapshots()
  if (saved.actions) actions.restore(saved.actions)
  if (saved.failures) failures.restore(saved.failures)
  const persistSnapshot = () => options.workers.savePolicySnapshots({ actions: actions.snapshot(), failures: failures.snapshot() })
  const releaseWorkerCapacity = async (workerId: string) => {
    const worker = await options.workers.find(workerId)
    if (worker?.capacityClaimId) {
      try { await options.capacityRelease?.(worker.capacityClaimId, worker) } catch { /* terminal lifecycle state remains authoritative */ }
    }
  }
  const observeAction = createObserveAction({
    detector: actions, workers: options.workers, runtime: options.runtime, now, persistSnapshot,
    releaseCapacity: releaseWorkerCapacity,
  })
  const recordFailure = createRecordFailure({
    policy: failures, workers: options.workers, persistSnapshot, releaseCapacity: releaseWorkerCapacity,
  })

  async function register(input: {
    id: string; targetId: string; reference: WorkerReference; agent: string; actualModel?: string; role?: "root" | "delegated"; capacityClaimId?: string; capacitySlotIndex?: number; capacityModel?: string; handoff?: WorkerHandoff
  }): Promise<Worker> {
    const existing = await options.workers.findBySession(input.reference.sessionHandle)
    if (existing) {
      const updated = {
        ...existing,
        ...(input.capacityClaimId ? { capacityClaimId: input.capacityClaimId } : {}),
        ...(input.capacitySlotIndex !== undefined ? { capacitySlotIndex: input.capacitySlotIndex } : {}),
        ...(input.capacityModel ? { capacityModel: input.capacityModel } : {}),
        ...(input.handoff ? { handoff: input.handoff, parentNotifiedAt: undefined } : {}),
        ...(input.actualModel && input.actualModel !== "unknown" && existing.actualModel === "unknown" ? { actualModel: input.actualModel } : {}),
        ...(input.agent && input.agent !== "unknown" ? { agent: input.agent } : {}),
        updatedAt: Math.max(now(), existing.updatedAt),
      }
      if (updated.capacityClaimId !== existing.capacityClaimId || updated.capacitySlotIndex !== existing.capacitySlotIndex || updated.capacityModel !== existing.capacityModel || updated.handoff !== existing.handoff || updated.actualModel !== existing.actualModel || updated.agent !== existing.agent) {
        await options.workers.save(updated)
        return updated
      }
      return existing
    }
    const worker = createWorker({ ...input, actualModel: input.actualModel ?? "unknown", now: now() })
    await options.workers.create(worker)
    return worker
  }

  async function progress(workerId: string, meaningful = true): Promise<Worker> {
    const current = await options.workers.find(workerId)
    if (!current) throw new Error(`Unknown worker: ${workerId}`)
    if (current.status !== "starting" && current.status !== "running" && current.status !== "handed-off") return current
    const observed = recordWorkerActivity(current, now(), meaningful)
    const activated = meaningful && observed.status === "starting"
      ? transitionWorker(observed, "running", Math.max(now(), observed.updatedAt)).worker
      : observed
    const updated = meaningful ? { ...activated, lastFailureCause: undefined } : activated
    await options.workers.save(updated)
    if (updated.capacityClaimId) await options.capacityHeartbeat?.(updated.capacityClaimId, now())
    if (meaningful) {
      failures.recordSuccessfulProgress(updated.targetId, updated.actualModel)
      await persistSnapshot()
    }
    return updated
  }

  async function toolStarted(workerId: string, callId: string): Promise<Worker> {
    const current = await options.workers.find(workerId)
    if (!current) throw new Error(`Unknown worker: ${workerId}`)
    if (current.status !== "starting" && current.status !== "running" && current.status !== "handed-off") return current
    const calls = [...new Set([...(current.activeToolCalls ?? []), callId])].slice(-64)
    const updated = { ...recordWorkerActivity(current, now(), false), activeToolCalls: calls }
    await options.workers.save(updated)
    if (updated.capacityClaimId) await options.capacityHeartbeat?.(updated.capacityClaimId, now())
    return updated
  }

  async function toolFinished(workerId: string, callId: string): Promise<Worker> {
    const current = await options.workers.find(workerId)
    if (!current) throw new Error(`Unknown worker: ${workerId}`)
    if (current.status !== "starting" && current.status !== "running" && current.status !== "handed-off") return current
    const calls = (current.activeToolCalls ?? []).filter(id => id !== callId)
    const updated = recordWorkerActivity({ ...current, activeToolCalls: calls }, now(), false)
    await options.workers.save(updated)
    if (updated.capacityClaimId) await options.capacityHeartbeat?.(updated.capacityClaimId, now())
    return updated
  }

  async function activate(workerId: string): Promise<Worker> {
    const current = await options.workers.find(workerId)
    if (!current) throw new Error(`Unknown worker: ${workerId}`)
    if (current.status !== "running" && current.status !== "starting" && current.status !== "idle" &&
      current.status !== "handed-off" && current.status !== "stopped" && current.status !== "unknown") return current
    if (current.status === "unknown" && current.terminalReason?.includes("abort pending")) {
      throw new Error("Worker abort is not confirmed; refusing to reactivate the same session")
    }
    if (current.role === "delegated" && (current.status === "idle" || current.status === "stopped" || current.status === "unknown")) {
      await assertResumeAllowed(current)
    }
    if (current.role === "delegated" && current.capacityClaimId && current.capacitySlotIndex !== undefined) {
      const restored = await options.capacityRestore?.(current)
      if (!restored) throw new Error("Unable to restore the running worker's original model-capacity claim")
    }
    if (current.status === "running") return current
    const transitioned = transitionWorker(current, "running", Math.max(now(), current.updatedAt)).worker
    const updated = current.role === "root" ? { ...transitioned, lastFailureCause: undefined } : transitioned
    await options.workers.save(updated)
    return updated
  }

  async function idle(workerId: string): Promise<Worker> {
    const current = await options.workers.find(workerId)
    if (!current) throw new Error(`Unknown worker: ${workerId}`)
    const canIdle = current.role === "root"
      ? current.status === "running"
      : current.status === "running" || current.status === "starting" || current.status === "handed-off" || current.status === "waiting" ||
        (current.status === "unknown" && current.terminalReason?.includes("Resume start is ambiguous"))
    if (!canIdle) return current
    const transitioned = transitionWorker(current, "idle", Math.max(now(), current.updatedAt), "Execution turn completed; session remains resumable").worker
    const updated = { ...transitioned, activeToolCalls: [] }
    await options.workers.save(updated)
    if (current.role === "delegated") await releaseWorkerCapacity(workerId)
    return updated
  }

  async function resetActionHistory(workerId: string): Promise<void> {
    actions.forget(workerId)
    await persistSnapshot()
  }

  async function clearFailureStreak(targetId: string): Promise<void> {
    failures.clear(targetId)
    await persistSnapshot()
  }

  async function attachTaskHandle(workerId: string, taskHandle: string): Promise<Worker> {
    if (!taskHandle.trim()) throw new Error("Task handle cannot be empty")
    const current = await options.workers.find(workerId)
    if (!current) throw new Error(`Unknown worker: ${workerId}`)
    const updated = {
      ...current,
      reference: { ...current.reference, taskHandle: taskHandle.trim() },
      updatedAt: Math.max(now(), current.updatedAt),
    }
    await options.workers.save(updated)
    return updated
  }

  async function heartbeat(workerId: string): Promise<void> {
    const current = await options.workers.find(workerId)
    if (current?.capacityClaimId) await options.capacityHeartbeat?.(current.capacityClaimId, now())
  }

  async function setActualModel(workerId: string, model: string): Promise<Worker> {
    if (!model.trim()) throw new Error("Actual model cannot be empty")
    const current = await options.workers.find(workerId)
    if (!current) throw new Error(`Unknown worker: ${workerId}`)
    const updated = { ...current, actualModel: model.trim(), updatedAt: Math.max(now(), current.updatedAt) }
    await options.workers.save(updated)
    return updated
  }

  async function transition(workerId: string, status: WorkerStatus, reason?: string): Promise<Worker> {
    const current = await options.workers.find(workerId)
    if (!current) throw new Error(`Unknown worker: ${workerId}`)
    const updated = transitionWorker(current, status, Math.max(now(), current.updatedAt), reason).worker
    await options.workers.save(updated)
    if (status === "completed" || status === "failed") await releaseWorkerCapacity(workerId)
    return updated
  }

  async function stop(workerId: string, reason: string): Promise<{ worker: Worker; stopped: boolean; detail?: string }> {
    const current = await options.workers.find(workerId)
    if (!current) throw new Error(`Unknown worker: ${workerId}`)
    if (current.status === "completed" || current.status === "failed") return { worker: current, stopped: false, detail: "Worker is already terminal." }
    if (current.status === "stopped") return { worker: current, stopped: true, detail: "Worker is already stopped." }
    let result: { stopped: boolean; detail?: string }
    try { result = await options.runtime.stop(current.reference) }
    catch (error) { result = { stopped: false, detail: error instanceof Error ? error.message : String(error) } }
    const persistedReason = result.stopped ? reason : `${reason}; abort pending: ${result.detail ?? "OpenCode did not confirm the abort"}`
    await options.workers.recordStop(workerId, result.stopped, now(), persistedReason)
    if (result.stopped) await releaseWorkerCapacity(workerId)
    const worker = await options.workers.find(workerId)
    if (!worker) throw new Error("Worker disappeared after stop operation")
    return { worker, ...result }
  }

  async function assertResumeAllowed(current: Worker): Promise<void> {
    if (!current.lastFailureCause) return
    const latestDecision = await options.workers.loadPolicySnapshots()
    if (latestDecision.failures) failures.restore(latestDecision.failures)
    const decision = failures.decisionFor(current.targetId, current.actualModel, current.lastFailureCause as FailureObservation["cause"])
    if (decision.kind === "block") throw new Error(decision.reason ?? "Repeated identical failure blocks unchanged resume")
  }

  async function resumeReference(workerId: string): Promise<WorkerReference> {
    const current = await options.workers.find(workerId)
    if (!current) throw new Error(`Unknown worker: ${workerId}`)
    if (current.status !== "stopped" && current.status !== "unknown" && !(current.role === "delegated" && (current.status === "idle" || current.status === "waiting"))) throw new Error(`Worker cannot be resumed from ${current.status}`)
    if (current.status === "unknown" && current.terminalReason?.includes("abort pending")) {
      throw new Error("Worker abort is not confirmed; retry stop or reconcile the same session before resuming")
    }
    if (current.status === "unknown" && current.terminalReason?.includes("Resume start is ambiguous")) {
      throw new Error("The previous resume may already be running. Do not send another prompt; wait for OpenCode to reconcile this same session before retrying.")
    }
    assertResumable(current)
    await assertResumeAllowed(current)
    if (current.capacityClaimId && current.capacitySlotIndex !== undefined) {
      const acquired = await options.capacityReacquire?.(current)
      if (!acquired) throw new Error("No model capacity is available to resume this worker")
    }
    return current.reference
  }

  async function confirmStopped(workerId: string, reason: string): Promise<Worker> {
    const current = await options.workers.find(workerId)
    if (!current) throw new Error(`Unknown worker: ${workerId}`)
    await options.workers.recordStop(workerId, true, now(), reason)
    await releaseWorkerCapacity(workerId)
    const updated = await options.workers.find(workerId)
    if (!updated) throw new Error("Worker disappeared after confirmed stop")
    return updated
  }

  async function markResumed(workerId: string): Promise<Worker> {
    const resumed = await transition(workerId, "running", "Resumed by the owning agent/spawner in the same session")
    const updated = { ...resumed, parentNotifiedAt: undefined, parentNotificationAttemptedAt: undefined }
    await options.workers.save(updated)
    return updated
  }

  async function waitForChild(workerId: string, reason = "Waiting for delegated child work"): Promise<Worker> {
    const current = await options.workers.find(workerId)
    if (!current) throw new Error(`Unknown worker: ${workerId}`)
    if (current.status === "waiting") return current
    const transitioned = transitionWorker(current, "waiting", Math.max(now(), current.updatedAt), reason).worker
    const updated = { ...transitioned, activeToolCalls: [] }
    await options.workers.save(updated)
    await releaseWorkerCapacity(workerId)
    return updated
  }

  async function resumeForChildResult(workerId: string, restoreExistingClaim = false): Promise<Worker> {
    const current = await options.workers.find(workerId)
    if (!current) throw new Error(`Unknown worker: ${workerId}`)
    if (current.status !== "waiting" && !(current.role === "delegated" && current.status === "idle")) return current
    await assertResumeAllowed(current)
    if (current.capacityClaimId && current.capacitySlotIndex !== undefined) {
      const acquired = restoreExistingClaim
        ? await options.capacityRestore?.(current)
        : await options.capacityReacquire?.(current)
      if (!acquired) throw new Error(restoreExistingClaim
        ? "Unable to restore the already-running parent worker's original model-capacity claim"
        : "Unable to reacquire the parent worker's model-capacity claim for child-result delivery")
    }
    return transition(workerId, "running", "Resumed to process a delegated child result")
  }

  async function markParentNotificationAttempt(workerId: string): Promise<Worker> {
    const current = await options.workers.find(workerId)
    if (!current) throw new Error(`Unknown worker: ${workerId}`)
    const updated = { ...current, parentNotificationAttemptedAt: now(), updatedAt: Math.max(now(), current.updatedAt) }
    await options.workers.save(updated)
    return updated
  }

  async function markParentNotified(workerId: string): Promise<Worker> {
    const current = await options.workers.find(workerId)
    if (!current) throw new Error(`Unknown worker: ${workerId}`)
    const updated = {
      ...current, parentNotifiedAt: now(), parentNotificationAttemptedAt: undefined,
      updatedAt: Math.max(now(), current.updatedAt),
    }
    await options.workers.save(updated)
    return updated
  }

  async function terminal(workerId: string, status: "completed" | "failed", reason?: string): Promise<Worker> {
    return transition(workerId, status, reason)
  }

  return {
    register,
    progress,
    toolStarted,
    toolFinished,
    heartbeat,
    activate,
    idle,
    resetActionHistory,
    clearFailureStreak,
    setActualModel,
    attachTaskHandle,
    transition,
    stop,
    resumeReference,
    markResumed,
    confirmStopped,
    markParentNotified,
    markParentNotificationAttempt,
    waitForChild,
    resumeForChildResult,
    findBySession: (sessionHandle: string) => options.workers.findBySession(sessionHandle),
    find: (workerId: string) => options.workers.find(workerId),
    complete: (workerId: string) => terminal(workerId, "completed"),
    fail: (workerId: string, reason: string) => terminal(workerId, "failed", reason),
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
