import { tool } from "@opencode-ai/plugin"
import { z } from "zod"
import type { PluginInput } from "@opencode-ai/plugin"
import type { WorkerRepository } from "../../../worker-lifecycle/application/ports.ts"
import { projectWorkerTimeline } from "../../domain/timeline.ts"

type Client = PluginInput["client"]
export function createWorkerStatusTool(repository: WorkerRepository, client: Client, directory: string) {
  return tool({
    description: "Show the current LaCode worker timeline for this parent session, including task IDs needed for pause or resume.",
    args: {
      include_terminal: z.boolean().default(true),
    },
    execute: async (args, ctx) => {
      const workers = (await repository.list()).filter(worker => worker.targetId === ctx.sessionID)
      const visible = args.include_terminal ? workers : workers.filter(worker =>
        worker.status !== "completed" && worker.status !== "failed" && worker.status !== "stopped",
      )
      if (!visible.length) return "No LaCode workers are registered for this session."
      const timeline = projectWorkerTimeline(visible)
      return timeline.map(event => {
        const worker = visible.find(item => item.id === event.workerId)!
        return [
          worker.status.toUpperCase() + " — " + worker.handoff?.description,
          "task_id: " + worker.reference.sessionHandle,
          "agent: " + worker.agent,
          "model: " + worker.actualModel,
          "updated: " + new Date(event.at).toISOString(),
          worker.terminalReason ? "reason: " + worker.terminalReason : "",
        ].filter(Boolean).join("\n")
      }).join("\n\n---\n\n")
    },
  })
}
