import { tool } from "@opencode-ai/plugin"
import { z } from "zod"
import type { PluginInput } from "@opencode-ai/plugin"
import type { createWorkerLifecycle } from "../../../worker-lifecycle/application/create-worker-lifecycle.ts"
import type { createDispatchCoordinator } from "../../../dispatch/application/create-dispatch-coordinator.ts"

type Client = PluginInput["client"]
type Lifecycle = Awaited<ReturnType<typeof createWorkerLifecycle>>
type Coordinator = Awaited<ReturnType<typeof createDispatchCoordinator>>

export function createWorkerControlTool(
  lifecycle: Lifecycle,
  coordinator: Coordinator,
  client: Client,
  directory: string,
) {
  return tool({
    description: "Pause or resume an existing LaCode worker without creating replacement work. Resume uses the same task_id and session context.",
    args: {
      action: z.enum(["pause", "resume"]),
      task_id: z.string().min(1).describe("The task_id returned by lacode_dispatch."),
      reason: z.string().optional().describe("Why the worker is being paused."),
    },
    execute: async (args, ctx) => {
      const worker = await lifecycle.findBySession(args.task_id)
      if (!worker) return "<worker_error>No LaCode worker is registered for this task_id.</worker_error>"
      if (worker.targetId !== ctx.sessionID) return "<worker_error>This worker belongs to a different parent session.</worker_error>"
      if (worker.role !== "delegated") return "<worker_error>Only delegated workers can be controlled through this tool; use OpenCode's native session controls for the root session.</worker_error>"
      if (!worker.handoff) return "<worker_native_control>This child was created by OpenCode's native Task tool, not lacode_dispatch. Use the native Task tool with its original task_id to resume it; LaCode worker control will not send a second prompt.</worker_native_control>"
      const allowed = await ctx.ask({
        permission: "task",
        patterns: [worker.agent],
        always: [worker.agent],
        metadata: { action: args.action, task_id: args.task_id, reason: args.reason ?? "" },
      })
      if (!allowed) return "<worker_error>Worker control was denied by the session permission policy.</worker_error>"
      if (args.action === "pause") {
        if (worker.status === "idle" || worker.status === "waiting" || worker.status === "stopped") {
          return "<worker_paused task_id=\"" + args.task_id + "\">The worker is already not executing (" + worker.status + "). Its session context is preserved.</worker_paused>"
        }
        if (worker.status === "completed" || worker.status === "failed") {
          return "<worker_terminal task_id=\"" + args.task_id + "\">This worker is already terminal (" + worker.status + ").</worker_terminal>"
        }
        const result = await lifecycle.stop(worker.id, args.reason?.trim() || "Paused by the owning agent")
        return result.stopped
          ? "<worker_paused task_id=\"" + args.task_id + "\">The same worker session was stopped and its context is preserved. Do not start replacement work unless the user decides to.</worker_paused>"
          : "<worker_pause_pending task_id=\"" + args.task_id + "\">The abort was not confirmed: " + (result.detail ?? "unknown runtime state") + ". Reconcile this same session before resuming.</worker_pause_pending>"
      }
      const session = await client.session.get({ path: { id: ctx.sessionID }, query: { directory } })
      if (session.error || !session.data) return "<worker_error>Unable to read the parent session before resuming the worker.</worker_error>"
      const messages = await client.session.messages({ path: { id: ctx.sessionID }, query: { directory } })
      if (messages.error) return "<worker_error>Unable to read the parent message before resuming the worker.</worker_error>"
      const parentMessage = [...(messages.data ?? [])].reverse().find(message => message.info.id === ctx.messageID)
      const result = await coordinator.dispatch({
        id: "resume:" + args.task_id + ":" + ctx.callID,
        parentSessionId: ctx.sessionID,
        parentMessageId: ctx.messageID,
        parentAgent: parentMessage?.info.agent ?? ctx.agent,
        ...(session.data?.permission ? { parentPermission: session.data.permission } : {}),
        ...(parentMessage?.info.variant ? { parentVariant: parentMessage.info.variant } : {}),
        description: "Resume existing worker",
        prompt: "Continue the existing task from its preserved session context. Do not repeat completed work.",
        subagentType: worker.agent,
        taskId: args.task_id,
        background: true,
      })
      if (result.kind === "failed") return "<worker_error>" + result.reason + "</worker_error>"
      if (result.kind === "unresolved") return "<worker_resume_pending>" + result.reason + "</worker_resume_pending>"
      return "<worker_resumed task_id=\"" + result.receipt.taskId + "\" model=\"" + result.receipt.model + "\">Resumed the same worker session.</worker_resumed>"
    },
  })
}
