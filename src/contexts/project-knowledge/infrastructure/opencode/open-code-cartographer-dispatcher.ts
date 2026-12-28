import type { PluginInput } from "@opencode-ai/plugin"
import type { createDispatchCoordinator } from "../../../dispatch/application/create-dispatch-coordinator.ts"
import type { CartographerDispatchPort } from "../../application/ports.ts"

type Client = PluginInput["client"]
type Coordinator = Awaited<ReturnType<typeof createDispatchCoordinator>>

export class OpenCodeCartographerDispatcher implements CartographerDispatchPort {
  constructor(
    private client: Client,
    private directory: string,
    private coordinator: Coordinator,
    private agentName = "lacode-context",
  ) {}

  async dispatch(input: {
    parentSessionId: string
    changedFiles: string[]
    mode: "initialize" | "update" | "review"
    findings: string[]
    focus?: string
    attemptKey?: string
  }) {
    const session = await this.client.session.get({
      path: { id: input.parentSessionId }, query: { directory: this.directory },
    })
    if (session.error || !session.data) {
      return { kind: "failed" as const, reason: "Unable to read the parent session before scheduling Cartographer." }
    }
    const messages = await this.client.session.messages({
      path: { id: input.parentSessionId }, query: { directory: this.directory },
    })
    if (messages.error) return { kind: "failed" as const, reason: "Unable to read the parent message for Cartographer handoff." }
    const parentMessage = [...(messages.data ?? [])].reverse().find(message => message.info.role === "assistant")
    if (!parentMessage) return { kind: "failed" as const, reason: "No assistant message is available as the Cartographer parent context." }

    const result = await this.coordinator.dispatch({
      id: "cartographer:" + input.parentSessionId + ":" + parentMessage.info.id + (input.attemptKey ? ":" + input.attemptKey : ""),
      parentSessionId: input.parentSessionId,
      parentMessageId: parentMessage.info.id,
      parentAgent: parentMessage.info.agent ?? "build",
      ...(session.data.permission ? { parentPermission: session.data.permission } : {}),
      ...(parentMessage.info.variant ? { parentVariant: parentMessage.info.variant } : {}),
      description: "Refresh the project context map",
      prompt: [
        "Maintain the six-file project navigation map under .lacode/context/ using the Cartographer instructions.",
        "Mode: " + input.mode,
        ...(input.findings.length ? ["Current map findings:", ...input.findings.map(item => "- " + item)] : []),
        ...(input.focus ? ["Requested focus:", input.focus] : []),
        "Files changed since the last successful map run:",
        ...input.changedFiles.map(file => "- " + file),
        "Inspect only relevant files and immediate neighbors. Do not modify source or project documentation.",
        "If no material architectural or workflow knowledge changed, leave the map untouched.",
      ].join("\n"),
      subagentType: this.agentName,
      background: true,
    })
    if (result.kind === "failed") return { kind: "failed" as const, reason: result.reason }
    if (result.kind === "unresolved") return { kind: "unresolved" as const, reason: result.reason }
    return { kind: result.kind, taskId: result.receipt.taskId }
  }
}
