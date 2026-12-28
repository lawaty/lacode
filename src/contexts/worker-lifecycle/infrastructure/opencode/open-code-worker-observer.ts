import type { PluginInput } from "@opencode-ai/plugin"
import type { Event } from "@opencode-ai/sdk"
import { fingerprint } from "../../domain/action.ts"
import type { FailureCause } from "../../domain/failure-recurrence.ts"
import type { Worker } from "../../domain/worker.ts"
import type { WorkerRepository } from "../../application/ports.ts"
import type { createWorkerLifecycle } from "../../application/create-worker-lifecycle.ts"

type Client = PluginInput["client"]
type Lifecycle = Awaited<ReturnType<typeof createWorkerLifecycle>>
type SessionInfo = { id: string; parentID?: string; title?: string }

function classifyFailure(error: unknown): FailureCause {
  if (!error || typeof error !== "object") return "unknown"
  const value = error as { name?: string; data?: { message?: string; statusCode?: number; responseBody?: string } }
  const name = value.name ?? ""
  const message = `${value.data?.message ?? ""} ${value.data?.responseBody ?? ""}`.toLowerCase()
  if (name === "MessageAbortedError") return "aborted"
  if (value.data?.statusCode === 429 || /rate.?limit|too many requests/.test(message)) return "rate-limit"
  if (/quota|billing|usage limit|insufficient credits/.test(message)) return "quota-exhausted"
  if (/timeout|timed out/.test(message)) return "timeout"
  if (/provider|authentication|unauthorized|forbidden/.test(message) || name === "ProviderAuthError" || name === "APIError") return "provider-error"
  if (/empty response|no content/.test(message)) return "empty-response"
  return "unknown"
}

export class OpenCodeWorkerObserver {
  constructor(
    private client: Client,
    private directory: string,
    private repository: WorkerRepository,
    private lifecycle: Lifecycle,
    private log: (message: string, extra?: Record<string, unknown>) => Promise<void>,
  ) {}

  private workerId(sessionID: string) { return `opencode:${sessionID}` }

  private async find(sessionID: string): Promise<Worker | undefined> {
    return this.repository.findBySession(sessionID)
  }

  private async register(info: SessionInfo): Promise<Worker | undefined> {
    if (!info.parentID) return
    return this.lifecycle.register({
      id: this.workerId(info.id),
      targetId: info.parentID,
      reference: { runtime: "opencode", sessionHandle: info.id },
      agent: "unknown",
      actualModel: "unknown",
    })
  }

  private async updateModel(worker: Worker, providerID: string, modelID: string) {
    const model = providerID && modelID ? `${providerID}/${modelID}` : "unknown"
    if (model !== "unknown" && model !== worker.actualModel) return this.lifecycle.setActualModel(worker.id, model)
    return worker
  }

  private async fail(worker: Worker, cause: FailureCause) {
    const current = await this.repository.find(worker.id)
    if (!current) return
    await this.lifecycle.recordFailure({
      workerId: current.id,
      targetId: current.targetId,
      actualModel: current.actualModel,
      cause,
      occurredAt: Date.now(),
    })
    await this.log("Worker paused after execution failure", { workerId: current.id, cause, model: current.actualModel })
  }

  private async observeToolPart(part: Extract<Event, { type: "message.part.updated" }>["properties"]["part"]) {
    if (part.type !== "tool") return
    const worker = await this.find(part.sessionID)
    if (!worker) return
    if (part.state.status === "completed") {
      const result = await this.lifecycle.observeAction({
        workerId: worker.id,
        callId: part.callID,
        tool: part.tool,
        input: part.state.input,
        outputFingerprint: fingerprint(part.state.output),
        completed: true,
      })
      if (result.kind === "trip") {
        await this.log("Worker stopped by action recurrence protection", {
          workerId: worker.id,
          recurrence: result.recurrence.kind,
          period: result.recurrence.period,
          repetitions: result.recurrence.repetitions,
          stopped: result.stopped,
        })
      } else {
        await this.lifecycle.progress(worker.id, true)
      }
    } else if (part.state.status === "error") {
      await this.fail(worker, "tool-error")
    }
  }

