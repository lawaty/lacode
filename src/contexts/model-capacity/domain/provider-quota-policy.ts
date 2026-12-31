export type ProviderQuotaScope = "shared" | "per-model" | "grouped"

export type ProviderQuotaPolicy = {
  quotaScope: ProviderQuotaScope
  /** Explicit shared bucket identity; aliases may point at the same bucket. */
  bucket?: string
  /** Exact provider/model IDs mapped to independent named quota groups. */
  modelBuckets?: Readonly<Record<string, string>>
  maxSlots?: number
  /** Preferred concurrency weight for each selected slot. */
  weight?: number
  maxWeight?: number
  maxParallel?: number
}

export type ProviderQuotaManifest = {
  version: 1
  providers: Readonly<Record<string, ProviderQuotaPolicy>>
}

export const DEFAULT_PROVIDER_QUOTA_MANIFEST: ProviderQuotaManifest = {
  version: 1,
  providers: {
    "opencode-go": { quotaScope: "per-model", maxSlots: 3, maxWeight: 4 },
    opencode: { quotaScope: "shared", bucket: "opencode", maxSlots: 1, maxWeight: 4 },
  },
}

/**
 * Resolve the capacity domain used during pool construction.
 * Unknown grouped models fall back to their provider-wide bucket, never to an
 * assumed independent bucket. This function does not determine runtime cooldown.
 */
export function providerQuotaDomain(
  provider: string,
  model: string,
  policy?: ProviderQuotaPolicy,
): string {
  if (policy?.quotaScope === "per-model") return "model:" + model
  if (policy?.quotaScope === "grouped") {
    const group = policy.modelBuckets?.[model]
    return group ? "bucket:" + group : "provider:" + provider
  }
  return policy?.bucket ? "bucket:" + policy.bucket : "provider:" + provider
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
}

function positiveInteger(value: unknown): number | undefined {
  const number = Number(value)
  return Number.isSafeInteger(number) && number > 0 ? number : undefined
}

export function parseProviderQuotaManifest(
  input: unknown,
): { manifest: ProviderQuotaManifest; problems: string[] } {
  const problems: string[] = []
  if (!isRecord(input) || !isRecord(input.providers)) {
    return {
      manifest: DEFAULT_PROVIDER_QUOTA_MANIFEST,
      problems: ["Provider quota manifest must contain a providers object; built-in defaults retained."],
    }
  }

  const providers: Record<string, ProviderQuotaPolicy> = {
    ...DEFAULT_PROVIDER_QUOTA_MANIFEST.providers,
  }
  for (const [provider, raw] of Object.entries(input.providers)) {
    if (!provider.trim() || !isRecord(raw)) {
      problems.push("Ignored invalid provider quota entry: " + provider)
      continue
    }
    const scope = raw.quotaScope
    if (scope !== "shared" && scope !== "per-model" && scope !== "grouped") {
      problems.push(provider + ": unknown quotaScope; entry ignored.")
      continue
    }
    const maxSlots = raw.maxSlots === undefined ? undefined : positiveInteger(raw.maxSlots)
    const weight = raw.weight === undefined ? undefined : positiveInteger(raw.weight)
    const maxWeight = raw.maxWeight === undefined ? undefined : positiveInteger(raw.maxWeight)
    const maxParallel = raw.maxParallel === undefined ? undefined : positiveInteger(raw.maxParallel)
    if (raw.maxSlots !== undefined && maxSlots === undefined) problems.push(provider + ": invalid maxSlots; ignored.")
    if (raw.weight !== undefined && weight === undefined) problems.push(provider + ": invalid weight; ignored.")
    if (raw.maxWeight !== undefined && maxWeight === undefined) problems.push(provider + ": invalid maxWeight; ignored.")
    if (raw.maxParallel !== undefined && maxParallel === undefined) problems.push(provider + ": invalid maxParallel; ignored.")
    const modelBuckets: Record<string, string> = {}
    if (isRecord(raw.modelBuckets)) {
      for (const [model, bucket] of Object.entries(raw.modelBuckets)) {
        if (model.startsWith(provider + "/") && typeof bucket === "string" && bucket.trim()) {
          modelBuckets[model] = bucket.trim()
        } else {
          problems.push(provider + ": ignored invalid model bucket mapping for " + model)
        }
      }
    }
    if (scope === "grouped" && !Object.keys(modelBuckets).length) {
      problems.push(provider + ": grouped quota scope has no valid modelBuckets; unknown models will share a provider bucket.")
    }
    const bucket = typeof raw.bucket === "string" && raw.bucket.trim() ? raw.bucket.trim() : undefined
    providers[provider] = {
      quotaScope: scope,
      ...(bucket ? { bucket } : {}),
      ...(Object.keys(modelBuckets).length ? { modelBuckets } : {}),
      ...(maxSlots ? { maxSlots } : {}),
      ...(weight ? { weight } : {}),
      ...(maxWeight ? { maxWeight } : {}),
      ...(maxParallel ? { maxParallel } : {}),
    }
  }
  return { manifest: { version: 1, providers }, problems }
}
