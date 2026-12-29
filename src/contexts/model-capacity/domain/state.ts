import type { ModelSlot } from "./slot.ts"
import type { ModelCooldown } from "./routing.ts"
import type { QuotaState } from "./quota.ts"
import { emptyOperationalStatistics, type OperationalStatistics } from "./operational-statistics.ts"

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
  paidAllowanceCents?: number
}
export type PaidSpendWindow = { windowStart: number; cents: number }
export type PaidSpendEvent = { at: number; cents: number }
export type PaidUsageLedgerEntry = { inputTokens: number; outputTokens: number; updatedAt: number }
export type ModelCapacityState = {
  version: 1 | 2 | 3
  slots: ModelSlot[]
  claims: CapacityClaim[]
  quota: QuotaState
  paidSpend: PaidSpendWindow
  paidSpendEvents: PaidSpendEvent[]
  paidUsage: Record<string, PaidUsageLedgerEntry>
  operational: OperationalStatistics
}
export const emptyModelCapacityState = (): ModelCapacityState => ({
  version: 3,
  slots: [],
  claims: [],
  quota: { cooldowns: {}, strikes: {}, quarantined: [] },
  paidSpend: { windowStart: 0, cents: 0 },
  paidSpendEvents: [],
  paidUsage: {},
  operational: emptyOperationalStatistics(),
})
export function activeClaims(state: ModelCapacityState, now: number, ttlMs = 10 * 60_000): CapacityClaim[] {
  return state.claims.filter(claim => now - claim.heartbeatAt < ttlMs)
}
export function currentPaidSpend(state: ModelCapacityState, now: number, windowMs = 60 * 60_000): PaidSpendWindow {
  const events = state.paidSpendEvents ?? []
  const active = events.filter(event => event.at > now - windowMs && event.at <= now && Number.isFinite(event.cents) && event.cents >= 0)
  if (!events.length && state.paidSpend.cents > 0 && now - state.paidSpend.windowStart < windowMs) {
    return { ...state.paidSpend }
  }
  return {
    windowStart: active.reduce((earliest, event) => Math.min(earliest, event.at), now),
    cents: active.reduce((total, event) => total + event.cents, 0),
  }
}
