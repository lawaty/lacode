import type { Worker } from "./worker.ts"

export type WatchdogPolicy = {
  intervalMs: number
  minimumAgeMs: number
  silentIdleMs: number
  noProgressMs: number
}
export const DEFAULT_WATCHDOG_POLICY: WatchdogPolicy = {
  intervalMs: 30_000,
  minimumAgeMs: 5 * 60_000,
  silentIdleMs: 3 * 60_000,
  noProgressMs: 10 * 60_000,
}
export type WatchdogDecision =
  | { kind: "healthy" }
  | { kind: "stop"; reason: "silent" | "stalled"; ageMs: number; idleMs: number; noProgressMs: number }
  | { kind: "retry-stop"; ageMs: number; attempts: number }

export function evaluateWorker(worker: Worker, now: number, policy = DEFAULT_WATCHDOG_POLICY): WatchdogDecision {
  if (!Number.isFinite(now) || now < worker.updatedAt) throw new Error("Watchdog time must be monotonic")
  if (policy.intervalMs <= 0 || policy.minimumAgeMs <= 0 || policy.silentIdleMs <= 0 || policy.noProgressMs <= 0) {
    throw new Error("Watchdog policy values must be positive")
  }
  const ageMs = now - worker.createdAt
  const idleMs = now - worker.lastActivityAt
  const noProgressMs = now - (worker.lastProgressAt ?? worker.createdAt)
  if (worker.status === "unknown" && worker.terminalReason?.includes("watchdog abort pending")) {
    const sinceStop = now - (worker.stopRequestedAt ?? worker.updatedAt)
    return sinceStop >= policy.intervalMs
      ? { kind: "retry-stop", ageMs, attempts: worker.stopAttempts ?? 1 }
      : { kind: "healthy" }
  }
  if (worker.status !== "starting" && worker.status !== "running" && worker.status !== "handed-off") return { kind: "healthy" }
  if (ageMs < policy.minimumAgeMs) return { kind: "healthy" }
  if (idleMs >= policy.silentIdleMs) return { kind: "stop", reason: "silent", ageMs, idleMs, noProgressMs }
  if (noProgressMs >= policy.noProgressMs) return { kind: "stop", reason: "stalled", ageMs, idleMs, noProgressMs }
  return { kind: "healthy" }
}
