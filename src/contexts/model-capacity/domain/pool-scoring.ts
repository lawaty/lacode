import {
  emptyOperationalAggregate,
  estimateOperationalSuitability,
  type OperationalAggregate,
} from "./operational-statistics.ts"
import type { PoolCandidate } from "./pool-selection.ts"
import { providerQuotaDomain, type ProviderQuotaPolicy } from "./provider-quota-policy.ts"

export type DiscoveredPoolModel = {
  model: string
  provider: string
  status?: string
  context?: number
  output?: number
  tpm?: number
  inputText?: boolean
  outputText?: boolean
  toolCall?: boolean
  inputAudio?: boolean
  outputAudio?: boolean
  inputImage?: boolean
  outputImage?: boolean
  inputVideo?: boolean
  costInput?: number
  costOutput?: number
}

export type ScoredPoolCandidate = PoolCandidate & {
  provider: string
  output?: number
  reliability: number
  reliabilityConfidence: number
  explorationConfidence: number
  capacityConfidence: number
  scoreBreakdown: {
    reliability: number
    context: number
    output: number
    sustainableCapacity: number
  }
}

const clamp = (value: number, min = 0, max = 1) => Math.max(min, Math.min(max, value))
const logScale = (value: number, reference: number) =>
  value > 0 ? clamp(Math.log2(1 + value / reference) / Math.log2(11)) : 0

/**
 * Scores operational suitability for delegated mechanical work. This is not
 * a reasoning or code-quality benchmark. Model-specific outcomes are combined
 * with provider-only outcomes; quota capacity evidence follows quota domains.
 */
export function scoreDiscoveredModel(
  model: DiscoveredPoolModel,
  observed?: OperationalAggregate,
  providerObserved?: OperationalAggregate,
  bucketObserved?: OperationalAggregate,
): ScoredPoolCandidate | undefined {
  if (!model.model.includes("/") || ["missing", "deprecated", "disabled", "unavailable"].includes(model.status?.toLowerCase() ?? "")) return
  if (model.inputText === false || model.outputText === false) return
  if (model.inputAudio || model.outputAudio || model.outputImage || model.outputVideo) return
  if (model.toolCall === false) return
  if (model.context !== undefined && (!Number.isFinite(model.context) || model.context < 100_000)) return
  if (model.output !== undefined && (!Number.isFinite(model.output) || model.output <= 0)) return

  const modelStats = observed ?? emptyOperationalAggregate()
  const providerStats = providerObserved ?? emptyOperationalAggregate()
  const modelEstimate = estimateOperationalSuitability(modelStats)
  // Subtract this model's observations before using provider history for its
  // siblings; otherwise the same worker runs would influence the score twice.
  const providerOnlyStats: OperationalAggregate = {
    ...emptyOperationalAggregate(),
    attempted: Math.max(0, providerStats.attempted - modelStats.attempted),
    completed: Math.max(0, providerStats.completed - modelStats.completed),
    failed: Math.max(0, providerStats.failed - modelStats.failed),
    aborted: Math.max(0, providerStats.aborted - modelStats.aborted),
    stalled: Math.max(0, providerStats.stalled - modelStats.stalled),
    inputTokens: Math.max(0, providerStats.inputTokens - modelStats.inputTokens),
    outputTokens: Math.max(0, providerStats.outputTokens - modelStats.outputTokens),
    durationMs: Math.max(0, providerStats.durationMs - modelStats.durationMs),
    userInterventions: Math.max(0, providerStats.userInterventions - modelStats.userInterventions),
  }
  const providerEstimate = estimateOperationalSuitability(providerOnlyStats, { priorAttempts: 0 })
  const prior = estimateOperationalSuitability(emptyOperationalAggregate()).reliability
  const modelAttempts = Math.max(0, modelStats.attempted)
  const providerOnlyAttempts = providerOnlyStats.attempted
  const priorAttempts = 8
  const modelReliability = modelAttempts > 0 ? modelEstimate.conservativeReliability : prior
  const providerReliability = providerOnlyAttempts > 0 ? providerEstimate.conservativeReliability : prior
  const reliabilityDenominator = modelAttempts + providerOnlyAttempts + priorAttempts
  const reliability = reliabilityDenominator > 0
    ? (modelReliability * modelAttempts +
      providerReliability * providerOnlyAttempts +
      prior * priorAttempts) / reliabilityDenominator
    : prior
  const reliabilityConfidence = (modelAttempts + providerOnlyAttempts) / reliabilityDenominator
  const explorationConfidence = modelAttempts / (modelAttempts + priorAttempts)

  // Capacity evidence follows the declared quota domain, not provider identity:
  // per-model windows must never borrow a sibling model's independent limit.
  const capacityStats = modelStats.rateLimitSamples > 0
    ? modelStats
    : bucketObserved ?? emptyOperationalAggregate()
  const capacitySamples = Math.max(0, capacityStats.rateLimitSamples)
  const tokensBeforeRateLimit = Math.max(0, capacityStats.tokensBeforeRateLimitTotal)
  const tasksBeforeRateLimit = Math.max(0, capacityStats.tasksBeforeRateLimitTotal)
  const averageTokensBeforeRateLimit = capacitySamples > 0
    ? tokensBeforeRateLimit / capacitySamples
    : undefined
  const averageTasksBeforeRateLimit = capacitySamples > 0
    ? tasksBeforeRateLimit / capacitySamples
    : undefined
  const observedCapacity = averageTokensBeforeRateLimit === undefined || averageTasksBeforeRateLimit === undefined
    ? 0.5
    : 0.7 * logScale(averageTokensBeforeRateLimit, 100_000) +
      0.3 * logScale(averageTasksBeforeRateLimit, 2)
  const rateLimitConfidence = capacitySamples / (capacitySamples + 3)
  const sustainableCapacity = 0.5 * (1 - rateLimitConfidence) +
    observedCapacity * rateLimitConfidence

  const contextScore = model.context === undefined ? 0.5 : logScale(model.context, 100_000)
  const outputScore = model.output === undefined ? 0.5 : logScale(model.output, 4_000)
  const scoreBreakdown = {
    reliability,
    context: contextScore,
    output: outputScore,
    sustainableCapacity,
  }
  const score = 100 * (
    reliability * 0.45 +
    contextScore * 0.25 +
    outputScore * 0.10 +
    sustainableCapacity * 0.20
  )
  return {
    model: model.model,
    provider: model.provider,
    score,
    ...(model.context === undefined ? {} : { context: model.context }),
    ...(model.output === undefined ? {} : { output: model.output }),
    ...(model.tpm === undefined ? {} : { tpm: model.tpm }),
    reliability,
    reliabilityConfidence,
    explorationConfidence,
    capacityConfidence: rateLimitConfidence,
    scoreBreakdown,
  }
}

export function scoreDiscoveredModels(
  models: readonly DiscoveredPoolModel[],
  statistics: {
    models: Record<string, OperationalAggregate>
    providers?: Record<string, OperationalAggregate>
    buckets?: Record<string, OperationalAggregate>
  },
  providerPolicies: Readonly<Record<string, ProviderQuotaPolicy>> = {},
): ScoredPoolCandidate[] {
  return models
    .map(model => {
      const domain = providerQuotaDomain(model.provider, model.model, providerPolicies[model.provider])
      return scoreDiscoveredModel(
        model,
        statistics.models[model.model],
        statistics.providers?.[model.provider],
        statistics.buckets?.[domain],
      )
    })
    .filter((candidate): candidate is ScoredPoolCandidate => candidate !== undefined)
    .sort((a, b) => b.score - a.score || a.model.localeCompare(b.model))
}
