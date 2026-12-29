import type { ModelSlot } from "./slot.ts"

export type PoolCandidate = {
  model: string
  score: number
  context?: number
  tpm?: number
  bucket?: string
}

export type ProviderPoolPolicy = {
  quotaScope: "shared" | "per-model"
  maxSlots?: number
  maxWeight?: number
  maxParallel?: number
}

export type PrimaryPoolPolicy = {
  poolSize: number
  goProvider?: string
  freeProvider?: string
  goParallelTarget?: number
  otherParallelTarget?: number
  goWeight?: number
  otherWeight?: number
  freeWeight?: number
  minimumScore?: number
  minimumContext?: number
  providerPolicies?: Readonly<Record<string, ProviderPoolPolicy>>
  excludedModels?: ReadonlySet<string>
}

const providerOf = (model: string) => model.split("/", 1)[0] ?? ""

function quotaDomain(candidate: PoolCandidate, policy: ProviderPoolPolicy | undefined): string {
  if (candidate.bucket) return "bucket:" + candidate.bucket
  const provider = providerOf(candidate.model)
  return policy?.quotaScope === "per-model"
    ? "model:" + candidate.model
    : "provider:" + provider
}

function eligibleCandidates(
  candidates: readonly PoolCandidate[],
  policy: PrimaryPoolPolicy,
): PoolCandidate[] {
  const seen = new Set<string>()
  return candidates
    .filter(candidate => {
      if (!candidate || typeof candidate.model !== "string" || !/^[^/]+\/.+/.test(candidate.model)) return false
      if (!Number.isFinite(candidate.score) || candidate.score < (policy.minimumScore ?? 0)) return false
      if (candidate.context !== undefined && candidate.context < (policy.minimumContext ?? 0)) return false
      if (policy.excludedModels?.has(candidate.model)) return false
      if (seen.has(candidate.model)) return false
      seen.add(candidate.model)
      return true
    })
    .sort((a, b) => b.score - a.score || a.model.localeCompare(b.model))
}

/**
 * Selects a deterministic Go-first primary pool while maximizing independent
 * provider/quota-domain diversity before assigning additional model capacity.
 *
 * OpenCode Go models are selected first up to their aggregate parallel target.
 * Other providers are selected in two passes: one model per independent
 * provider/quota domain, then additional per-model quota domains. Shared quota
 * providers are never multiplied merely because they expose several model IDs.
 */
