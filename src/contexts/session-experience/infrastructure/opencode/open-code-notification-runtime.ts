import type { PluginInput } from "@opencode-ai/plugin"
import type { NotificationRuntime } from "../../application/ports.ts"

type Client = PluginInput["client"]
export class OpenCodeNotificationRuntime implements NotificationRuntime {
  constructor(private client: Client, private directory: string) {}
  async isBusy(sessionId: string) {
    const status = await this.client.session.status({ query: { directory: this.directory } })
    if (status.error) throw status.error
    return status.data?.[sessionId]?.type === "busy"
  }
  async parentText(sessionId: string) {
    const messages = await this.client.session.messages({ path: { id: sessionId }, query: { directory: this.directory } })
    if (messages.error) throw messages.error
    return (messages.data ?? []).flatMap(message =>
      message.parts.filter(part => part.type === "text" && part.text).map(part => part.text),
    ).join("\n")
  }
  async workerOutput(sessionId: string, maxCharacters: number) {
    const messages = await this.client.session.messages({ path: { id: sessionId }, query: { directory: this.directory } })
    if (messages.error) throw messages.error
    const lastAssistant = [...(messages.data ?? [])].reverse().find(message => message.info.role === "assistant")
    const output = lastAssistant?.parts.filter(part => part.type === "text" && part.text).map(part => part.text).join("\n") ?? ""
    return output.slice(0, maxCharacters)
  }
  async send(input: { sessionId: string; agent: string; variant?: string; text: string }) {
    const api = this.client as unknown as {
      session: { promptAsync(input: unknown): Promise<{ error?: unknown }> }
    }
    const result = await api.session.promptAsync({
      path: { id: input.sessionId }, query: { directory: this.directory },
      body: { agent: input.agent, ...(input.variant ? { variant: input.variant } : {}), parts: [{ type: "text", text: input.text }] },
    })
    if (result.error) throw result.error
  }
}
