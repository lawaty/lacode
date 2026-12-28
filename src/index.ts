import type { Plugin } from "@opencode-ai/plugin"
import { FileWorkerRepository } from "./contexts/worker-lifecycle/infrastructure/file-worker-repository.ts"
import { OpenCodeWorkerRuntime } from "./contexts/worker-lifecycle/infrastructure/opencode/open-code-worker-runtime.ts"
import { OpenCodeWorkerObserver } from "./contexts/worker-lifecycle/infrastructure/opencode/open-code-worker-observer.ts"
import { createWorkerLifecycle } from "./contexts/worker-lifecycle/application/create-worker-lifecycle.ts"
import { createRunWorkerWatchdog } from "./contexts/worker-lifecycle/application/run-watchdog.ts"
import { DEFAULT_WATCHDOG_POLICY } from "./contexts/worker-lifecycle/domain/watchdog.ts"

const LaCode: Plugin = async ({ client, directory, worktree }) => {
  const paths = await client.path.get({ query: { directory } })
  if (paths.error) throw paths.error
  const repository = new FileWorkerRepository(paths.data.state, worktree || directory)
  const runtime = new OpenCodeWorkerRuntime(client, directory)
  const lifecycle = await createWorkerLifecycle({ workers: repository, runtime })
  const log = async (message: string, extra?: Record<string, unknown>) => {
    await client.app.log({
      directory,
      service: "lacode.worker-lifecycle",
      level: "info",
      message,
      extra,
    }).catch(() => undefined)
  }
  const observer = new OpenCodeWorkerObserver(client, directory, repository, lifecycle, log)
  const watchdog = createRunWorkerWatchdog({
    workers: repository,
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
