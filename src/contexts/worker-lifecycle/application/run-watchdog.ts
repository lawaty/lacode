import { evaluateWorker, DEFAULT_WATCHDOG_POLICY, type WatchdogPolicy } from "../domain/watchdog.ts"
import type { WorkerRepository } from "./ports.ts"

type Lifecycle = {
  stop(workerId: string, reason: string): Promise<{ worker: { id: string }; stopped: boolean; detail?: string }>
  heartbeat?(workerId: string): Promise<void>
  recordFailure(observation: {
    workerId: string; targetId: string; actualModel: string
    cause: "timeout"; occurredAt: number
  }): Promise<unknown>
}

export function createRunWorkerWatchdog(deps: {
  workers: WorkerRepository
  lifecycle: Lifecycle
  now?: () => number
  policy?: WatchdogPolicy
  onStop?: (message: string, extra: Record<string, unknown>) => Promise<void>
}) {
  const now = deps.now ?? Date.now
  const policy = deps.policy ?? DEFAULT_WATCHDOG_POLICY
  let running = false
  return async () => {
    if (running) return
    running = true
    try {
      const timestamp = now()
      const workers = await deps.workers.list()
      for (const worker of workers) {
        try {
          if (worker.status === "starting" || worker.status === "running" || worker.status === "handed-off") {
            await deps.lifecycle.heartbeat?.(worker.id)
          }
          const decision = evaluateWorker(worker, timestamp, policy)
          if (decision.kind === "healthy") continue
          const reason = decision.kind === "retry-stop"
            ? `${worker.terminalReason ?? "worker abort pending"}; retry attempt ${decision.attempts + 1}`
            : `watchdog ${decision.reason} hang after ${Math.round(decision.ageMs / 1000)}s (idle ${Math.round(decision.idleMs / 1000)}s; no progress ${Math.round(decision.noProgressMs / 1000)}s)`
          const result = await deps.lifecycle.stop(worker.id, reason)
          if (!result.stopped) {
            await deps.onStop?.("Could not confirm worker abort; retaining its identity for another stop attempt.", {
              workerId: worker.id, reason, detail: result.detail,
            })
            continue
          }
          const watchdogOrigin = decision.kind === "stop" || worker.terminalReason?.includes("watchdog") === true
          if (watchdogOrigin) {
            await deps.lifecycle.recordFailure({
              workerId: worker.id,
              targetId: worker.targetId,
              actualModel: worker.actualModel,
              cause: "timeout",
              occurredAt: timestamp,
            })
          }
          await deps.onStop?.(
            watchdogOrigin
              ? "Watchdog stopped a silent or stalled worker; its session reference is preserved."
              : "Previously unconfirmed recurrence abort is now confirmed; worker context is preserved.",
            { workerId: worker.id, reason, actualModel: worker.actualModel },
          )
        } catch (error) {
          await deps.onStop?.("Worker watchdog could not reconcile one worker; continuing with the remaining workers.", {
            workerId: worker.id,
            error: error instanceof Error ? error.message : String(error),
          })
        }
      }
    } finally {
      running = false
    }
  }
}
