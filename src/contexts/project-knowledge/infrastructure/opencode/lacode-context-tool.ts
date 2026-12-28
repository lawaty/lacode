import { tool } from "@opencode-ai/plugin"
import { z } from "zod"
import type { PluginInput } from "@opencode-ai/plugin"
import type { createDispatchCoordinator } from "../../../dispatch/application/create-dispatch-coordinator.ts"

type Client = PluginInput["client"]
type Coordinator = Awaited<ReturnType<typeof createDispatchCoordinator>>

export function createLaCodeContextTool(
  coordinator: Coordinator,
  client: Client,
  directory: string,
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
      const session = await client.session.get({ path: { id: ctx.sessionID }, query: { directory } })
      if (session.error || !session.data) return "<context_error>Unable to read the parent session context.</context_error>"
      const messages = await client.session.messages({ path: { id: ctx.sessionID }, query: { directory } })
      const parentMessage = [...(messages.data ?? [])].reverse().find(message => message.info.id === ctx.messageID)
      const prompt = [
        "Maintain the six-file project navigation map under .lacode/context/ using the Cartographer instructions.",
        "Mode: " + args.mode,
        args.focus ? "Focus: " + args.focus : "",
        "Inspect the current source and authoritative project docs. Preserve disputed or unarchived knowledge. Never modify files outside .lacode/context/.",
      ].filter(Boolean).join("\n")
      const result = await coordinator.dispatch({
        id: "cartographer:manual:" + ctx.sessionID + ":" + ctx.callID,
        parentSessionId: ctx.sessionID,
        parentMessageId: ctx.messageID,
        parentAgent: parentMessage?.info.agent ?? ctx.agent,
        ...(session.data.permission ? { parentPermission: session.data.permission } : {}),
        ...(parentMessage?.info.variant ? { parentVariant: parentMessage.info.variant } : {}),
        description: "Cartographer " + args.mode,
        prompt,
        subagentType: "lacode-context",
        background: true,
      })
      if (result.kind === "failed") return "<context_error>" + result.reason + "</context_error>"
      if (result.kind === "unresolved") return "<context_pending attempt_id=\"" + result.attemptId + "\">" + result.reason + "</context_pending>"
      return "<context_task id=\"" + result.receipt.taskId + "\" mode=\"" + args.mode + "\">Cartographer task accepted. Keep this task ID to inspect its completion.</context_task>"
    },
  })
}
