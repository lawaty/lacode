import { tool } from "@opencode-ai/plugin"
import { z } from "zod"
import type { WorkerRepository } from "../../../worker-lifecycle/application/ports.ts"

export function createWorkerStatusTool(repository: WorkerRepository) {
  return tool({
    description: "Show the current LaCode-managed workers for this parent session. This is a live status view, not a historical timeline.",
    args: {
      include_terminal: z.boolean().default(false),
      limit: z.number().int().min(1).max(100).default(25).describe("Maximum number of workers to show."),
    },
    execute: async (args, ctx) => {
      const workers = (await repository.list())
        .filter(worker => worker.targetId === ctx.sessionID && worker.role === "delegated")
        .filter(worker => args.include_terminal || !["completed", "failed", "stopped"].includes(worker.status))
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .slice(0, args.limit)
      if (!workers.length) return "No matching LaCode workers are registered for this session."
      return workers.map(worker => [
        worker.status.toUpperCase() + " — " + (worker.handoff?.description ?? "Delegated worker"),
        "session: " + worker.reference.sessionHandle,
        "agent: " + worker.agent,
        "model: " + worker.actualModel,
        "updated: " + new Date(worker.updatedAt).toISOString(),
        worker.terminalReason ? "reason: " + worker.terminalReason : "",
      ].filter(Boolean).join("\n")).join("\n\n")
    },
  })
}
