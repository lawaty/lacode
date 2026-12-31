import type { PluginInput } from "@opencode-ai/plugin"
import type { Event } from "@opencode-ai/sdk"
import { fingerprint } from "../../domain/action.ts"
import type { FailureCause } from "../../domain/failure-recurrence.ts"
import type { Worker } from "../../domain/worker.ts"
import type { WorkerRepository } from "../../application/ports.ts"
import type { createWorkerLifecycle } from "../../application/create-worker-lifecycle.ts"

type Client = PluginInput["client"]
type Lifecycle = Awaited<ReturnType<typeof createWorkerLifecycle>>
type SessionInfo = {
  id: string
  parentID?: string
  title?: string
  agent?: string
  model?: { providerID?: string; modelID?: string }
}
type NotificationService = {
  notifyPending(parentSessionId: string): Promise<void>
  notifyAllPending(): Promise<void>
}

function sanitizeFailureMessage(value: string): string {
  return value
    .replace(/Bearer\s+[^\s"'<>]+/gi, "Bearer [REDACTED]")
    .replace(/\b(?:sk|rk|pk)-[A-Za-z0-9_-]{12,}\b/gi, "[REDACTED]")
    .replace(/\bgh[pousr]_[A-Za-z0-9]{20,}\b/gi, "[REDACTED]")
    .replace(/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/gi, "[REDACTED]")
    .slice(0, 1000)
}

function failureMessage(error: unknown): string {
  if (error && typeof error === "object") {
    const value = error as { message?: unknown; data?: { message?: unknown; responseBody?: unknown; statusCode?: unknown } }
    const message = typeof value.data?.message === "string" ? value.data.message
      : typeof value.data?.responseBody === "string" ? value.data.responseBody
      : typeof value.message === "string" ? value.message : "OpenCode session failed"
    const status = typeof value.data?.statusCode === "number" ? value.data.statusCode : undefined
    return sanitizeFailureMessage(status === undefined ? message : "HTTP " + status + ": " + message)
  }
  return sanitizeFailureMessage(String(error ?? "OpenCode session failed"))
}

function classifyFailure(error: unknown): FailureCause {
  if (!error || typeof error !== "object") return "unknown"
  const value = error as { name?: string; data?: { message?: string; statusCode?: number; responseBody?: string } }
  const name = value.name ?? ""
  const message = `${value.data?.message ?? ""} ${value.data?.responseBody ?? ""}`.toLowerCase()
  if (name === "MessageAbortedError") return "aborted"
  if (/quota|billing|usage limit|insufficient credits|daily limit|per.?day/.test(message)) return "quota-exhausted"
  if (value.data?.statusCode === 429 || /rate.?limit|too many requests/.test(message)) return "rate-limit"
  if (value.data?.statusCode === 503 || /capacity exhausted|server overloaded|temporarily unavailable|server busy/.test(message)) return "no-capacity"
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
    private onModelSuccess: (model: string, slotIndex?: number) => Promise<void> = async () => {},
    private onModelFailure: (model: string, cause: FailureCause, reason: string, slotIndex?: number) => Promise<void> = async () => {},
    private notifications?: NotificationService,
    private onExecution: (worker: Worker, outcome: "completed" | "failed" | "aborted" | "stalled") => Promise<void> = async () => {},
    private onRateLimit: (worker: Worker, cause: FailureCause) => Promise<void> = async () => {},
  ) {}

  private workerId(sessionID: string) { return `opencode:${sessionID}` }

  private async find(sessionID: string): Promise<Worker | undefined> {
    return this.repository.findBySession(sessionID)
  }

  private async recordExecution(worker: Worker, outcome: "completed" | "failed" | "aborted" | "stalled") {
    try { await this.onExecution(worker, outcome) }
    catch (error) {
      await this.log("Operational execution telemetry could not be persisted", {
        workerId: worker.id, model: worker.actualModel, outcome,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  async notifyPending(parentSessionId: string): Promise<void> {
    await this.notifications?.notifyPending(parentSessionId)
  }

  async notifyAllPending(): Promise<void> {
    await this.notifications?.notifyAllPending()
  }

  private async register(info: SessionInfo): Promise<Worker | undefined> {
    return this.lifecycle.register({
      id: this.workerId(info.id),
      targetId: info.parentID ?? info.id,
      reference: { runtime: "opencode", sessionHandle: info.id },
      agent: info.agent ?? "unknown",
      actualModel: info.model?.providerID && info.model.modelID
        ? info.model.providerID + "/" + info.model.modelID : "unknown",
      role: info.parentID ? "delegated" : "root",
    })
  }

  private async updateModel(worker: Worker, providerID: string, modelID: string) {
    const model = providerID && modelID ? `${providerID}/${modelID}` : "unknown"
    if (model !== "unknown" && model !== worker.actualModel) return this.lifecycle.setActualModel(worker.id, model)
    return worker
  }

  private async fail(worker: Worker, cause: FailureCause, reason = cause) {
    const current = await this.repository.find(worker.id)
    if (!current) return
    // Aborted events commonly follow an already-confirmed watchdog, recurrence,
    // or user stop. They are stop acknowledgements, not a new model failure.
    if (cause === "aborted" && (
      current.status === "stopped" ||
      (current.status === "unknown" && current.terminalReason?.includes("abort pending"))
    )) return
    // OpenCode can publish the same session.error more than once; do not
    // multiply cooldown strikes for one stopped execution.
    if (current.status === "stopped" && current.lastFailureCause === cause) return
    await this.recordExecution(current, cause === "aborted" ? "aborted" : cause === "timeout" ? "stalled" : "failed")
    if (cause === "rate-limit" || cause === "quota-exhausted") {
      try { await this.onRateLimit(current, cause) }
      catch (error) {
        await this.log("Operational rate-limit telemetry could not be persisted", {
          workerId: current.id, model: current.actualModel,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
    // Persist the affected slot/model cooldown before publishing the worker as stopped.
    // Dispatch may observe that terminal state and immediately refresh candidates.
    if (cause !== "aborted" && cause !== "tool-error") {
      try {
        await this.onModelFailure(current.actualModel, cause, reason, current.capacitySlotIndex)
      } catch (error) {
        await this.log("Model quota cooldown could not be persisted after worker failure", {
          workerId: current.id, model: current.actualModel,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
    await this.lifecycle.recordFailure({
      workerId: current.id,
      targetId: current.targetId,
      actualModel: current.actualModel,
      cause,
      occurredAt: Date.now(),
    })
    await this.log("Worker paused after execution failure", { workerId: current.id, cause, model: current.actualModel, reason })
    await this.notifyPending(current.targetId)
  }

  private async correlateNativeTask(part: Extract<Event, { type: "message.part.updated" }>["properties"]["part"]) {
    if (part.type !== "tool" || part.tool !== "task" || part.state.status !== "completed") return
    const metadata = part.state.metadata ?? {}
    const taskHandle = typeof metadata.jobId === "string"
      ? metadata.jobId
      : typeof metadata.taskId === "string" ? metadata.taskId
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
      await this.onModelSuccess(updated.actualModel, updated.capacitySlotIndex)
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
        if (worker) await this.fail(worker, classifyFailure(event.properties.error), failureMessage(event.properties.error))
        break
      }
      case "session.status": {
        if (event.properties.status.type !== "busy") break
        const worker = await this.find(event.properties.sessionID)
        if (!worker) break
        try {
          if (worker.role === "delegated" && (worker.status === "waiting" || worker.status === "idle")) {
            await this.lifecycle.resumeForChildResult(worker.id, true)
          } else {
            await this.lifecycle.activate(worker.id)
          }
        } catch (error) {
          const reason = "A busy session could not pass lifecycle/capacity reconciliation: " +
            (error instanceof Error ? error.message : String(error))
          await this.lifecycle.stop(worker.id, reason)
          await this.log("Stopped a busy worker that could not be safely reconciled", { workerId: worker.id, reason })
        }
        break
      }
      case "session.idle": {
        const worker = await this.find(event.properties.sessionID)
        if (worker?.role === "root" && worker.status === "running") {
          await this.lifecycle.idle(worker.id)
          if (worker.lastProgressAt !== undefined && worker.lastProgressAt >= worker.runStartedAt) {
            await this.recordExecution(worker, "completed")
          }
        } else if (worker?.role === "delegated" && worker.status === "unknown" && worker.terminalReason?.includes("Resume start is ambiguous")) {
          await this.lifecycle.idle(worker.id)
          await this.log("Ambiguous resume reconciled to an idle, resumable session", { workerId: worker.id })
        } else if (worker && worker.status === "unknown" && worker.terminalReason?.includes("abort pending")) {
          if (worker.terminalReason.includes("watchdog")) {
            await this.lifecycle.recordFailure({
              workerId: worker.id, targetId: worker.targetId, actualModel: worker.actualModel,
              cause: "timeout", occurredAt: Date.now(),
            })
            await this.recordExecution(worker, "stalled")
          } else {
            await this.lifecycle.confirmStopped(worker.id, "Recurrence abort confirmed by idle session event; context retained")
            await this.recordExecution(worker, "aborted")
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
            if (worker.lastProgressAt !== undefined && worker.lastProgressAt >= worker.runStartedAt) {
              await this.recordExecution(worker, "completed")
            }
            await this.log("Worker turn completed; session remains resumable", { workerId: worker.id })
          }
        }
        await this.notifyPending(event.properties.sessionID)
        if (worker?.role === "delegated") await this.notifyPending(worker.targetId)
        break
      }
      case "session.deleted": {
        const worker = await this.find(event.properties.info.id)
        if (worker && worker.status !== "completed" && worker.status !== "failed") {
          if (worker.role === "root") {
            await this.lifecycle.complete(worker.id)
            await this.recordExecution(worker, "completed")
          } else {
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
      if (
        existing.status === "running" || existing.status === "starting" || existing.status === "handed-off" ||
        existing.status === "waiting" || existing.status === "idle"
      ) {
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
        try {
          if (current?.role === "delegated" && (current.status === "waiting" || current.status === "idle")) {
            await this.lifecycle.resumeForChildResult(worker.id, true)
          } else {
            await this.lifecycle.activate(worker.id)
          }
        } catch (error) {
          const reason = "Hydration found a busy session whose lifecycle/capacity state could not be safely restored: " +
            (error instanceof Error ? error.message : String(error))
          await this.lifecycle.stop(worker.id, reason)
          await this.log("Stopped a busy worker that could not be safely reconciled during hydration", {
            workerId: worker.id, reason,
          })
        }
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
        } else if (current.role === "delegated" && current.status === "unknown" && current.terminalReason?.includes("Resume start is ambiguous")) {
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
