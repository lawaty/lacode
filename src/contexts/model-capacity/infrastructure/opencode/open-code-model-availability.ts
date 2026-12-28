import type { PluginInput } from "@opencode-ai/plugin"
import type { ModelAvailability } from "../../domain/routing.ts"

type Client = PluginInput["client"]
type ProviderRecord = {
  id?: unknown
  key?: unknown
  env?: unknown
  options?: { apiKey?: unknown; baseURL?: unknown }
}

export async function loadOpenCodeModelAvailability(client: Client, directory: string): Promise<ModelAvailability> {
  try {
    const result = await client.provider.list({ query: { directory } })
    if (result.error) return {}
    const data = result.data as { connected?: unknown; all?: unknown } | undefined
    if (!Array.isArray(data?.connected) || !Array.isArray(data?.all)) return {}
    const connectedProviders = new Set(data.connected.filter((item): item is string => typeof item === "string"))
    const credentialedProviders = new Set<string>()
    for (const item of data.all as ProviderRecord[]) {
      if (typeof item?.id !== "string" || !item.id) continue
      if (typeof item.key === "string" && item.key.trim()) {
        credentialedProviders.add(item.id)
        continue
      }
      if (typeof item.options?.apiKey === "string" && item.options.apiKey.trim()) {
        credentialedProviders.add(item.id)
        continue
      }
      const env = Array.isArray(item.env) ? item.env : []
      const hasCredentialEnv = env.some(value => typeof value === "string" && /key|token|secret|password|credential|auth/i.test(value))
      const baseURL = typeof item.options?.baseURL === "string" ? item.options.baseURL.trim() : ""
      if (baseURL && !hasCredentialEnv) {
        credentialedProviders.add(item.id)
        continue
      }
      for (const name of env) {
        if (typeof name !== "string" || !/key|token|secret|password|credential|auth/i.test(name)) continue
        const value = (process.env as Record<string, string | undefined>)[name]
        if (typeof value === "string" && value.trim()) {
          credentialedProviders.add(item.id)
          break
        }
      }
    }
    return { connectedProviders, credentialedProviders }
  } catch {
    // Before the first authoritative provider response, routing remains fail-open.
    return {}
  }
}
