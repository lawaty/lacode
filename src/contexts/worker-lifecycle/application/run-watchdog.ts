import { evaluateWorker, DEFAULT_WATCHDOG_POLICY, type WatchdogPolicy } from "../domain/watchdog.ts"
import type { WorkerRepository } from "./ports.ts"

type Lifecycle = {
  stop(workerId: string, reason: string): Promise<{ worker: { id: string }; stopped: boolean; detail?: string }>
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
        const decision = evaluateWorker(worker, timestamp, policy)
        if (decision.kind === "healthy") continue
        const reason = decision.kind === "retry-stop"
          ? `${worker.terminalReason ?? "worker abort pending"}; retry attempt ${decision.attempts + 1}`
          : `watchdog ${decision.reason} hang after ${Math.round(decision.ageMs / 1000)}s (idle ${Math.round(decision.idleMs / 1000)}s; no progress ${Math.round(decision.noProgressMs / 1000)}s)`
        const result = await deps.lifecycle.stop(worker.id, reason)
        if (!result.stopped) {
          await deps.onStop?.("Watchdog could not confirm worker abort; keeping its identity for another stop attempt.", {
            workerId: worker.id, reason, detail: result.detail,
          })
          continue
        }
        if (worker.terminalReason?.includes("watchdog") || decision.kind === "stop") {
          await deps.lifecycle.recordFailure({
            workerId: worker.id,
            targetId: worker.targetId,
            actualModel: worker.actualModel,
            cause: "timeout",
            occurredAt: timestamp,
          })
        }
        await deps.onStop?.("Watchdog stopped a silent or stalled worker; its session reference is preserved.", {
          workerId: worker.id, reason, actualModel: worker.actualModel,
        })
      }
    } finally {
      running = false
    }
  }
}
