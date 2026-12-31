import type { ModelSlot } from "./slot.ts"
import { providerQuotaDomain, type ProviderQuotaPolicy } from "./provider-quota-policy.ts"

export type PoolCandidate = {
  model: string
  score: number
  explorationConfidence?: number
  context?: number
  tpm?: number
  bucket?: string
}

export type { ProviderQuotaPolicy }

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
  providerPolicies?: Readonly<Record<string, ProviderQuotaPolicy>>
  excludedModels?: ReadonlySet<string>
  explorationBonus?: number
}

const providerOf = (model: string) => model.split("/", 1)[0] ?? ""
const boundedInteger = (value: number | undefined, fallback: number, min: number, max: number) =>
  Number.isFinite(value) ? Math.max(min, Math.min(max, Math.floor(value!))) : fallback

function quotaDomain(candidate: PoolCandidate, policy: ProviderQuotaPolicy | undefined): string {
  if (candidate.bucket) return "bucket:" + candidate.bucket
  return providerQuotaDomain(providerOf(candidate.model), candidate.model, policy)
}

function eligibleCandidates(
  candidates: readonly PoolCandidate[],
  policy: PrimaryPoolPolicy,
): PoolCandidate[] {
  const seen = new Set<string>()
  const explorationBonus = Number.isFinite(policy.explorationBonus)
    ? Math.max(0, Math.min(10, policy.explorationBonus!))
    : 3
  const selectionScore = (candidate: PoolCandidate) => candidate.score +
    explorationBonus * (1 - Math.max(0, Math.min(1, candidate.explorationConfidence ?? 1)))
  return candidates
    .filter(candidate => {
      if (!candidate || typeof candidate.model !== "string" || !/^[^/]+\/.+/.test(candidate.model)) return false
      if (!Number.isFinite(candidate.score) || candidate.score < (policy.minimumScore ?? 0)) return false
      if ((policy.minimumContext ?? 0) > 0 && (candidate.context === undefined || candidate.context < policy.minimumContext!)) return false
      if (policy.excludedModels?.has(candidate.model)) return false
      if (seen.has(candidate.model)) return false
      seen.add(candidate.model)
      return true
    })
    .sort((a, b) => selectionScore(b) - selectionScore(a) || b.score - a.score || a.model.localeCompare(b.model))
}

