import {
  emptyOperationalAggregate,
  estimateOperationalSuitability,
  type OperationalAggregate,
} from "./operational-statistics.ts"
import type { PoolCandidate } from "./pool-selection.ts"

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
 * a reasoning or code-quality benchmark. Unknown capacity remains neutral;
 * confidence grows only when actual rate-limit observations accumulate.
 */
export function scoreDiscoveredModel(
  model: DiscoveredPoolModel,
  observed?: OperationalAggregate,
): ScoredPoolCandidate | undefined {
  if (!model.model.includes("/") || model.status && model.status !== "active") return
  if (model.inputText === false || model.outputText === false) return
  if (model.inputAudio || model.outputAudio || model.outputImage || model.outputVideo) return
  if (model.toolCall === false) return
  if (model.context !== undefined && (!Number.isFinite(model.context) || model.context < 100_000)) return
  if (model.output !== undefined && (!Number.isFinite(model.output) || model.output <= 0)) return

  const stats = observed ?? emptyOperationalAggregate()
  const estimate = estimateOperationalSuitability(stats)
  const contextScore = model.context === undefined ? 0.5 : logScale(model.context, 100_000)
  const outputScore = model.output === undefined ? 0.5 : logScale(model.output, 4_000)
  const observedCapacity = estimate.averageTokensBeforeRateLimit === undefined
    ? 0.5
    : logScale(estimate.averageTokensBeforeRateLimit, 100_000)
  const sustainableCapacity = 0.5 * (1 - estimate.rateLimitConfidence) +
    observedCapacity * estimate.rateLimitConfidence
  const reliability = estimate.conservativeReliability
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
    reliabilityConfidence: estimate.reliabilityConfidence,
    capacityConfidence: estimate.rateLimitConfidence,
    scoreBreakdown,
  }
}

export function scoreDiscoveredModels(
  models: readonly DiscoveredPoolModel[],
  statistics: { models: Record<string, OperationalAggregate> },
): ScoredPoolCandidate[] {
  return models
    .map(model => scoreDiscoveredModel(model, statistics.models[model.model]))
    .filter((candidate): candidate is ScoredPoolCandidate => candidate !== undefined)
    .sort((a, b) => b.score - a.score || a.model.localeCompare(b.model))
}
