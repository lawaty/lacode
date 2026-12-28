import type { PluginInput } from "@opencode-ai/plugin"
import type { ModelAvailability } from "../../domain/routing.ts"
import type { ModelSlot } from "../../domain/slot.ts"

type Client = PluginInput["client"]
type ProviderRecord = {
  id?: unknown
  key?: unknown
  env?: unknown
  models?: Record<string, unknown>
  options?: { apiKey?: unknown; baseURL?: unknown }
}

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
    const credentialedProviders = new Set<string>()
    const catalog = new Map<string, string>()
    const providers = new Map<string, ProviderRecord>()
    for (const item of data.all as ProviderRecord[]) {
      if (typeof item?.id !== "string" || !item.id) continue
      providers.set(item.id, item)
      if (typeof item.key === "string" && item.key.trim()) {
        credentialedProviders.add(item.id)
      } else if (typeof item.options?.apiKey === "string" && item.options.apiKey.trim()) {
        credentialedProviders.add(item.id)
      } else {
        const env = Array.isArray(item.env) ? item.env : []
        const hasCredentialEnv = env.some(value => typeof value === "string" && /key|token|secret|password|credential|auth/i.test(value))
        const baseURL = typeof item.options?.baseURL === "string" ? item.options.baseURL.trim() : ""
        if (baseURL && !hasCredentialEnv) credentialedProviders.add(item.id)
        for (const name of env) {
          if (typeof name !== "string" || !/key|token|secret|password|credential|auth/i.test(name)) continue
          const value = (process.env as Record<string, string | undefined>)[name]
          if (typeof value === "string" && value.trim()) {
            credentialedProviders.add(item.id)
            break
          }
        }
      }
      if (item.models && typeof item.models === "object") {
        for (const modelID of Object.keys(item.models)) catalog.set(item.id + "/" + modelID, "active")
      }
    }
    for (const slot of slots) {
      const [provider, ...modelParts] = slot.model.split("/")
      const modelID = modelParts.join("/")
      const providerRecord = providers.get(provider ?? "")
      if (providerRecord?.models && typeof providerRecord.models === "object") {
        catalog.set(slot.model, Object.prototype.hasOwnProperty.call(providerRecord.models, modelID) ? "active" : "missing")
      }
    }
    return { connectedProviders, credentialedProviders, catalog }
  } catch {
    // Before the first authoritative provider response, routing remains fail-open.
    return {}
  }
}
