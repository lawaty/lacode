export type ExecutionOutcome = "completed" | "failed" | "aborted" | "stalled"

export type ExecutionObservation = {
  executionId: string
  model: string
  provider: string
  quotaBucket: string
  outcome: ExecutionOutcome
  inputTokens?: number
  outputTokens?: number
  durationMs?: number
  userIntervened?: boolean
  occurredAt: number
}

export type OperationalAggregate = {
  attempted: number
  completed: number
  failed: number
  aborted: number
  stalled: number
  inputTokens: number
  outputTokens: number
  durationMs: number
  userInterventions: number
  rateLimitEvents: number
  tokensBeforeRateLimitTotal: number
  tasksBeforeRateLimitTotal: number
  rateLimitSamples: number
  maxTokensBeforeRateLimit: number
  lastRateLimitedAt?: number
  lastObservedAt?: number
}

export type BucketPendingUsage = {
  tokens: number
  tasks: number
  models: Record<string, { tokens: number; tasks: number }>
  providers: Record<string, { tokens: number; tasks: number }>
}

export type OperationalStatistics = {
  models: Record<string, OperationalAggregate>
  providers: Record<string, OperationalAggregate>
  buckets: Record<string, OperationalAggregate>
  pendingByBucket: Record<string, BucketPendingUsage>
  processedExecutionIds: string[]
  processedRateLimitIds: string[]
}

export const emptyOperationalAggregate = (): OperationalAggregate => ({
  attempted: 0, completed: 0, failed: 0, aborted: 0, stalled: 0,
  inputTokens: 0, outputTokens: 0, durationMs: 0, userInterventions: 0,
  rateLimitEvents: 0, tokensBeforeRateLimitTotal: 0, tasksBeforeRateLimitTotal: 0,
  rateLimitSamples: 0, maxTokensBeforeRateLimit: 0,
})

export const emptyOperationalStatistics = (): OperationalStatistics => ({
  models: {}, providers: {}, buckets: {}, pendingByBucket: {},
  processedExecutionIds: [], processedRateLimitIds: [],
})

function aggregate(target: Record<string, OperationalAggregate>, key: string): OperationalAggregate {
  return target[key] ??= emptyOperationalAggregate()
}

function validateNonNegative(value: number | undefined, name: string): number {
  const normalized = value ?? 0
  if (!Number.isFinite(normalized) || normalized < 0) throw new Error(name + " must be a finite non-negative number")
  return normalized
}

export function recordExecution(
  current: OperationalStatistics | undefined,
  observation: ExecutionObservation,
): { statistics: OperationalStatistics; recorded: boolean } {
  if (!observation.executionId.trim() || !observation.model.trim() || !observation.provider.trim() || !observation.quotaBucket.trim()) {
    throw new Error("Execution identity, model, provider, and quota bucket are required")
  }
  if (!["completed", "failed", "aborted", "stalled"].includes(observation.outcome)) {
    throw new Error("Unsupported execution outcome")
  }
  const statistics = current ?? emptyOperationalStatistics()
  if (statistics.processedExecutionIds.includes(observation.executionId)) return { statistics, recorded: false }

  const inputTokens = validateNonNegative(observation.inputTokens, "inputTokens")
  const outputTokens = validateNonNegative(observation.outputTokens, "outputTokens")
  const durationMs = validateNonNegative(observation.durationMs, "durationMs")
  const targets = [
    aggregate(statistics.models, observation.model),
    aggregate(statistics.providers, observation.provider),
    aggregate(statistics.buckets, observation.quotaBucket),
  ]
  for (const target of targets) {
    target.attempted++
    target[observation.outcome]++
    target.inputTokens += inputTokens
    target.outputTokens += outputTokens
    target.durationMs += durationMs
    if (observation.userIntervened) target.userInterventions++
    target.lastObservedAt = Math.max(target.lastObservedAt ?? 0, observation.occurredAt)
  }

  const pending = statistics.pendingByBucket[observation.quotaBucket] ??= { tokens: 0, tasks: 0, models: {}, providers: {} }
  pending.models ??= {}
  pending.providers ??= {}
  const tokens = inputTokens + outputTokens
  pending.tokens += tokens
  pending.tasks++
  const modelPending = pending.models[observation.model] ??= { tokens: 0, tasks: 0 }
  modelPending.tokens += tokens
  modelPending.tasks++
  const providerPending = pending.providers[observation.provider] ??= { tokens: 0, tasks: 0 }
  providerPending.tokens += tokens
  providerPending.tasks++

  statistics.processedExecutionIds.push(observation.executionId)
  if (statistics.processedExecutionIds.length > 10_000) statistics.processedExecutionIds.splice(0, statistics.processedExecutionIds.length - 10_000)
  return { statistics, recorded: true }
}

function addRateLimitSample(target: OperationalAggregate, tokens: number, tasks: number, at: number) {
  target.tokensBeforeRateLimitTotal += tokens
  target.tasksBeforeRateLimitTotal += tasks
  target.rateLimitSamples++
  target.maxTokensBeforeRateLimit = Math.max(target.maxTokensBeforeRateLimit, tokens)
  target.lastRateLimitedAt = Math.max(target.lastRateLimitedAt ?? 0, at)
}

