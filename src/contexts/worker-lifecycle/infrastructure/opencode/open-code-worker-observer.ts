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
    private onModelSuccess: (model: string) => Promise<void> = async () => {},
  ) {}

  private workerId(sessionID: string) { return `opencode:${sessionID}` }

  private async find(sessionID: string): Promise<Worker | undefined> {
    return this.repository.findBySession(sessionID)
  }

  private notificationsInFlight = new Set<string>()

  async notifyPending(parentSessionId: string, parentKnownIdle = false): Promise<void> {
    if (this.notificationsInFlight.has(parentSessionId)) return
    this.notificationsInFlight.add(parentSessionId)
    try {
      if (!parentKnownIdle) {
        const status = await this.client.session.status({ query: { directory: this.directory } })
        if (status.error || status.data?.[parentSessionId]?.type === "busy") return
      }
      const all = await this.repository.list()
      const terminal = all.filter(worker =>
        worker.targetId === parentSessionId &&
        worker.handoff?.notifyOnCompletion &&
        worker.parentNotifiedAt === undefined &&
        (worker.status === "idle" || worker.status === "completed" || worker.status === "stopped" || worker.status === "failed"),
      )
      if (!terminal.length) return

      const parentMessages = await this.client.session.messages({
        path: { id: parentSessionId }, query: { directory: this.directory },
      })
      if (parentMessages.error) return
      const parentText = (parentMessages.data ?? []).flatMap(message =>
        message.parts.filter(part => part.type === "text" && part.text).map(part => part.text),
      ).join("\n")
      const pending: Worker[] = []
      for (const worker of terminal) {
        const marker = "[lacode-notification:" + worker.id + "]"
        if (parentText.includes(marker)) {
          await this.lifecycle.markParentNotified(worker.id)
          continue
        }
        if (worker.parentNotificationAttemptedAt !== undefined && Date.now() - worker.parentNotificationAttemptedAt < 30_000) continue
        pending.push(worker)
      }
      if (!pending.length) return

      const parentWorker = await this.find(parentSessionId)
      if (parentWorker?.role === "delegated" &&
        (parentWorker.status === "stopped" || parentWorker.status === "completed" || parentWorker.status === "failed" || parentWorker.status === "unknown")) {
        return
      }
      if (parentWorker?.role === "delegated" && (parentWorker.status === "waiting" || parentWorker.status === "idle")) {
        try {
          await this.lifecycle.resumeForChildResult(parentWorker.id)
        } catch (error) {
          await this.log("Parent worker is waiting for child output but capacity could not be restored", {
            workerId: parentWorker.id,
            error: error instanceof Error ? error.message : String(error),
          })
          return
        }
      }

      const sections: string[] = []
      for (const worker of pending) {
        await this.lifecycle.markParentNotificationAttempt(worker.id)
        let output = ""
        try {
          const messages = await this.client.session.messages({
            path: { id: worker.reference.sessionHandle },
            query: { directory: this.directory },
          })
          const lastAssistant = [...(messages.data ?? [])].reverse().find(message => message.info.role === "assistant")
          output = lastAssistant?.parts
            .filter(part => part.type === "text" && part.text)
            .map(part => part.text)
            .join("\n") ?? ""
        } catch {
          // Terminal reason is still useful when the session history is unavailable.
        }
        sections.push([
          "[lacode-notification:" + worker.id + "]",
          "Delegated worker " + worker.status + ": " + worker.handoff!.description,
          "task_id: " + worker.reference.sessionHandle,
          "model: " + worker.actualModel,
          worker.terminalReason ? "reason: " + worker.terminalReason : "",
          output ? "worker output:\n" + output.slice(0, 16_000) : "",
        ].filter(Boolean).join("\n"))
      }
      const parentAgent = pending[0]!.handoff!.parentAgent
      const parentVariant = pending[0]!.handoff!.parentVariant
      const api = this.client as unknown as {
        session: { promptAsync(input: unknown): Promise<{ error?: unknown }> }
      }
      const delivered = await api.session.promptAsync({
        path: { id: parentSessionId },
        query: { directory: this.directory },
        body: {
          agent: parentAgent,
          ...(parentVariant ? { variant: parentVariant } : {}),
          parts: [{ type: "text", text: "LaCode delegated work update. Review the result and decide what to do next.\n\n" + sections.join("\n\n---\n\n") }],
        },
      })
      if (delivered.error) {
        if (parentWorker?.role === "delegated") await this.lifecycle.waitForChild(parentWorker.id, "Parent result delivery is pending")
        await this.log("Unable to deliver delegated worker results to the parent session", {
          parentSessionId,
          error: String(delivered.error),
        })
        return
      }
      for (const worker of pending) await this.lifecycle.markParentNotified(worker.id)
      await this.log("Delivered completed delegated work to its parent session", {
        parentSessionId,
        workerIds: pending.map(worker => worker.id),
      })
    } finally {
      this.notificationsInFlight.delete(parentSessionId)
    }
  }

  async notifyAllPending(): Promise<void> {
    const workers = await this.repository.list()
    const parents = new Set(workers
      .filter(worker => worker.handoff?.notifyOnCompletion && worker.parentNotifiedAt === undefined &&
        (worker.status === "idle" || worker.status === "completed" || worker.status === "stopped" || worker.status === "failed"))
      .map(worker => worker.targetId))
    for (const parent of parents) await this.notifyPending(parent)
  }

  private async register(info: SessionInfo): Promise<Worker | undefined> {
    return this.lifecycle.register({
      id: this.workerId(info.id),
      targetId: info.parentID ?? info.id,
      reference: { runtime: "opencode", sessionHandle: info.id },
      agent: "unknown",
      actualModel: "unknown",
      role: info.parentID ? "delegated" : "root",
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
    await this.notifyPending(current.targetId)
  }

  private async correlateNativeTask(part: Extract<Event, { type: "message.part.updated" }>["properties"]["part"]) {
    if (part.type !== "tool" || part.tool !== "task" || part.state.status !== "completed") return
    const metadata = part.state.metadata ?? {}
    const taskHandle = typeof metadata.taskId === "string"
      ? metadata.taskId
      : typeof metadata.task_id === "string" ? metadata.task_id
      : part.state.output.match(/<task\b[^>]*\bid="([^"]+)"/i)?.[1]
    const childSessionID = typeof metadata.sessionId === "string"
      ? metadata.sessionId
      : typeof metadata.sessionID === "string" ? metadata.sessionID
      : part.state.output.match(/\bses_[A-Za-z0-9]+\b/)?.[0]
    if (!childSessionID || !taskHandle) return
    const child = await this.find(childSessionID)
    if (child) await this.lifecycle.attachTaskHandle(child.id, taskHandle)
  }

  private async observeToolPart(part: Extract<Event, { type: "message.part.updated" }>["properties"]["part"]) {
    if (part.type !== "tool") return
    await this.correlateNativeTask(part)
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
        await this.notifyPending(worker.targetId)
      } else {
        await this.lifecycle.progress(worker.id, true)
      }
    } else if (part.state.status === "error") {
      await this.fail(worker, "tool-error")
    }
  }

  private async observeMessage(info: Extract<Event, { type: "message.updated" }>["properties"]["info"]) {
    const worker = await this.find(info.sessionID)
    if (!worker) return
    if (info.role === "user") {
      if (worker.role === "root") {
        await this.lifecycle.resetActionHistory(worker.id)
        await this.lifecycle.clearFailureStreak(worker.targetId)
        await this.lifecycle.activate(worker.id)
      }
      return
    }
    const updated = await this.updateModel(worker, info.providerID, info.modelID)
    // Provider/session failures are recorded from the authoritative session.error
    // event below; message.updated may be emitted repeatedly while the same
    // assistant message is being finalized.
    if (info.error) return
    if (info.time.completed !== undefined && info.tokens.output > 0) {
      await this.lifecycle.progress(updated.id, true)
      await this.onModelSuccess(updated.actualModel)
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
            await this.lifecycle.toolStarted(worker.id, part.callID)
          } else if (worker) {
            await this.lifecycle.toolFinished(worker.id, part.callID)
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
      case "session.status": {
        if (event.properties.status.type !== "busy") break
        const worker = await this.find(event.properties.sessionID)
        if (worker?.role === "delegated" && (worker.status === "waiting" || worker.status === "idle")) {
          await this.lifecycle.resumeForChildResult(worker.id)
        } else if (worker) {
          await this.lifecycle.activate(worker.id)
        }
        break
      }
      case "session.idle": {
        const worker = await this.find(event.properties.sessionID)
        if (worker?.role === "root" && worker.status === "running") {
          await this.lifecycle.idle(worker.id)
        } else if (worker && worker.status === "unknown" && worker.terminalReason?.includes("abort pending")) {
          if (worker.terminalReason.includes("watchdog")) {
            await this.lifecycle.recordFailure({
              workerId: worker.id, targetId: worker.targetId, actualModel: worker.actualModel,
              cause: "timeout", occurredAt: Date.now(),
            })
          } else {
            await this.lifecycle.confirmStopped(worker.id, "Recurrence abort confirmed by idle session event; context retained")
          }
          await this.log("Worker became idle after an abort request; marked stopped with its context retained", { workerId: worker.id })
        } else if (worker?.role === "delegated" && worker.status !== "stopped" && worker.status !== "completed" && worker.status !== "failed" && worker.status !== "unknown") {
          const children = await this.repository.list()
          const pendingChildWork = children.some(child =>
            child.targetId === worker.reference.sessionHandle &&
            (
              child.status === "starting" || child.status === "running" || child.status === "handed-off" || child.status === "waiting" || child.status === "stopping" || child.status === "unknown" ||
              (child.handoff?.notifyOnCompletion && child.parentNotifiedAt === undefined &&
                (child.status === "idle" || child.status === "completed" || child.status === "stopped" || child.status === "failed"))
            ),
          )
          if (pendingChildWork) {
            await this.lifecycle.waitForChild(worker.id)
            await this.log("Parent worker is waiting for delegated child results", { workerId: worker.id })
          } else {
            await this.lifecycle.idle(worker.id)
            await this.log("Worker turn completed; session remains resumable", { workerId: worker.id })
          }
        }
        await this.notifyPending(event.properties.sessionID, true)
        if (worker?.role === "delegated") await this.notifyPending(worker.targetId)
        break
      }
      case "session.deleted": {
        const worker = await this.find(event.properties.info.id)
        if (worker && worker.status !== "completed" && worker.status !== "failed") {
          if (worker.role === "root") await this.lifecycle.complete(worker.id)
          else {
            await this.lifecycle.fail(worker.id, "OpenCode session was deleted before terminal state was observed")
            await this.notifyPending(worker.targetId)
          }
        }
        break
      }
    }
  }

  async hydrate(): Promise<void> {
    const sessions = await this.client.session.list({ query: { directory: this.directory } })
    if (sessions.error) throw sessions.error
    const listedSessions = sessions.data ?? []
    const knownSessionIds = new Set(listedSessions.map(session => session.id))
    const existingWorkers = await this.repository.list()
    for (const existing of existingWorkers) {
      if (existing.status === "running" || existing.status === "starting" || existing.status === "handed-off") {
        if (!knownSessionIds.has(existing.reference.sessionHandle)) {
          await this.lifecycle.transition(existing.id, "unknown", "Runtime session was not found during lifecycle recovery")
        }
      }
    }
    const statusResult = await this.client.session.status({ query: { directory: this.directory } })
    const statuses = statusResult.error ? {} : statusResult.data ?? {}
    for (const session of listedSessions) {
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
      const history = messages.data ?? []
      let lastUserIndex = 0
      for (let index = history.length - 1; index >= 0; index--) {
        if (history[index]?.info.role === "user") { lastUserIndex = index; break }
      }
      if (worker.role === "root") await this.lifecycle.resetActionHistory(worker.id)
      for (const message of history.slice(lastUserIndex)) {
        if (message.info.role === "assistant") {
          await this.updateModel(worker, message.info.providerID, message.info.modelID)
        }
        for (const part of message.parts) {
          if (part.type !== "tool") continue
          if (part.state.status === "pending" || part.state.status === "running") {
            await this.lifecycle.toolStarted(worker.id, part.callID)
          } else {
            await this.lifecycle.toolFinished(worker.id, part.callID)
            await this.observeToolPart({ type: "message.part.updated", properties: { part } } as Event)
          }
        }
      }
      const status = (statuses as Record<string, { type: string }>)[session.id]
      if (status?.type === "busy") {
        const current = await this.repository.find(worker.id)
        if (current?.role === "delegated" && (current.status === "waiting" || current.status === "idle")) {
          await this.lifecycle.resumeForChildResult(worker.id)
        } else await this.lifecycle.activate(worker.id)
      }
    }

    const allWorkers = await this.repository.list()
    for (const worker of allWorkers) {
      const status = (statuses as Record<string, { type: string }>)[worker.reference.sessionHandle]
      if (status?.type === "idle") {
        const current = await this.repository.find(worker.id)
        if (!current) continue
        if (current.role === "root" && current.status === "running") {
          await this.lifecycle.idle(current.id)
        } else if (current.role === "delegated" &&
          current.status !== "stopped" && current.status !== "completed" && current.status !== "failed" && current.status !== "unknown") {
          const pendingChildWork = allWorkers.some(child =>
            child.targetId === current.reference.sessionHandle &&
            (
              child.status === "starting" || child.status === "running" || child.status === "handed-off" || child.status === "waiting" || child.status === "stopping" || child.status === "unknown" ||
              (child.handoff?.notifyOnCompletion && child.parentNotifiedAt === undefined &&
                (child.status === "idle" || child.status === "completed" || child.status === "stopped" || child.status === "failed"))
            ),
          )
          if (pendingChildWork) await this.lifecycle.waitForChild(current.id)
          else await this.lifecycle.idle(current.id)
        }
      }
      if (worker.role === "delegated") await this.notifyPending(worker.targetId)
      await this.notifyPending(worker.reference.sessionHandle, status?.type === "idle")
    }
  }
}
