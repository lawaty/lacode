import type { PluginInput } from "@opencode-ai/plugin"
import type { DiscoveredPoolModel } from "../../domain/pool-scoring.ts"

type Client = PluginInput["client"]
type RawModel = {
  status?: unknown
  limit?: { context?: unknown; output?: unknown; tpm?: unknown }
  cost?: { input?: unknown; output?: unknown }
  capabilities?: {
    input?: { text?: unknown; audio?: unknown; image?: unknown; video?: unknown }
    output?: { text?: unknown; audio?: unknown; image?: unknown; video?: unknown }
    toolcall?: unknown
  }
}
type RawProvider = { id?: unknown; models?: Record<string, RawModel> }

const positive = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined
const finiteCost = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined

export function createOpenCodePoolCatalogueReader(client: Client, directory: string) {
  return {
    async discover(): Promise<{ authoritative: boolean; models: DiscoveredPoolModel[]; reason?: string }> {
      try {
        const result = await client.provider.list({ query: { directory } })
        if (result.error) return { authoritative: false, models: [], reason: "OpenCode provider.list returned an error." }
        const data = result.data as { connected?: unknown; all?: unknown } | undefined
        if (!Array.isArray(data?.connected) || !Array.isArray(data?.all)) {
          return { authoritative: false, models: [], reason: "OpenCode provider catalogue response was incomplete." }
        }
        const connected = new Set(data.connected.filter((value): value is string => typeof value === "string"))
        const discovered: DiscoveredPoolModel[] = []
        for (const provider of data.all as RawProvider[]) {
          if (typeof provider?.id !== "string" || (provider.id !== "opencode" && !connected.has(provider.id)) || !provider.models) continue
          for (const [modelId, raw] of Object.entries(provider.models)) {
            if (!modelId || !raw || typeof raw !== "object") continue
            const model = provider.id + "/" + modelId
            const capabilities = raw.capabilities
            const input = capabilities?.input
            const output = capabilities?.output
            const costInput = finiteCost(raw.cost?.input)
            const costOutput = finiteCost(raw.cost?.output)
            // OpenCode's free catalogues must explicitly report zero cost.
            if ((provider.id === "opencode" || provider.id === "opencode-go") &&
              (costInput !== 0 || costOutput !== 0)) continue
            discovered.push({
              model,
              provider: provider.id,
              ...(typeof raw.status === "string" ? { status: raw.status } : {}),
              ...(positive(raw.limit?.context) ? { context: positive(raw.limit?.context) } : {}),
              ...(positive(raw.limit?.output) ? { output: positive(raw.limit?.output) } : {}),
              ...(positive(raw.limit?.tpm) ? { tpm: positive(raw.limit?.tpm) } : {}),
              ...(typeof input?.text === "boolean" ? { inputText: input.text } : {}),
              ...(typeof output?.text === "boolean" ? { outputText: output.text } : {}),
              ...(typeof capabilities?.toolcall === "boolean" ? { toolCall: capabilities.toolcall } : {}),
              ...(input?.audio === true ? { inputAudio: true } : {}),
              ...(output?.audio === true ? { outputAudio: true } : {}),
              ...(input?.image === true ? { inputImage: true } : {}),
              ...(output?.image === true ? { outputImage: true } : {}),
              ...(input?.video === true ? { inputVideo: true } : {}),
              ...(output?.video === true ? { outputVideo: true } : {}),
              ...(costInput === undefined ? {} : { costInput }),
              ...(costOutput === undefined ? {} : { costOutput }),
            })
          }
        }
        return { authoritative: true, models: discovered }
      } catch (error) {
        return {
          authoritative: false,
          models: [],
          reason: error instanceof Error ? error.message : String(error),
        }
      }
    },
  }
}
