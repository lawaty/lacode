import type { ModelSlot } from "./slot.ts"
import type { ModelCooldown } from "./routing.ts"
import type { QuotaState } from "./quota.ts"

export type CapacityClaim = {
  id: string
  slotIndex: number
  model: string
  quotaBucket: string
  ownerSession: string
  workerSession?: string
  acquiredAt: number
  heartbeatAt: number
  processId: string
  lastResort: boolean
}
export type PaidSpendWindow = { windowStart: number; cents: number }
export type PaidUsageLedgerEntry = { inputTokens: number; outputTokens: number; updatedAt: number }
export type ModelCapacityState = {
  version: 1
  slots: ModelSlot[]
  claims: CapacityClaim[]
  quota: QuotaState
  paidSpend: PaidSpendWindow
  paidUsage: Record<string, PaidUsageLedgerEntry>
}
export const emptyModelCapacityState = (): ModelCapacityState => ({
  version: 1,
  slots: [],
  claims: [],
  quota: { cooldowns: {}, strikes: {}, quarantined: [] },
  paidSpend: { windowStart: 0, cents: 0 },
  paidUsage: {},
})
export function activeClaims(state: ModelCapacityState, now: number, ttlMs = 10 * 60_000): CapacityClaim[] {
  return state.claims.filter(claim => now - claim.heartbeatAt < ttlMs)
}
export function currentPaidSpend(state: ModelCapacityState, now: number, windowMs = 60 * 60_000): PaidSpendWindow {
  if (now - state.paidSpend.windowStart >= windowMs) return { windowStart: now, cents: 0 }
  return { ...state.paidSpend }
}
