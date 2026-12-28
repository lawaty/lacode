import { tool } from "@opencode-ai/plugin"
import { z } from "zod"
import type { WorkerRepository } from "../../../worker-lifecycle/application/ports.ts"
import { projectWorkerTimeline } from "../../domain/timeline.ts"

export function createWorkerStatusTool(repository: WorkerRepository) {
  return tool({
    description: "Show the latest delegated-worker timeline for this parent session, distinguishing LaCode-managed workers from native Task children.",
    args: {
      include_terminal: z.boolean().default(true),
      limit: z.number().int().min(1).max(100).default(25).describe("Maximum number of recent workers to show."),
    },
    execute: async (args, ctx) => {
      const workers = (await repository.list()).filter(worker => worker.targetId === ctx.sessionID && worker.role === "delegated")
      const visible = args.include_terminal ? workers : workers.filter(worker =>
        worker.status !== "completed" && worker.status !== "failed" && worker.status !== "stopped",
      )
      if (!visible.length) return "No LaCode workers are registered for this session."
      const timeline = projectWorkerTimeline(visible).slice(-args.limit)
      return timeline.map(event => {
        const worker = visible.find(item => item.id === event.workerId)!
        return [
          worker.status.toUpperCase() + " — " + (worker.handoff?.description ?? "Native Task child"),
          "task_id: " + worker.reference.sessionHandle,
          "agent: " + worker.agent,
          "model: " + worker.actualModel,
          "control: " + (worker.handoff ? "LaCode worker control" : "OpenCode native Task control"),
          "updated: " + new Date(event.at).toISOString(),
          worker.terminalReason ? "reason: " + worker.terminalReason : "",
        ].filter(Boolean).join("\n")
      }).join("\n\n---\n\n")
    },
  })
}
