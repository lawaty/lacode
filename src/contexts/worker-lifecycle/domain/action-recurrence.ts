import { actionSignature, type ActionObservation, type ActionSignature } from "./action.ts"
export type ActionRecurrencePolicy = { identicalActionThreshold: number; cycleRepeatThreshold: number; maxHistory: number; cyclePeriods: readonly number[] }
export const DEFAULT_ACTION_RECURRENCE_POLICY: ActionRecurrencePolicy = { identicalActionThreshold: 6, cycleRepeatThreshold: 3, maxHistory: 24, cyclePeriods: [2, 3] }
export type ActionRecurrence = { kind: "identical-action" | "action-cycle"; period: number; repetitions: number; signature: ActionSignature[] }
export type ActionDetectorSnapshot = { version: 1; history: Array<{ workerId: string; signatures: ActionSignature[]; callIds: string[] }> }
const key = (signature: ActionSignature) => JSON.stringify(signature)

export class ActionRecurrenceDetector {
  private history = new Map<string, ActionSignature[]>()
  private calls = new Map<string, Set<string>>()
  constructor(private policy = DEFAULT_ACTION_RECURRENCE_POLICY) {
    if (!Number.isInteger(policy.identicalActionThreshold) || policy.identicalActionThreshold < 2 ||
      !Number.isInteger(policy.cycleRepeatThreshold) || policy.cycleRepeatThreshold < 2 ||
      !Number.isInteger(policy.maxHistory) || policy.maxHistory < Math.max(3, ...policy.cyclePeriods.map(period => period * policy.cycleRepeatThreshold)) ||
      policy.cyclePeriods.length === 0 || new Set(policy.cyclePeriods).size !== policy.cyclePeriods.length ||
      policy.cyclePeriods.some(period => !Number.isInteger(period) || period < 2 || period > 3)) {
      throw new Error("Invalid action recurrence policy")
    }
  }
  observe(action: ActionObservation): ActionRecurrence | undefined {
    if (!action.completed || !action.callId || !action.workerId) return
    const calls = this.calls.get(action.workerId) ?? new Set<string>()
    if (calls.has(action.callId)) return
    calls.add(action.callId)
    if (calls.size > this.policy.maxHistory * 16) calls.delete(calls.values().next().value!)
    this.calls.set(action.workerId, calls)
    const history = this.history.get(action.workerId) ?? []
    history.push(actionSignature(action))
    if (history.length > this.policy.maxHistory) history.shift()
    this.history.set(action.workerId, history)
    const latest = history[history.length - 1]!
    let consecutive = 0
    for (let index = history.length - 1; index >= 0 && key(history[index]!) === key(latest); index--) consecutive++
    if (consecutive >= this.policy.identicalActionThreshold) {
      return { kind: "identical-action", period: 1, repetitions: consecutive, signature: [latest] }
    }
    for (const period of this.policy.cyclePeriods) {
      if (history.length < period * this.policy.cycleRepeatThreshold) continue
      const pattern = history.slice(-period)
      let repetitions = 1
      for (let start = history.length - 2 * period; start >= 0; start -= period) {
        const previous = history.slice(start, start + period)
        if (previous.length !== period || !previous.every((item, index) => key(item) === key(pattern[index]!))) break
        repetitions++
      }
      if (repetitions >= this.policy.cycleRepeatThreshold) {
        return { kind: "action-cycle", period, repetitions, signature: pattern }
      }
    }
    return
  }
  forget(workerId: string) { this.history.delete(workerId); this.calls.delete(workerId) }
  snapshot(): ActionDetectorSnapshot {
    return {
      version: 1,
      history: [...this.history.entries()].map(([workerId, signatures]) => ({
        workerId,
        signatures: signatures.map(signature => ({ ...signature })),
        callIds: [...(this.calls.get(workerId) ?? [])],
      })),
    }
  }
  restore(snapshot: ActionDetectorSnapshot) {
    if (snapshot.version !== 1 || !Array.isArray(snapshot.history)) throw new Error("Unsupported action-detector snapshot")
    this.history = new Map(snapshot.history.map(item => [item.workerId, item.signatures.slice(-this.policy.maxHistory)] as const))
    this.calls = new Map(snapshot.history.map(item => [item.workerId, new Set(item.callIds.slice(-this.policy.maxHistory * 16))] as const))
  }
}
