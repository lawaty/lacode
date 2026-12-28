import type { PluginInput } from "@opencode-ai/plugin"
import type { ModelAvailability } from "../../domain/routing.ts"
import type { ModelSlot } from "../../domain/slot.ts"

type Client = PluginInput["client"]
type ProviderRecord = { id?: unknown; models?: Record<string, { status?: string }> }

export async function loadOpenCodeModelAvailability(
  client: Client,
  directory: string,
  slots: readonly ModelSlot[] = [],
): Promise<ModelAvailability> {
  try {
    const result = await client.provider.list({ query: { directory } })
    if (result.error) return {}
    const data = result.data as { connected?: unknown; all?: unknown } | undefined
    if (!Array.isArray(data?.connected) || !Array.isArray(data?.all)) return {}
    const connectedProviders = new Set(data.connected.filter((item): item is string => typeof item === "string"))
    const catalog = new Map<string, string>()
    const providers = new Map<string, ProviderRecord>()
    for (const item of data.all as ProviderRecord[]) {
      if (typeof item?.id !== "string" || !item.id) continue
      providers.set(item.id, item)
      if (item.models && typeof item.models === "object") {
        for (const [modelID, model] of Object.entries(item.models)) catalog.set(item.id + "/" + modelID, model?.status ?? "active")
      }
    }
    for (const slot of slots) {
      const [provider, ...modelParts] = slot.model.split("/")
      const modelID = modelParts.join("/")
      const providerRecord = providers.get(provider ?? "")
      if (provider === "opencode") continue
      if (providerRecord?.models && typeof providerRecord.models === "object") {
        const model = providerRecord.models[modelID]
        catalog.set(slot.model, model ? model.status ?? "active" : "missing")
      } else if (provider && connectedProviders.has(provider)) {
        catalog.set(slot.model, "missing")
      }
    }
    return { connectedProviders, catalog }
  } catch {
    // Before the first authoritative provider response, routing remains fail-open.
    return {}
  }
}

export function createOpenCodeModelAvailabilityLoader(client: Client, directory: string) {
  let lastKnown: ModelAvailability = {}
  return async (slots: readonly ModelSlot[] = []): Promise<ModelAvailability> => {
    const fresh = await loadOpenCodeModelAvailability(client, directory, slots)
    if (fresh.connectedProviders) {
      lastKnown = fresh
      return fresh
    }
    // A transient provider API failure must not erase a previously authoritative disconnected state.
    if (!lastKnown.connectedProviders) return lastKnown
    const catalog = new Map(lastKnown.catalog ?? [])
    for (const slot of slots) {
      const provider = slot.model.split("/", 1)[0] ?? ""
      if (lastKnown.connectedProviders.has(provider) && !catalog.has(slot.model)) {
        catalog.set(slot.model, "missing")
      }
    }
    return { ...lastKnown, catalog }
  }
}