export function selectPrimaryPool(
  candidates: readonly PoolCandidate[],
  options: PrimaryPoolPolicy,
): ModelSlot[] {
  const poolSize = Math.max(0, Math.floor(options.poolSize))
  if (!poolSize) return []

  const goProvider = options.goProvider ?? "opencode-go"
  const freeProvider = options.freeProvider ?? "opencode"
  const goWeight = Math.max(1, Math.min(4, Math.floor(options.goWeight ?? 4)))
  const otherWeight = Math.max(1, Math.min(2, Math.floor(options.otherWeight ?? 1)))
  const freeWeight = Math.max(1, Math.min(4, Math.floor(options.freeWeight ?? 3)))
  const providerPolicies: Readonly<Record<string, ProviderPoolPolicy>> = {
    [goProvider]: { quotaScope: "per-model", maxSlots: 3, maxWeight: 4 },
    [freeProvider]: { quotaScope: "shared", maxSlots: 1, maxWeight: 4 },
    ...(options.providerPolicies ?? {}),
  }
  const eligible = eligibleCandidates(candidates, options)
  const go = eligible.filter(item => providerOf(item.model) === goProvider)
  const free = eligible.filter(item => providerOf(item.model) === freeProvider)
  const others = eligible.filter(item => providerOf(item.model) !== goProvider && providerOf(item.model) !== freeProvider)

  const selected: Array<{ candidate: PoolCandidate; weight: number; bucket?: string }> = []
  const primaryLimit = Math.max(0, poolSize - (free.length ? 1 : 0))
  const selectedModels = new Set<string>()
  const usedDomains = new Set<string>()
  const providerCounts = new Map<string, number>()
  const providerCapacities = new Map<string, number>()

  const add = (candidate: PoolCandidate, weight: number, domain: string, reserved = false) => {
    if (selected.length >= (reserved ? poolSize : primaryLimit) || selectedModels.has(candidate.model) || usedDomains.has(domain)) return false
    const provider = providerOf(candidate.model)
    const providerPolicy = providerPolicies[provider]
    const providerCapacity = providerCapacities.get(provider) ?? 0
    if (providerPolicy?.maxParallel !== undefined && providerCapacity + weight > providerPolicy.maxParallel) return false
    selected.push({ candidate, weight, bucket: candidate.bucket ?? domain })
    selectedModels.add(candidate.model)
    usedDomains.add(domain)
    providerCounts.set(provider, (providerCounts.get(provider) ?? 0) + 1)
    providerCapacities.set(provider, providerCapacity + weight)
    return true
  }

  // Go is the preferred head. Its per-model quota declaration makes distinct
  // Go models independent capacity domains; never infer that from the provider
  // name alone.
  let goCapacity = 0
  for (const candidate of go) {
    if (goCapacity >= (options.goParallelTarget ?? 8) || selected.length >= primaryLimit) break
    if ((providerCounts.get(goProvider) ?? 0) >= (providerPolicies[goProvider]?.maxSlots ?? 3)) break
    const providerPolicy = providerPolicies[goProvider]
    const domain = quotaDomain(candidate, providerPolicy)
    const weight = Math.min(goWeight, providerPolicy?.maxWeight ?? goWeight)
    if (add(candidate, weight, domain)) goCapacity += weight
  }

  // First pass: maximize independent providers/quota domains. Candidate order
  // is score-ranked within each provider, while provider order is deterministic.
  const byProvider = new Map<string, PoolCandidate[]>()
  for (const candidate of others) {
    const provider = providerOf(candidate.model)
    const list = byProvider.get(provider) ?? []
    list.push(candidate)
    byProvider.set(provider, list)
  }
  const providerOrder = [...byProvider.keys()].sort((a, b) => {
    const scoreA = byProvider.get(a)![0]?.score ?? -Infinity
    const scoreB = byProvider.get(b)![0]?.score ?? -Infinity
    return scoreB - scoreA || a.localeCompare(b)
  })
  let otherCapacity = 0
  for (const provider of providerOrder) {
    if (selected.length >= primaryLimit || otherCapacity >= (options.otherParallelTarget ?? 8)) break
    const providerPolicy = providerPolicies[provider]
    const first = byProvider.get(provider)![0]
    const domain = quotaDomain(first, providerPolicy)
    if (add(first, Math.min(otherWeight, providerPolicy?.maxWeight ?? otherWeight), domain)) {
      otherCapacity += Math.min(otherWeight, providerPolicy?.maxWeight ?? otherWeight)
    }
  }

  // Second pass: only explicitly per-model quota providers may add another
  // model. Shared-bucket providers stay at one slot regardless of catalog size.
  for (const provider of providerOrder) {
    if (selected.length >= primaryLimit || otherCapacity >= (options.otherParallelTarget ?? 8)) break
    const providerPolicy = providerPolicies[provider]
    if (providerPolicy?.quotaScope !== "per-model") continue
    const maxSlots = Math.max(1, providerPolicy.maxSlots ?? 2)
    for (const candidate of byProvider.get(provider)!.slice(1)) {
      if (selected.length >= primaryLimit || otherCapacity >= (options.otherParallelTarget ?? 8)) break
      if ((providerCounts.get(provider) ?? 0) >= maxSlots) break
      const domain = quotaDomain(candidate, providerPolicy)
      const weight = Math.min(otherWeight, providerPolicy.maxWeight ?? otherWeight)
      if (add(candidate, weight, domain)) otherCapacity += weight
    }
  }

  // OpenCode free is deliberately last. Its shared account bucket is one
  // independent quota domain, so at most one model can be selected.
  if (selected.length < poolSize && free.length) {
    const candidate = free[0]
    const domain = quotaDomain(candidate, providerPolicies[freeProvider] ?? { quotaScope: "shared" })
    add(candidate, Math.min(freeWeight, providerPolicies[freeProvider]?.maxWeight ?? freeWeight), domain, true)
  }

  return selected.map(({ candidate, weight, bucket }, index) => ({
    index: index + 1,
    model: candidate.model,
    weight,
    ...(bucket ? { bucket } : {}),
    ...(candidate.context !== undefined ? { context: candidate.context } : {}),
    ...(candidate.tpm !== undefined ? { tpm: candidate.tpm } : {}),
  }))
}
