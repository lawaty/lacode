import { tool } from "@opencode-ai/plugin"
import { z } from "zod"
import type { createCartographerScheduler } from "../../application/create-cartographer-scheduler.ts"

type Scheduler = ReturnType<typeof createCartographerScheduler>

export function createLaCodeContextTool(
  scheduler: Scheduler,
  agentReady: () => boolean = () => true,
) {
  return tool({
    description: "Initialize, update, or review the project's concise .lacode/context navigation map using the restricted Cartographer subagent.",
    args: {
      mode: z.enum(["initialize", "update", "review"]).default("update"),
      focus: z.string().optional().describe("Optional area or changed files to focus the map review on."),
    },
    execute: async (args, ctx) => {
      if (!agentReady()) return "<context_error>LaCode's restricted Cartographer agent could not be installed because the project already defines the reserved lacode-context agent name.</context_error>"
      const allowed = await ctx.ask({
        permission: "task",
        patterns: ["lacode-context"],
        always: ["lacode-context"],
        metadata: { mode: args.mode, focus: args.focus ?? "" },
      })
      if (!allowed) return "<context_error>Cartographer dispatch was denied by the session permission policy.</context_error>"
      const result = await scheduler.manual(ctx.sessionID, args.mode, args.focus)
      if (result.kind === "failed") return "<context_error>" + result.reason + "</context_error>"
      if (result.kind === "unresolved") return "<context_pending>" + result.reason + "</context_pending>"
      if (result.kind === "skipped") return "<context_skipped>" + result.reason + "</context_skipped>"
      return "<context_task id=\"" + result.taskId + "\" mode=\"" + args.mode + "\">Cartographer task accepted. Keep this task ID to inspect its completion.</context_task>"
    },
  })
}
