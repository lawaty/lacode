import type { Plugin } from "@opencode-ai/plugin"
import { FileWorkerRepository } from "./contexts/worker-lifecycle/infrastructure/file-worker-repository.ts"
import { OpenCodeWorkerRuntime } from "./contexts/worker-lifecycle/infrastructure/opencode/open-code-worker-runtime.ts"
import { OpenCodeWorkerObserver } from "./contexts/worker-lifecycle/infrastructure/opencode/open-code-worker-observer.ts"
import { createWorkerLifecycle } from "./contexts/worker-lifecycle/application/create-worker-lifecycle.ts"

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

  try {
    await observer.hydrate()
    await log("Worker lifecycle observer initialized")
  } catch (error) {
    await log("Worker lifecycle recovery failed; event observation remains active", {
      error: error instanceof Error ? error.message : String(error),
    })
  }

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
  }
}

export default LaCode