  private async observeMessage(info: Extract<Event, { type: "message.updated" }>["properties"]["info"]) {
    if (info.role !== "assistant") return
    const worker = await this.find(info.sessionID)
    if (!worker) return
    const updated = await this.updateModel(worker, info.providerID, info.modelID)
    // Provider/session failures are recorded from the authoritative session.error
    // event below; message.updated may be emitted repeatedly while the same
    // assistant message is being finalized.
    if (info.error) return
    if (info.time.completed !== undefined && info.tokens.output > 0) {
      await this.lifecycle.progress(updated.id, true)
    }
  }

  async onEvent(event: Event): Promise<void> {
    switch (event.type) {
      case "session.created":
      case "session.updated": {
        const worker = await this.register(event.properties.info)
        if (worker) await this.log("Worker session discovered", { workerId: worker.id, parentID: worker.targetId })
        break
      }
      case "message.part.updated": {
        const part = event.properties.part
        if (part.type === "tool") {
          const worker = await this.find(part.sessionID)
          if (worker && (part.state.status === "pending" || part.state.status === "running")) {
            await this.lifecycle.progress(worker.id, false)
          }
          await this.observeToolPart(part)
        } else if (part.type === "text" || part.type === "reasoning") {
          const worker = await this.find(part.sessionID)
          if (worker) await this.lifecycle.progress(worker.id, Boolean(event.properties.delta || part.text))
        } else if (part.type === "step-finish") {
          const worker = await this.find(part.sessionID)
          if (worker) await this.lifecycle.progress(worker.id, true)
        }
        break
      }
      case "message.updated":
        await this.observeMessage(event.properties.info)
        break
      case "session.error": {
        if (!event.properties.sessionID) break
        const worker = await this.find(event.properties.sessionID)
        if (worker) await this.fail(worker, classifyFailure(event.properties.error))
        break
      }
      case "session.idle": {
        const worker = await this.find(event.properties.sessionID)
        if (worker && worker.status === "unknown" && worker.terminalReason?.includes("watchdog abort pending")) {
          await this.lifecycle.recordFailure({
            workerId: worker.id, targetId: worker.targetId, actualModel: worker.actualModel,
            cause: "timeout", occurredAt: Date.now(),
          })
          await this.log("Worker became idle after a watchdog abort request; marked stopped with its context retained", { workerId: worker.id })
        } else if (worker && worker.status !== "stopped" && worker.status !== "completed" && worker.status !== "failed" && worker.status !== "unknown") {
          await this.lifecycle.complete(worker.id)
          await this.log("Worker completed", { workerId: worker.id })
        }
        break
      }
      case "session.deleted": {
        const worker = await this.find(event.properties.info.id)
        if (worker && worker.status !== "completed" && worker.status !== "failed") {
          await this.lifecycle.transition(worker.id, "unknown", "OpenCode session was deleted before terminal state was observed")
        }
        break
      }
    }
  }

  async hydrate(): Promise<void> {
    const sessions = await this.client.session.list({ query: { directory: this.directory } })
    if (sessions.error) throw sessions.error
    for (const session of sessions.data ?? []) {
      if (!session.parentID) continue
      const worker = await this.register(session)
      if (!worker) continue
      const messages = await this.client.session.messages({
        path: { id: session.id },
        query: { directory: this.directory },
      })
      if (messages.error) {
        await this.log("Unable to restore worker message history", { workerId: worker.id, error: String(messages.error) })
        continue
      }
      for (const message of messages.data ?? []) {
        if (message.info.role === "assistant") {
          await this.updateModel(worker, message.info.providerID, message.info.modelID)
        }
        for (const part of message.parts) {
          if (part.type !== "tool" || part.state.status !== "completed") continue
          await this.observeToolPart({ type: "message.part.updated", properties: { part } } as Event)
        }
      }
    }
  }
}
