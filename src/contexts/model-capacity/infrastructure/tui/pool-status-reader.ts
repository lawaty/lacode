import type { TuiPluginApi } from "@opencode-ai/plugin/tui"
import type { PluginInput } from "@opencode-ai/plugin"
import { FileModelCapacityRepository } from "../file-model-capacity-repository.ts"
import { createOpenCodeModelAvailabilityLoader } from "../opencode/open-code-model-availability.ts"
import { activeClaims } from "../../domain/state.ts"
import { projectModelPoolStatus } from "../../domain/pool-status.ts"
import type { ModelPoolStatusReader } from "../../application/ports.ts"

type Client = PluginInput["client"]

export function createOpenCodePoolStatusReader(api: TuiPluginApi, directory = process.cwd()): ModelPoolStatusReader {
  let repository: FileModelCapacityRepository | undefined
  let loadAvailability: ReturnType<typeof createOpenCodeModelAvailabilityLoader> | undefined
  let initialized: Promise<void> | undefined
  let lastAvailability: Awaited<ReturnType<NonNullable<typeof loadAvailability>>> = {}
  let lastAvailabilityAt = 0

  const initialize = async () => {
    if (initialized) return initialized
    initialized = (async () => {
      const paths = await api.client.path.get({ query: { directory } })
      if (paths.error) throw paths.error
      repository = new FileModelCapacityRepository(paths.data.state)
      loadAvailability = createOpenCodeModelAvailabilityLoader(api.client as unknown as Client, directory)
    })()
    try {\n      return await initialized\n    } catch (error) {\n      initialized = undefined\n      throw error\n    }\n  }

  return {
    async read() {
      await initialize()
      const state = await repository!.load()
      const now = Date.now()
      if (now - lastAvailabilityAt >= 10_000) {
        lastAvailability = await loadAvailability!(state.slots)
        lastAvailabilityAt = now
      }
      const snapshot = { ...state, claims: activeClaims(state, now) }
      return projectModelPoolStatus({ state: snapshot, availability: lastAvailability, now })
    },
  }
}
