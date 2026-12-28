import type { Worker } from "../../worker-lifecycle/domain/worker.ts"

export type TimelineEvent = {
  id: string
  workerId: string
  at: number
  kind: "started" | "progress" | "waiting" | "idle" | "stopped" | "completed" | "failed"
  summary: string
  model: string
}
export function projectWorkerTimeline(workers: readonly Worker[]): TimelineEvent[] {
  return workers.map(worker => ({
    id: worker.id + ":" + worker.status + ":" + worker.updatedAt,
    workerId: worker.id,
    at: worker.updatedAt,
    kind: worker.status === "completed" ? "completed"
      : worker.status === "failed" ? "failed"
      : worker.status === "stopped" ? "stopped"
      : worker.status === "waiting" ? "waiting"
      : worker.status === "idle" ? "idle"
      : worker.status === "running" || worker.status === "starting" ? "progress" : "started",
    summary: worker.terminalReason ?? (worker.status === "waiting" ? "Waiting for delegated child work" : worker.status),
    model: worker.actualModel,
  })).sort((a, b) => a.at - b.at || a.id.localeCompare(b.id))
}
