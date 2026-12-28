import type { Plugin } from "@opencode-ai/plugin"
import { FileWorkerRepository } from "./contexts/worker-lifecycle/infrastructure/file-worker-repository.ts"
import { OpenCodeWorkerRuntime } from "./contexts/worker-lifecycle/infrastructure/opencode/open-code-worker-runtime.ts"
import { OpenCodeWorkerObserver } from "./contexts/worker-lifecycle/infrastructure/opencode/open-code-worker-observer.ts"
import { createWorkerLifecycle } from "./contexts/worker-lifecycle/application/create-worker-lifecycle.ts"
import { createRunWorkerWatchdog } from "./contexts/worker-lifecycle/application/run-watchdog.ts"
import { DEFAULT_WATCHDOG_POLICY } from "./contexts/worker-lifecycle/domain/watchdog.ts"
import { FileModelCapacityRepository } from "./contexts/model-capacity/infrastructure/file-model-capacity-repository.ts"
import { resolveModelSlots } from "./contexts/model-capacity/infrastructure/resolve-model-slots.ts"
import { loadOpenCodeModelAvailability } from "./contexts/model-capacity/infrastructure/opencode/open-code-model-availability.ts"
import { createModelCapacity } from "./contexts/model-capacity/application/create-model-capacity.ts"

const LaCode: Plugin = async ({ client, directory, worktree }) => {
  const paths = await client.path.get({ query: { directory } })
  if (paths.error) throw paths.error

  const log = async (message: string, extra?: Record<string, unknown>) => {
    await client.app.log({
      directory,
      service: "lacode",
      level: "info",
      message,
      extra,
    }).catch(() => undefined)
  }

  const workerRepository = new FileWorkerRepository(paths.data.state, worktree || directory)
  const capacityRepository = new FileModelCapacityRepository(paths.data.state)
  let modelSource
  try {
    modelSource = await resolveModelSlots()
    for (const problem of modelSource.problems) await log("Model capacity configuration: " + problem)
  } catch (error) {
    modelSource = { slots: [], problems: [], origin: "configuration error", paidReserve: undefined }
    await log("Unable to load model pool configuration; existing persisted slots are retained.", {
      error: error instanceof Error ? error.message : String(error),
    })
  }

  const modelCapacity = await createModelCapacity({
    repository: capacityRepository,
    availability: () => loadOpenCodeModelAvailability(client, directory),
    paidReserve: modelSource.paidReserve,
  })
  if (modelSource.slots.length) {
    try {
      await modelCapacity.replaceSlots(modelSource.slots)
      await log(`Loaded ${modelSource.slots.length} model slot(s) from ${modelSource.origin}`)
    } catch (error) {
      await log("Model pool changed while capacity claims are active; retaining the persisted slot table until claims drain.", {
        origin: modelSource.origin,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  } else {
    const saved = await modelCapacity.snapshot()
    if (!saved.slots.length) await log("No model slots are configured; dispatch remains unavailable until a pool is configured.")
  }

  const runtime = new OpenCodeWorkerRuntime(client, directory)
  const lifecycle = await createWorkerLifecycle({
    workers: workerRepository,
    runtime,
    capacityHeartbeat: (claimId, timestamp) => modelCapacity.heartbeat(claimId, timestamp),
    capacityRelease: claimId => modelCapacity.release(claimId),
    capacityReacquire: worker => {
      if (!worker.capacityClaimId || worker.capacitySlotIndex === undefined) return Promise.resolve(true)
      return modelCapacity.claim({
        id: worker.capacityClaimId,
        slotIndex: worker.capacitySlotIndex,
        ownerSession: worker.targetId,
        workerSession: worker.reference.sessionHandle,
      }).then(result => result.acquired)
    },
  })
  const observer = new OpenCodeWorkerObserver(client, directory, workerRepository, lifecycle, log)
  const watchdog = createRunWorkerWatchdog({
    workers: workerRepository,
    lifecycle,
    policy: DEFAULT_WATCHDOG_POLICY,
    onStop: log,
  })

  try {
    await observer.hydrate()
    await watchdog()
    await log("Worker lifecycle observer and watchdog initialized")
  } catch (error) {
    await log("Worker lifecycle recovery failed; event observation remains active", {
      error: error instanceof Error ? error.message : String(error),
    })
  }

  const watchdogTimer = setInterval(() => {
    void watchdog().catch(error => log("Worker watchdog sweep failed", {
      error: error instanceof Error ? error.message : String(error),
    }))
  }, DEFAULT_WATCHDOG_POLICY.intervalMs)
  watchdogTimer.unref?.()

  return {
    event: async ({ event }) => {
      try {
        await observer.onEvent(event)
      } catch (error) {
        await log("Worker lifecycle event processing failed", {
          eventType: event.type,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    },
    dispose: async () => clearInterval(watchdogTimer),
  }
}

export default LaCode
