export type FailureCause =
  | "rate-limit" | "quota-exhausted" | "no-capacity" | "provider-error"
  | "timeout" | "aborted" | "tool-error" | "empty-response" | "unknown"
export type FailureObservation = {
  workerId: string
  targetId: string
  actualModel: string
  cause: FailureCause
  occurredAt: number
}
export type FailureDecision = {
  kind: "allow" | "block"
  fingerprint: string
  consecutiveFailures: number
  reason?: string
}
export type FailureStreak = {
  targetId: string
  actualModel: string
  cause: FailureCause
  count: number
  lastOccurredAt: number
}
export type FailurePolicySnapshot = { version: 1; streaks: FailureStreak[] }

export class FailureRecurrencePolicy {
  private streaks = new Map<string, FailureStreak>()
  constructor(private blockAt = 2) {
    if (!Number.isInteger(blockAt) || blockAt < 2) throw new Error("blockAt must be an integer >= 2")
  }
  record(event: FailureObservation): FailureDecision {
    if (!event.workerId.trim() || !event.targetId.trim() || !event.actualModel.trim()) throw new Error("Failure attribution requires worker, target, and actual model")
    if (!Number.isFinite(event.occurredAt) || event.occurredAt < 0) throw new Error("Failure timestamp must be non-negative")
    const targetId = event.targetId.trim()
    const actualModel = event.actualModel.trim().toLowerCase()
    const previous = this.streaks.get(targetId)
    const same = previous?.actualModel === actualModel && previous.cause === event.cause
    if (same && previous && event.occurredAt < previous.lastOccurredAt) throw new Error("Failure observations must be chronological")
    const count = same && previous ? previous.count + 1 : 1
    const streak = { targetId, actualModel, cause: event.cause, count, lastOccurredAt: event.occurredAt }
    this.streaks.set(targetId, streak)
    const signature = JSON.stringify([targetId, actualModel, event.cause])
    return count >= this.blockAt
      ? { kind: "block", fingerprint: signature, consecutiveFailures: count, reason: "The same target, actual model, and failure cause recurred; unchanged retry or resume is blocked." }
      : { kind: "allow", fingerprint: signature, consecutiveFailures: count }
  }
  recordSuccessfulProgress(targetId: string, actualModel: string) {
    const key = targetId.trim()
    const current = this.streaks.get(key)
    if (current?.actualModel === actualModel.trim().toLowerCase()) this.streaks.delete(key)
  }
  decisionFor(targetId: string, actualModel: string, cause: FailureCause): FailureDecision {
    const key = targetId.trim()
    const streak = this.streaks.get(key)
    const fingerprint = JSON.stringify([key, actualModel.trim().toLowerCase(), cause])
    const count = streak?.actualModel === actualModel.trim().toLowerCase() && streak.cause === cause ? streak.count : 0
    return count >= this.blockAt
      ? { kind: "block", fingerprint, consecutiveFailures: count, reason: "The same target, actual model, and failure cause recurred; unchanged retry or resume is blocked." }
      : { kind: "allow", fingerprint, consecutiveFailures: count }
  }
  clear(targetId: string) { this.streaks.delete(targetId.trim()) }
  snapshot(): FailurePolicySnapshot {
    return { version: 1, streaks: [...this.streaks.values()].map(streak => ({ ...streak })) }
  }
  restore(snapshot: FailurePolicySnapshot) {
    if (snapshot.version !== 1 || !Array.isArray(snapshot.streaks)) throw new Error("Unsupported failure-policy snapshot")
    this.streaks = new Map(snapshot.streaks.map(streak => [streak.targetId, { ...streak }] as const))
  }
}
