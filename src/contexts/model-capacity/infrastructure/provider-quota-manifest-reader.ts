import { readFile, stat } from "node:fs/promises"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import {
  DEFAULT_PROVIDER_QUOTA_MANIFEST,
  parseProviderQuotaManifest,
  type ProviderQuotaPolicy,
} from "../domain/provider-quota-policy.ts"
import type { PrimaryPoolPolicy } from "../domain/pool-selection.ts"

export type ProviderQuotaManifestReader = {
  read(): Promise<Readonly<Record<string, ProviderQuotaPolicy>>>
}

/** Reads optional user-owned quota topology; it never probes or changes cooldowns. */
export function createProviderQuotaManifestReader(options: {
  path?: string
  configDirectory?: string
  onProblem?: (message: string) => void
} = {}): ProviderQuotaManifestReader {
  const path = options.path
    ? resolve(options.path)
    : join(options.configDirectory ?? join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "lacode"), "providers.json")
  let cached: Readonly<Record<string, ProviderQuotaPolicy>> | undefined
  let cachedMtime = -1
  let cachedSize = -1

  return {
    async read() {
      try {
        const info = await stat(path)
        if (cached && info.mtimeMs === cachedMtime && info.size === cachedSize) return cached
        const raw = JSON.parse(await readFile(path, "utf8")) as unknown
        const parsed = parseProviderQuotaManifest(raw)
        for (const problem of parsed.problems) options.onProblem?.(problem)
        cached = parsed.manifest.providers
        cachedMtime = info.mtimeMs
        cachedSize = info.size
        return cached
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
          cached = DEFAULT_PROVIDER_QUOTA_MANIFEST.providers
          cachedMtime = -1
          cachedSize = -1
          return cached
        }
        options.onProblem?.("Unable to read provider quota manifest; built-in defaults retained: " +
          (error instanceof Error ? error.message : String(error)))
        return cached ?? DEFAULT_PROVIDER_QUOTA_MANIFEST.providers
      }
    },
  }
}

/** Combines ordinary pool settings with provider quota topology from the manifest. */
export function createManifestBackedPoolPolicyReader(options: {
  base: Omit<PrimaryPoolPolicy, "providerPolicies">
  manifest: ProviderQuotaManifestReader
}) {
  return {
    async read(): Promise<PrimaryPoolPolicy> {
      return { ...options.base, providerPolicies: await options.manifest.read() }
    },
  }
}
