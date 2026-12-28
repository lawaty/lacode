import { tool } from "@opencode-ai/plugin"
import { z } from "zod"
import type { PluginInput } from "@opencode-ai/plugin"
import type { createDispatchCoordinator } from "../../application/create-dispatch-coordinator.ts"
import type { WorkerRepository } from "../../../worker-lifecycle/application/ports.ts"

type Client = PluginInput["client"]
type Coordinator = Awaited<ReturnType<typeof createDispatchCoordinator>>

export function createLaCodeDispatchTool(coordinator: Coordinator, client: Client, directory: string, workers: WorkerRepository) {
  return tool({
    description: [
      "Delegate a task through LaCode's ordered model pool.",
      "LaCode handles confirmed startup failures across eligible candidates and returns one durable worker receipt.",
      "Once a worker starts, do not dispatch duplicate work. Use task_id to resume the same worker and preserve its session context.",
      "The native task tool remains available for delegation that does not need LaCode routing.",
    ].join(" "),
    args: {
      subagent_type: z.string().min(1).describe("The OpenCode subagent name to run."),
      description: z.string().min(1).describe("A short description used in the child session title."),
      prompt: z.string().min(1).describe("The complete task instructions for the worker."),
      context: z.number().int().positive().optional().describe("Approximate context requirement in tokens."),
      provider: z.string().optional().describe("Optional provider preference."),
      task_id: z.string().min(1).optional().describe("Resume an existing LaCode-managed worker using its task_id. Native Task children must be resumed with OpenCode's native task tool."),
      background: z.boolean().default(true).describe("Run asynchronously and return a worker receipt; set false to wait for the result."),
    },
    execute: async (args, ctx) => {
      if (args.task_id) {
        const worker = await workers.findBySession(args.task_id)
        if (!worker) return "<task_error>No LaCode worker is registered for this task_id.</task_error>"
        if (worker.targetId !== ctx.sessionID) return "<task_error>This worker belongs to a different parent session.</task_error>"
        if (!worker.handoff) return "<task_native_control>This is an OpenCode native Task child. Resume it with the native Task tool and its original task_id; LaCode will not send a duplicate prompt.</task_native_control>"
        if (args.subagent_type !== worker.agent) return "<task_error>Resuming a LaCode worker must keep its original subagent_type: " + worker.agent + ".</task_error>"
      }
      const allowed = await ctx.ask({
        permission: "task",
        patterns: [args.subagent_type],
        always: [args.subagent_type],
        metadata: { description: args.description, subagent_type: args.subagent_type },
      })
      if (!allowed) return "<task_error>Subagent delegation was denied by the user or session permission policy.</task_error>"

      let parentVariant: string | undefined
      try {
        const messages = await client.session.messages({
          path: { id: ctx.sessionID },
          query: { directory },
        })
        const parentMessage = messages.data?.find(message => message.info.id === ctx.messageID)
        if (parentMessage?.info.role === "assistant") parentVariant = parentMessage.info.variant
      } catch {
        // The runtime can safely fall back to the parent agent's default variant.
      }

      const parentPermission = (ctx as unknown as {
        extra?: { session?: { permission?: Array<{ permission: string; pattern: string; action: "allow" | "ask" | "deny" }> }
      }).extra?.session?.permission
      const result = await coordinator.dispatch({
        id: `${ctx.sessionID}:${ctx.callID}`,
        parentSessionId: ctx.sessionID,
        parentMessageId: ctx.messageID,
        parentAgent: ctx.agent,
        ...(parentPermission ? { parentPermission } : {}),
        ...(parentVariant ? { parentVariant } : {}),
        description: args.description,
        prompt: args.prompt,
        subagentType: args.subagent_type,
        ...(args.context ? { neededContext: args.context } : {}),
        ...(args.provider ? { preferProvider: args.provider } : {}),
        ...(args.task_id ? { taskId: args.task_id } : {}),
        background: args.background,
      })

      if (result.kind === "failed") {
        const details = result.attempts.map(item => `${item.model}: ${item.reason}`).join("\n")
        return `<task_error>${result.reason}${details ? "\n" + details : ""}</task_error>`
      }
      if (result.kind === "unresolved") {
        return `<task_pending attempt_id="${result.attemptId}">${result.reason} Do not start a replacement task; retry reconciliation or resume the same task_id.</task_pending>`
      }
      const receipt = result.receipt
      if (receipt.output !== undefined && !receipt.background) {
        return `<task_result id="${receipt.taskId}" model="${receipt.model}">${receipt.output}</task_result>`
      }
      return `<task id="${receipt.taskId}" state="${receipt.status}" model="${receipt.model}" background="${receipt.background}">LaCode ${result.kind === "resumed" ? "resumed" : "dispatched"} the worker. Preserve this task_id to continue the same session; do not duplicate the task.</task>`
    },
  })
}
