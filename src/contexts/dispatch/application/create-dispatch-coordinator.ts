import type { ModelFailureKind } from "../../model-capacity/domain/quota.ts"
import type { FailureCause } from "../../worker-lifecycle/domain/failure-recurrence.ts"
import type { ModelSlot } from "../../model-capacity/domain/slot.ts"
import type { Worker } from "../../worker-lifecycle/domain/worker.ts"
import type { DispatchCapacity, DispatchRepository, DispatchRuntime, DispatchWorkerLifecycle } from "./ports.ts"
import type { DispatchAttemptRecord, DispatchRequest, DispatchResult, DispatchStartResult, WorkerReceipt } from "../domain/dispatch.ts"

export async function createDispatchCoordinator(options: {
  repository: DispatchRepository
  capacity: DispatchCapacity
  workers: DispatchWorkerLifecycle
  runtime: DispatchRuntime
  now?: () => number
}) {
  const now = options.now ?? Date.now

  function claimId(requestId: string, slotIndex: number) {
    return `lacode:${requestId}:${slotIndex}`
  }

  function lifecycleCause(cause: ModelFailureKind): FailureCause {
    switch (cause) {
      case "rate-limit": return "rate-limit"
      case "quota":
      case "daily-quota": return "quota-exhausted"
      case "timeout": return "timeout"
      case "empty-response": return "empty-response"
      case "unavailable": return "no-capacity"
      case "provider-error":
      case "auth":
      case "model-missing":
      case "context-overflow":
      case "protocol": return "provider-error"
      default: return "unknown"
    }
  }

  function receipt(worker: Worker, slotIndex: number, claim: string, background: boolean, output?: string): WorkerReceipt {
    return {
      workerId: worker.id,
      taskId: worker.reference.sessionHandle,
      model: worker.actualModel,
      slotIndex,
      claimId: claim,
      status: worker.status === "completed" ? "completed"
        : worker.status === "failed" ? "failed"
        : worker.status === "stopped" ? "stopped"
        : worker.status === "running" ? "running" : "pending",
      background,
      ...(output === undefined ? {} : { output }),
    }
  }

  async function attachStarted(
    request: DispatchRequest,
    slot: ModelSlot,
    attempt: DispatchAttemptRecord,
    result: Extract<DispatchStartResult, { kind: "started" }>,
    claim: string,
  ): Promise<DispatchResult | { kind: "retry"; reason: string }> {
    try {
      const restored = await options.capacity.restoreClaim({
        id: claim,
        slotIndex: slot.index,
        ownerSession: request.parentSessionId,
        workerSession: result.reference.sessionHandle,
        model: slot.model,
      })
      if (!restored.acquired) return { kind: "unresolved", attemptId: attempt.id, reason: restored.reason ?? "Unable to restore active capacity claim." }
      const bound = await options.capacity.bindWorkerSession(claim, result.reference.sessionHandle)
      if (!bound) throw new Error("Capacity claim disappeared before worker handoff was recorded")
      let worker = await options.workers.register({
        id: `opencode:${result.reference.sessionHandle}`,
        targetId: request.parentSessionId,
        reference: result.reference,
        agent: request.subagentType,
        actualModel: result.actualModel,
        role: "delegated",
        capacityClaimId: claim,
        capacitySlotIndex: slot.index,
        ...(request.background ? {
          handoff: {
            attemptId: attempt.id,
            description: request.description,
            parentAgent: request.parentAgent,
            ...(request.parentVariant ? { parentVariant: request.parentVariant } : {}),
            notifyOnCompletion: true,
          },
        } : {}),
      })
      if (result.meaningfulProgress && worker.status !== "completed" && worker.status !== "failed") {
        worker = await options.workers.progress(worker.id, true)
      }
      const madeProgress = result.meaningfulProgress ||
        (worker.lastProgressAt !== undefined && worker.lastProgressAt >= worker.runStartedAt)
      const earlyFailure = worker.status === "stopped" && !madeProgress &&
        worker.lastFailureCause !== undefined &&
        worker.lastFailureCause !== "aborted" &&
        worker.lastFailureCause !== "tool-error" &&
        worker.lastFailureCause !== "no-capacity"
      if (earlyFailure) {
        const reason = worker.terminalReason ?? "Worker failed before meaningful progress."
        if (worker.handoff) {
          worker = await options.workers.register({
            id: worker.id,
            targetId: request.parentSessionId,
            reference: result.reference,
            agent: request.subagentType,
            actualModel: result.actualModel,
            role: "delegated",
            capacityClaimId: claim,
            capacitySlotIndex: slot.index,
            handoff: { ...worker.handoff, notifyOnCompletion: false },
          })
        }
        await options.capacity.release(claim)
        await options.repository.saveAttempt({
          ...attempt,
          status: "rejected",
          updatedAt: now(),
          sessionHandle: result.reference.sessionHandle,
          taskHandle: result.reference.taskHandle ?? result.reference.sessionHandle,
          workerId: worker.id,
          reason,
        })
        return { kind: "retry", reason }
      }
      await options.repository.saveAttempt({
        ...attempt,
        status: "started",
        updatedAt: now(),
        sessionHandle: result.reference.sessionHandle,
        taskHandle: result.reference.taskHandle ?? result.reference.sessionHandle,
        workerId: worker.id,
      })
      return { kind: "dispatched", receipt: receipt(worker, slot.index, claim, request.background, result.output) }
    } catch (error) {
      return {
        kind: "unresolved",
        attemptId: attempt.id,
        reason: `Worker started but handoff reconciliation failed: ${error instanceof Error ? error.message : String(error)}`,
      }
    }
  }

  async function reconcileExisting(
    request: DispatchRequest,
    slot: ModelSlot,
    attempt: DispatchAttemptRecord,
  ): Promise<"continue" | DispatchResult> {
    const reconciled = await options.runtime.reconcile(attempt)
    if (reconciled.kind === "unknown") {
      return { kind: "unresolved", attemptId: attempt.id, reason: reconciled.reason }
    }
    const claim = claimId(request.id, slot.index)
    if (reconciled.kind === "started") {
      return attachStarted(request, slot, attempt, reconciled, claim)
    }
    await options.capacity.release(claim)
    await options.repository.saveAttempt({
      ...attempt,
      status: "rejected",
      updatedAt: now(),
      reason: reconciled.reason,
      ...(reconciled.cause ? { cause: reconciled.cause } : {}),
    })
    if (reconciled.cause) {
      await options.capacity.recordFailure({ model: slot.model, kind: reconciled.cause, reason: reconciled.reason })
    }
    return "continue"
  }

  async function resume(request: DispatchRequest): Promise<DispatchResult> {
    const worker = await options.workers.findBySession(request.taskId!)
    if (!worker) return { kind: "failed", reason: `No LaCode worker is registered for task_id ${request.taskId}`, attempts: [] }
    if (worker.targetId !== request.parentSessionId || worker.agent !== request.subagentType) {
      return { kind: "failed", reason: "The task_id does not belong to this parent session and subagent.", attempts: [] }
    }
    if (worker.status === "running" || worker.status === "starting" || worker.status === "handed-off") {
      return { kind: "resumed", receipt: receipt(worker, worker.capacitySlotIndex ?? 0, worker.capacityClaimId ?? "", true) }
    }
    if (worker.status === "completed") {
      return { kind: "resumed", receipt: receipt(worker, worker.capacitySlotIndex ?? 0, worker.capacityClaimId ?? "", request.background) }
    }
    if (worker.status === "failed") {
      return { kind: "failed", reason: worker.terminalReason ?? "Worker has failed and cannot be resumed.", attempts: [] }
    }
    let reference
    try {
      reference = await options.workers.resumeReference(worker.id)
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      if (worker.status === "unknown" && (
        worker.terminalReason?.includes("abort pending") ||
        worker.terminalReason?.includes("Resume start is ambiguous")
      )) {
        return { kind: "unresolved", attemptId: "resume:" + worker.id, reason }
      }
      return { kind: "failed", reason, attempts: [] }
    }
    const resumeStartedAt = now()
    const result = await options.runtime.resume({ request, worker })
    if (result.kind === "rejected") {
      if (worker.capacityClaimId) await options.capacity.release(worker.capacityClaimId)
      if (result.retryable) {
        await options.capacity.recordFailure({ model: worker.actualModel, kind: result.cause, reason: result.reason, retryAfterMs: result.retryAfterMs })
        await options.workers.recordFailure({
          workerId: worker.id, targetId: worker.targetId, actualModel: worker.actualModel,
          cause: lifecycleCause(result.cause),
          occurredAt: now(),
        })
      }
      return { kind: "failed", reason: result.reason, attempts: [{ model: worker.actualModel, reason: result.reason }] }
    }
    let started: Extract<DispatchStartResult, { kind: "started" }>
    if (result.kind === "started") {
      started = result
    } else {
      const attempt: DispatchAttemptRecord = {
        id: request.id + ":resume:" + worker.id + ":" + resumeStartedAt,
        requestId: request.id,
        parentSessionId: request.parentSessionId,
        slotIndex: worker.capacitySlotIndex ?? 0,
        model: worker.actualModel,
        status: "ambiguous",
        createdAt: resumeStartedAt,
        updatedAt: now(),
        sessionHandle: reference.sessionHandle,
        ...(reference.taskHandle ? { taskHandle: reference.taskHandle } : {}),
        workerId: worker.id,
        reason: result.reason,
      }
      let reconciliation
      try {
        reconciliation = await options.runtime.reconcile(attempt)
      } catch (error) {
        reconciliation = { kind: "unknown" as const, reason: error instanceof Error ? error.message : String(error) }
      }
      if (reconciliation.kind === "unknown") {
        if (worker.status !== "unknown") {
          await options.workers.transition(worker.id, "unknown", "Resume start is ambiguous: " + reconciliation.reason)
        }
        return { kind: "unresolved", attemptId: attempt.id, reason: reconciliation.reason }
      }
      if (reconciliation.kind === "not-started") {
        if (worker.capacityClaimId) await options.capacity.release(worker.capacityClaimId)
        if (reconciliation.cause) {
          await options.capacity.recordFailure({
            model: worker.actualModel, kind: reconciliation.cause, reason: reconciliation.reason,
          })
          await options.workers.recordFailure({
            workerId: worker.id, targetId: worker.targetId, actualModel: worker.actualModel,
            cause: lifecycleCause(reconciliation.cause), occurredAt: now(),
          })
        }
        return { kind: "failed", reason: reconciliation.reason, attempts: [{ model: worker.actualModel, reason: reconciliation.reason }] }
      }
      started = {
        kind: "started",
        reference: reconciliation.reference,
        actualModel: reconciliation.actualModel,
        meaningfulProgress: reconciliation.meaningfulProgress,
        ...(reconciliation.output === undefined ? {} : { output: reconciliation.output }),
      }
    }
    if (started.actualModel && started.actualModel !== "unknown" && started.actualModel !== worker.actualModel) {
      await options.workers.setActualModel(worker.id, started.actualModel)
    }
    let resumed = await options.workers.markResumed(worker.id)
    if (started.meaningfulProgress) resumed = await options.workers.progress(worker.id, true)
    return { kind: "resumed", receipt: receipt(resumed, worker.capacitySlotIndex ?? 0, worker.capacityClaimId ?? "", request.background, started.output) }
  }

  async function dispatch(request: DispatchRequest): Promise<DispatchResult> {
    if (!request.id.trim() || !request.parentSessionId.trim() || !request.subagentType.trim()) {
      return { kind: "failed", reason: "Dispatch request is missing its identity, parent session, or agent.", attempts: [] }
    }
    if (request.taskId) return resume(request)

    const attempted = new Set<number>()
    const failures: Array<{ model: string; reason: string }> = []
    const maxAttempts = 64
    while (attempted.size < maxAttempts) {
      const candidateSet = await options.capacity.candidates({
        neededContext: request.neededContext,
        preferProvider: request.preferProvider,
      })
      const slot = candidateSet.candidates.find(candidate => !attempted.has(candidate.index))
      if (!slot) {
        return {
          kind: "failed",
          reason: candidateSet.reason ?? (failures.length ? "Every routable model candidate failed before worker handoff." : "No model capacity is currently available."),
          attempts: failures,
        }
      }
      attempted.add(slot.index)
      const attemptId = `${request.id}:${slot.index}`
      const existing = await options.repository.findAttempt(attemptId)
      if (existing) {
        if (existing.status === "started" && existing.sessionHandle) {
          const worker = await options.workers.findBySession(existing.sessionHandle)
          if (worker) {
            if (worker.status === "running" || worker.status === "starting" || worker.status === "handed-off" || worker.status === "unknown") {
              const restored = await options.capacity.restoreClaim({
                id: claimId(request.id, slot.index), slotIndex: slot.index,
                ownerSession: request.parentSessionId, workerSession: existing.sessionHandle, model: slot.model,
              })
              if (!restored.acquired) return { kind: "unresolved", attemptId: existing.id, reason: restored.reason ?? "Active worker capacity could not be restored." }
            }
            return { kind: "dispatched", receipt: receipt(worker, slot.index, claimId(request.id, slot.index), request.background) }
          }
        }
        if (existing.status === "started" || existing.status === "starting" || existing.status === "ambiguous") {
          const result = await reconcileExisting(request, slot, existing)
          if (result !== "continue") return result
          failures.push({ model: slot.model, reason: existing.reason ?? "Start was reconciled as not started." })
          continue
        }
        if (existing.status === "rejected") {
          failures.push({ model: slot.model, reason: existing.reason ?? "Previous attempt was rejected." })
          continue
        }
      }

      const claim = claimId(request.id, slot.index)
      const acquired = await options.capacity.claim({
        id: claim,
        slotIndex: slot.index,
        ownerSession: request.parentSessionId,
        model: slot.model,
      })
      if (!acquired.acquired) {
        failures.push({ model: slot.model, reason: acquired.reason ?? "Capacity claim was not acquired." })
        continue
      }

      const attempt: DispatchAttemptRecord = {
        id: attemptId,
        requestId: request.id,
        parentSessionId: request.parentSessionId,
        slotIndex: slot.index,
        model: slot.model,
        status: "starting",
        createdAt: now(),
        updatedAt: now(),
      }
      try {
        await options.repository.saveAttempt(attempt)
      } catch (error) {
        await options.capacity.release(claim)
        throw error
      }

      let result: DispatchStartResult
      try {
        result = await options.runtime.start({ request, slot, attemptId })
      } catch (error) {
        result = { kind: "ambiguous", reason: error instanceof Error ? error.message : String(error) }
      }

      if (result.kind === "started") {
        const attached = await attachStarted(request, slot, attempt, result, claim)
        if (attached.kind === "retry") {
          failures.push({ model: slot.model, reason: attached.reason })
          continue
        }
        return attached
      }
      if (result.kind === "ambiguous") {
        const ambiguous = { ...attempt, status: "ambiguous" as const, updatedAt: now(), reason: result.reason }
        await options.repository.saveAttempt(ambiguous)
        const reconciled = await reconcileExisting(request, slot, ambiguous)
        if (reconciled !== "continue") return reconciled
        failures.push({ model: slot.model, reason: result.reason })
        continue
      }

      await options.capacity.release(claim)
      await options.repository.saveAttempt({
        ...attempt,
        status: "rejected",
        updatedAt: now(),
        reason: result.reason,
        cause: result.cause,
      })
      failures.push({ model: slot.model, reason: result.reason })
      if (!result.retryable) {
        return { kind: "failed", reason: result.reason, attempts: failures }
      }
      await options.capacity.recordFailure({
        model: slot.model,
        kind: result.cause as ModelFailureKind,
        reason: result.reason,
        retryAfterMs: result.retryAfterMs,
      })
    }
    return { kind: "failed", reason: "Dispatch exhausted its bounded candidate set.", attempts: failures }
  }

  return { dispatch }
}
