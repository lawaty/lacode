import { actionSignature, type ActionObservation, type ActionSignature } from "./action.ts"
export type ActionRecurrencePolicy = { identicalActionThreshold: number; cycleRepeatThreshold: number; maxHistory: number; cyclePeriods: readonly number[] }
export const DEFAULT_ACTION_RECURRENCE_POLICY: ActionRecurrencePolicy = { identicalActionThreshold: 6, cycleRepeatThreshold: 3, maxHistory: 24, cyclePeriods: [2,3] }
export type ActionRecurrence = { kind: "identical-action" | "action-cycle"; period: number; repetitions: number; signature: ActionSignature[] }
const key = (s: ActionSignature) => JSON.stringify(s)

export class ActionRecurrenceDetector {
  private history = new Map<string, ActionSignature[]>()
  private calls = new Map<string, Set<string>>()
  constructor(private policy = DEFAULT_ACTION_RECURRENCE_POLICY) {
    if (policy.identicalActionThreshold < 2 || policy.cycleRepeatThreshold < 2 || policy.maxHistory < 3 || policy.cyclePeriods.some(p => p < 2 || p > 3)) {
      throw new Error("Invalid action recurrence policy")
    }
  }
  observe(action: ActionObservation): ActionRecurrence | undefined {
    if (!action.completed) return
    const calls = this.calls.get(action.workerId) ?? new Set<string>()
    if (calls.has(action.callId)) return
    calls.add(action.callId)
    if (calls.size > this.policy.maxHistory * 16) calls.delete(calls.values().next().value!)
    this.calls.set(action.workerId,calls)
    const history = this.history.get(action.workerId) ?? []
    history.push(actionSignature(action))
    if (history.length > this.policy.maxHistory) history.shift()
    this.history.set(action.workerId,history)
    let run = 0
    for (let i=history.length-1;i>=0 && key(history[i]!)===key(history[history.length-1]!);i--) run++
    if (run >= this.policy.identicalActionThreshold) return { kind:"identical-action",period:1,repetitions:run,signature:[history[history.length-1]!] }
    for (const period of this.policy.cyclePeriods) {
      if (history.length < period*this.policy.cycleRepeatThreshold) continue
      const latest=history.slice(-period); let repeats=1
      for(let start=history.length-2*period;start>=0;start-=period) {
        const previous=history.slice(start,start+period)
        if(previous.length!==period || !previous.every((s,i)=>key(s)===key(latest[i]!))) break
        repeats++
      }
      if(repeats>=this.policy.cycleRepeatThreshold) return {kind:"action-cycle",period,repetitions:repeats,signature:latest}
    }
    return
  }
  forget(workerId:string) { this.history.delete(workerId); this.calls.delete(workerId) }
}
