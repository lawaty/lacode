export type PaidReservePolicy = { centsPerSlotPerHour: number }
export type PaidReserveDecision = { allowed: boolean; budgetCents: number; spentCents: number; inFlightCents: number; remainingCents: number; reason: string }

export function normalizePaidReserve(value: unknown): PaidReservePolicy {
  if (value === false || value === 0) return { centsPerSlotPerHour: 0 }
  if (value === undefined || value === true) return { centsPerSlotPerHour: 5 }
  const cents = Number(value)
  return { centsPerSlotPerHour: Number.isFinite(cents) && cents > 0 ? cents : 0 }
}

export function evaluatePaidReserve(input: {
  policy: PaidReservePolicy
  paidSlotCount: number
  spentCents: number
  inFlightPaidClaims: number
  ordinaryCapacityAvailable: boolean
}): PaidReserveDecision {
  const budgetCents = input.policy.centsPerSlotPerHour * Math.max(0, Math.floor(input.paidSlotCount))
  const spentCents = Math.max(0, input.spentCents)
  const inFlightCents = Math.max(0, input.inFlightPaidClaims) * input.policy.centsPerSlotPerHour
  const remainingCents = Math.max(0, budgetCents - spentCents - inFlightCents)
  if (input.ordinaryCapacityAvailable) return { allowed: false, budgetCents, spentCents, inFlightCents, remainingCents, reason: "Ordinary or standby capacity is still routable." }
  if (budgetCents <= 0) return { allowed: false, budgetCents, spentCents, inFlightCents, remainingCents, reason: "Paid last-resort admission is disabled." }
  if (remainingCents <= 0) return { allowed: false, budgetCents, spentCents, inFlightCents, remainingCents, reason: "Rolling-hour paidReserve allowance is fully admitted or spent." }
  return { allowed: true, budgetCents, spentCents, inFlightCents, remainingCents, reason: "No ordinary capacity is routable and rolling-hour paidReserve headroom remains." }
}

export type PaidAssistantUsage = {
  input: number
  output: number
  models: string[]
  byModel?: Record<string, { input: number; output: number }>
}

export function assistantUsage(messages: Array<{
  info?: {
    role?: string
    providerID?: string
    modelID?: string
    tokens?: { input?: number; output?: number; reasoning?: number }
  }
}>): PaidAssistantUsage {
  let input = 0
  let output = 0
  const models = new Set<string>()
  const byModel: Record<string, { input: number; output: number }> = {}
  for (const message of messages) {
    if (message.info?.role !== "assistant") continue
    const tokens = message.info.tokens
    const model = message.info.providerID && message.info.modelID
      ? message.info.providerID + "/" + message.info.modelID
      : undefined
    const messageInput = Number(tokens?.input) || 0
    const messageOutput = (Number(tokens?.output) || 0) + (Number(tokens?.reasoning) || 0)
    input += messageInput
    output += messageOutput
    if (model) {
      models.add(model)
      byModel[model] ??= { input: 0, output: 0 }
      byModel[model]!.input += messageInput
      byModel[model]!.output += messageOutput
    }
  }
  return { input, output, models: [...models], byModel }
}

export function paidCostCents(input: {
  inputTokens: number
  outputTokens: number
  inputPrice: number
  outputPrice: number
}): number | undefined {
  const values = [input.inputTokens, input.outputTokens, input.inputPrice, input.outputPrice].map(Number)
  if (!values.every(value => Number.isFinite(value) && value >= 0)) return
  return Number((((values[0]! * values[2]! + values[1]! * values[3]!) / 1_000_000) * 100).toFixed(4))
}