/** Select a deterministic Go-first pool, maximizing independent quota domains. */
export function selectPrimaryPool(
  candidates: readonly PoolCandidate[],
  options: PrimaryPoolPolicy,
): ModelSlot[] {
  const poolSize = boundedInteger(options.poolSize, 0, 0, 100)
  if (!poolSize) return []

  const goProvider = options.goProvider ?? "opencode-go"
  const freeProvider = options.freeProvider ?? "opencode"
  const goParallelTarget = boundedInteger(options.goParallelTarget, 8, 0, 10_000)
  const otherParallelTarget = boundedInteger(options.otherParallelTarget, 8, 0, 10_000)
  const goWeight = boundedInteger(options.goWeight, 4, 1, 4)
  const otherWeight = boundedInteger(options.otherWeight, 1, 1, 2)
  const freeWeight = boundedInteger(options.freeWeight, 3, 1, 4)
  const providerPolicies: Readonly<Record<string, ProviderQuotaPolicy>> = {
    [goProvider]: { quotaScope: "per-model", maxSlots: 3, maxWeight: 4 },
    [freeProvider]: { quotaScope: "shared", bucket: "opencode", maxSlots: 1, maxWeight: 4 },
    ...(options.providerPolicies ?? {}),
  }
  const eligible = eligibleCandidates(candidates, options)
  const go = eligible.filter(item => providerOf(item.model) === goProvider)
  const free = eligible.filter(item => providerOf(item.model) === freeProvider)
  const others = eligible.filter(item => providerOf(item.model) !== goProvider && providerOf(item.model) !== freeProvider)

  const selected: Array<{ candidate: PoolCandidate; weight: number; bucket?: string }> = []
  const freePolicy = providerPolicies[freeProvider]
  const freeCanUseIndependentSlots = freePolicy?.quotaScope === "per-model" || freePolicy?.quotaScope === "grouped"
  const freeSlotLimit = free.length
    ? Math.min(free.length, freeCanUseIndependentSlots ? (freePolicy.maxSlots ?? 2) : 1)
    : 0
  const primaryLimit = Math.max(0, poolSize - freeSlotLimit)
  const selectedModels = new Set<string>()
  const usedDomains = new Set<string>()
  const providerCounts = new Map<string, number>()
  const providerCapacities = new Map<string, number>()
  const remainingProviderCapacity = (provider: string) => {
    const maximum = providerPolicies[provider]?.maxParallel
    return maximum === undefined ? Number.POSITIVE_INFINITY :
      Math.max(0, maximum - (providerCapacities.get(provider) ?? 0))
  }

  const add = (candidate: PoolCandidate, weight: number, domain: string, reserved = false) => {
    const limit = reserved ? poolSize : primaryLimit
    if (!candidate || typeof candidate.model !== "string" || !/^[^/]+\/.+/.test(candidate.model)) return false
    if (selected.length >= limit || selectedModels.has(candidate.model) || usedDomains.has(domain)) return false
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

  let goCapacity = 0
  for (const candidate of go) {
    if (goCapacity >= goParallelTarget || selected.length >= primaryLimit) break
    const providerPolicy = providerPolicies[goProvider]
    if ((providerCounts.get(goProvider) ?? 0) >= (providerPolicy?.maxSlots ?? 3)) break
    const domain = quotaDomain(candidate, providerPolicy)
    const weight = Math.min(providerPolicy?.weight ?? goWeight, providerPolicy?.maxWeight ?? goWeight, remainingProviderCapacity(goProvider))
    if (weight > 0 && add(candidate, weight, domain)) goCapacity += weight
  }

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
    if (selected.length >= primaryLimit || otherCapacity >= otherParallelTarget) break
    const providerPolicy = providerPolicies[provider]
    const first = byProvider.get(provider)![0]
    const domain = quotaDomain(first, providerPolicy)
    const weight = Math.min(providerPolicy?.weight ?? otherWeight, providerPolicy?.maxWeight ?? (providerPolicy?.weight ?? otherWeight), remainingProviderCapacity(provider))
    if (weight > 0 && add(first, weight, domain)) otherCapacity += weight
  }

  for (const provider of providerOrder) {
    if (selected.length >= primaryLimit || otherCapacity >= otherParallelTarget) break
    const providerPolicy = providerPolicies[provider]
    if (providerPolicy?.quotaScope !== "per-model" && providerPolicy?.quotaScope !== "grouped") continue
    const maxSlots = Math.max(1, providerPolicy.maxSlots ?? 2)
    for (const candidate of byProvider.get(provider)!.slice(1)) {
      if (selected.length >= primaryLimit || otherCapacity >= otherParallelTarget) break
      if ((providerCounts.get(provider) ?? 0) >= maxSlots) break
      const domain = quotaDomain(candidate, providerPolicy)
      const weight = Math.min(providerPolicy.weight ?? otherWeight, providerPolicy.maxWeight ?? (providerPolicy.weight ?? otherWeight), remainingProviderCapacity(provider))
      if (weight > 0 && add(candidate, weight, domain)) otherCapacity += weight
    }
  }

  if (selected.length < poolSize && free.length) {
    const maxFreeSlots = freeCanUseIndependentSlots ? (freePolicy.maxSlots ?? 2) : 1
    for (const candidate of free.slice(0, maxFreeSlots)) {
      if (selected.length >= poolSize) break
      if ((providerCounts.get(freeProvider) ?? 0) >= maxFreeSlots) break
      const domain = quotaDomain(candidate, freePolicy ?? { quotaScope: "shared", bucket: "opencode" })
      const weight = Math.min(
        freePolicy?.weight ?? freeWeight,
        freePolicy?.maxWeight ?? (freePolicy?.weight ?? freeWeight),
        remainingProviderCapacity(freeProvider),
      )
      if (weight > 0) add(candidate, weight, domain, true)
    }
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