export function recordRateLimit(
  current: OperationalStatistics | undefined,
  input: { eventId: string; model: string; provider: string; quotaBucket: string; occurredAt: number },
): { statistics: OperationalStatistics; recorded: boolean } {
  if (!input.eventId.trim() || !input.model.trim() || !input.provider.trim() || !input.quotaBucket.trim()) {
    throw new Error("Rate-limit event identity, model, provider, and quota bucket are required")
  }
  const statistics = current ?? emptyOperationalStatistics()
  if (statistics.processedRateLimitIds.includes(input.eventId)) return { statistics, recorded: false }

  const pending = statistics.pendingByBucket[input.quotaBucket] ?? { tokens: 0, tasks: 0, models: {}, providers: {} }
  pending.models ??= {}
  pending.providers ??= {}
  const bucket = aggregate(statistics.buckets, input.quotaBucket)
  const provider = aggregate(statistics.providers, input.provider)
  const model = aggregate(statistics.models, input.model)
  bucket.rateLimitEvents++
  provider.rateLimitEvents++
  model.rateLimitEvents++
  if (pending.tasks > 0 || pending.tokens > 0) {
    addRateLimitSample(bucket, pending.tokens, pending.tasks, input.occurredAt)
  }
  const providerPending = pending.providers[input.provider] ?? { tokens: 0, tasks: 0 }
  if (providerPending.tasks > 0 || providerPending.tokens > 0) {
    addRateLimitSample(provider, providerPending.tokens, providerPending.tasks, input.occurredAt)
  }

  for (const [modelId, usage] of Object.entries(pending.models)) {
    if (usage.tasks > 0 || usage.tokens > 0) {
      addRateLimitSample(aggregate(statistics.models, modelId), usage.tokens, usage.tasks, input.occurredAt)
    }
  }
  statistics.pendingByBucket[input.quotaBucket] = { tokens: 0, tasks: 0, models: {}, providers: {} }
  statistics.processedRateLimitIds.push(input.eventId)
  if (statistics.processedRateLimitIds.length > 2_000) statistics.processedRateLimitIds.splice(0, statistics.processedRateLimitIds.length - 2_000)
  return { statistics, recorded: true }
}

export function operationalRates(value: OperationalAggregate) {
  return {
    completionRate: value.attempted ? value.completed / value.attempted : undefined,
    failureRate: value.attempted ? value.failed / value.attempted : undefined,
    interventionRate: value.attempted ? value.userInterventions / value.attempted : undefined,
    averageTokensPerRateLimit: value.rateLimitSamples
      ? value.tokensBeforeRateLimitTotal / value.rateLimitSamples : undefined,
    averageTasksPerRateLimit: value.rateLimitSamples
      ? value.tasksBeforeRateLimitTotal / value.rateLimitSamples : undefined,
    averageDurationMs: value.attempted ? value.durationMs / value.attempted : undefined,
  }
}


export type OperationalSuitabilityEstimate = {
  /** Shrunk completion estimate; small samples remain close to the prior. */
  reliability: number
  /** Conservative lower estimate used to avoid over-ranking small samples. */
  conservativeReliability: number
  /** How much the observed completion rate outweighs the prior. */
  reliabilityConfidence: number
  observedCompletionRate?: number
  averageTokensPerTask?: number
  averageDurationMs?: number
  averageTokensBeforeRateLimit?: number
  averageTasksBeforeRateLimit?: number
  rateLimitConfidence: number
}

/**
 * Produce confidence-aware operational evidence, not an intelligence score.
 * Priors are explicit and configurable; capacity is left unscored until real
 * rate-limit samples exist. The caller can compare these estimates across
 * similar task classes and combine them with independent quota topology.
 */
export function estimateOperationalSuitability(
  value: OperationalAggregate,
  options: {
    priorCompletionRate?: number
    priorAttempts?: number
    priorRateLimitSamples?: number
    conservativeZ?: number
  } = {},
): OperationalSuitabilityEstimate {
  const priorCompletionRate = Math.max(0, Math.min(1, options.priorCompletionRate ?? 0.75))
  const priorAttempts = Math.max(0, options.priorAttempts ?? 8)
  const priorRateLimitSamples = Math.max(0, options.priorRateLimitSamples ?? 3)
  const conservativeZ = Math.max(0, options.conservativeZ ?? 1.28)
  const attempts = Math.max(0, value.attempted)
  const completed = Math.max(0, Math.min(attempts, value.completed))
  const denominator = attempts + priorAttempts
  const reliability = denominator > 0
    ? (completed + priorCompletionRate * priorAttempts) / denominator
    : priorCompletionRate
  const reliabilityConfidence = denominator > 0 ? attempts / denominator : 0
  const variance = denominator > 0 ? reliability * (1 - reliability) / (denominator + 1) : 0
  const conservativeReliability = Math.max(0, reliability - conservativeZ * Math.sqrt(variance))
  const rateLimitSamples = Math.max(0, value.rateLimitSamples)
  const rateLimitDenominator = rateLimitSamples + priorRateLimitSamples
  const result: OperationalSuitabilityEstimate = {
    reliability,
    conservativeReliability,
    reliabilityConfidence,
    rateLimitConfidence: rateLimitDenominator > 0 ? rateLimitSamples / rateLimitDenominator : 0,
  }
  if (attempts > 0) {
    result.observedCompletionRate = completed / attempts
    result.averageTokensPerTask = (value.inputTokens + value.outputTokens) / attempts
    result.averageDurationMs = value.durationMs / attempts
  }
  if (rateLimitSamples > 0) {
    result.averageTokensBeforeRateLimit = value.tokensBeforeRateLimitTotal / rateLimitSamples
    result.averageTasksBeforeRateLimit = value.tasksBeforeRateLimitTotal / rateLimitSamples
  }
  return result
}
