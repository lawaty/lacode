import type { PluginInput } from "@opencode-ai/plugin"
import type { ModelSlot } from "../../model-capacity/domain/slot.ts"
import type { ModelFailureKind } from "../../model-capacity/domain/quota.ts"
import type { FailureCause } from "../../worker-lifecycle/domain/failure-recurrence.ts"
import type { Worker } from "../../worker-lifecycle/domain/worker.ts"
import type { DispatchRuntime } from "../application/ports.ts"
import type { DispatchAttemptRecord, DispatchRequest, DispatchReconciliation, DispatchStartResult } from "../domain/dispatch.ts"
import { deriveSubagentSessionPermission, isSubagentDepthAllowed, type PermissionRule } from "./subagent-permissions.ts"

type Client = PluginInput["client"]
type SessionInfo = {
  id: string
  parentID?: string
  title?: string
  metadata?: Record<string, unknown>
  permission?: PermissionRule[]
}
type AgentInfo = {
  name: string
  mode: "primary" | "subagent" | "all"
  permission?: PermissionRule[] | Record<string, unknown>
  model?: { providerID: string; modelID: string }
  variant?: string
}
type ModelRef = { providerID: string; modelID: string }

function normalizePermission(value: unknown): PermissionRule[] {
  if (Array.isArray(value)) {
    return value.filter((item): item is PermissionRule =>
      !!item && typeof item === "object" &&
      typeof (item as PermissionRule).permission === "string" &&
      typeof (item as PermissionRule).pattern === "string" &&
      ["allow", "ask", "deny"].includes((item as PermissionRule).action),
    )
  }
  if (!value || typeof value !== "object") return []
  const rules: PermissionRule[] = []
  for (const [permission, setting] of Object.entries(value as Record<string, unknown>)) {
    if (typeof setting === "string" && ["allow", "ask", "deny"].includes(setting)) {
      rules.push({ permission, pattern: "*", action: setting as PermissionRule["action"] })
    } else if (setting && typeof setting === "object") {
      for (const [pattern, action] of Object.entries(setting as Record<string, unknown>)) {
        if (typeof action === "string" && ["allow", "ask", "deny"].includes(action)) {
          rules.push({ permission, pattern, action: action as PermissionRule["action"] })
        }
      }
    }
  }
  return rules
}
type MessagePart = { type: string; text?: string; state?: { status?: string } }
type MessageInfo = {
  id: string
  role: "user" | "assistant"
  providerID?: string
  modelID?: string
  variant?: string
  time?: { created?: number }
  tokens?: { output?: number }
  error?: unknown
}
type MessageWithParts = { info: MessageInfo; parts: MessagePart[] }
type Api = {
  session: {
    get(input: unknown): Promise<{ data?: SessionInfo; error?: unknown }>
    create(input: unknown): Promise<{ data?: SessionInfo; error?: unknown }>
    promptAsync(input: unknown): Promise<{ data?: unknown; error?: unknown }>
    prompt(input: unknown): Promise<{ data?: MessageWithParts; error?: unknown }>
    list(input: unknown): Promise<{ data?: SessionInfo[]; error?: unknown }>
    messages(input: unknown): Promise<{ data?: MessageWithParts[]; error?: unknown }>
    status(input: unknown): Promise<{ data?: Record<string, { type: string }>; error?: unknown }>
    abort(input: unknown): Promise<{ data?: boolean; error?: unknown }>
  }
  app: { agents(input: unknown): Promise<{ data?: AgentInfo[]; error?: unknown }> }
  config: { get(input: unknown): Promise<{ data?: Record<string, unknown>; error?: unknown }> }
}

const modelRef = (value: string): ModelRef => {
  const [providerID, ...modelParts] = value.split("/")
  return { providerID, modelID: modelParts.join("/") }
}
const actualModel = (info: MessageInfo | undefined, fallback: string) =>
  info?.providerID && info.modelID ? `${info.providerID}/${info.modelID}` : fallback
const meaningful = (message: MessageWithParts | undefined) =>
  !!message && (message.parts.some(part => part.type === "tool" || (part.type === "text" && !!part.text?.trim())) || (message.info.tokens?.output ?? 0) > 0)
const outputText = (message: MessageWithParts | undefined) =>
  message?.parts.filter(part => part.type === "text" && part.text).map(part => part.text).join("\n") ?? ""

function safeFailureMessage(message: string): string {
  return message
    .replace(/Bearer\s+[^\s"'<>]+/gi, "Bearer [REDACTED]")
    .replace(/\b(?:sk|rk|pk)-[A-Za-z0-9_-]{12,}\b/gi, "[REDACTED]")
    .replace(/\bgh[pousr]_[A-Za-z0-9]{20,}\b/gi, "[REDACTED]")
    .replace(/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/gi, "[REDACTED]")
    .slice(0, 1000)
}

function errorDetails(error: unknown): { message: string; status?: number } {
  if (error instanceof Error) {
    const value = error as Error & { status?: number; data?: { statusCode?: number; message?: string } }
    return { message: safeFailureMessage(value.data?.message ?? value.message), status: value.data?.statusCode ?? value.status }
  }
  if (error && typeof error === "object") {
    const value = error as { message?: string; status?: number; statusCode?: number; data?: { message?: string; statusCode?: number } }
    return { message: safeFailureMessage(value.data?.message ?? value.message ?? "OpenCode request failed"), status: value.data?.statusCode ?? value.statusCode ?? value.status }
  }
  return { message: safeFailureMessage(String(error ?? "OpenCode request failed")) }
}

function classify(error: unknown): { cause: FailureCause; modelCause: ModelFailureKind } {
  const detail = errorDetails(error)
  const message = detail.message.toLowerCase()
  if (/daily|per.?day|day limit/.test(message) && /quota|usage|limit/.test(message)) {
    return { cause: "quota-exhausted", modelCause: "daily-quota" }
  }
  if (detail.status === 503 || /capacity exhausted|server overloaded|temporarily unavailable|server busy/.test(message)) {
    return { cause: "no-capacity", modelCause: "unavailable" }
  }
  if (detail.status === 429 || /rate.?limit|too many requests/.test(message)) return { cause: "rate-limit", modelCause: /quota|usage limit/.test(message) ? "quota" : "rate-limit" }
  if (/quota|billing|insufficient credits|usage limit/.test(message)) return { cause: "quota-exhausted", modelCause: "quota" }
  if (/model.*not found|unknown model/.test(message)) return { cause: "provider-error", modelCause: "model-missing" }
  if (detail.status === 401 || detail.status === 403 || /unauthorized|authentication|invalid api key/.test(message)) return { cause: "provider-error", modelCause: "auth" }
  if (/context length|context window|too many tokens/.test(message)) return { cause: "provider-error", modelCause: "context-overflow" }
  if (/timeout|timed out/.test(message)) return { cause: "timeout", modelCause: "timeout" }
  if (/empty response|no content/.test(message)) return { cause: "empty-response", modelCause: "empty-response" }
  if (detail.status && detail.status >= 400 && detail.status < 500) return { cause: "provider-error", modelCause: "provider-error" }
  return { cause: "provider-error", modelCause: "unknown" }
}

function confirmedClientRejection(error: unknown): boolean {
  const status = errorDetails(error).status
  return status !== undefined && status >= 400 && status < 500
}
function retryableModelFailure(error: unknown): boolean {
  const detail = errorDetails(error)
  const message = detail.message.toLowerCase()
  if (detail.status === 401 || detail.status === 404 || detail.status === 422 || detail.status === 429) return true
  if (detail.status === 403) return false
  if (detail.status === 400) return /model|quota|context|token|rate.?limit/.test(message)
  if (detail.status !== undefined && detail.status >= 500) return true
  return true
}

export class OpenCodeDispatchRuntime implements DispatchRuntime {
  private readonly api: Api
  constructor(private client: Client, private directory: string) {
    this.api = client as unknown as Api
  }

  private async parentContext(request: DispatchRequest) {
    const parent = await this.api.session.get({ path: { id: request.parentSessionId }, query: { directory: this.directory } })
    if (parent.error || !parent.data) throw new Error("Unable to read parent session permission context")
    const agentResult = await this.api.app.agents({ query: { directory: this.directory } })
    if (agentResult.error) throw agentResult.error
    const agent = agentResult.data?.find(item => item.name === request.subagentType)
    if (!agent) throw new Error(`Unknown subagent: ${request.subagentType}`)
    const configResult = await this.api.config.get({ query: { directory: this.directory } })
    if (configResult.error) throw configResult.error
    const config = configResult.data ?? {}
    const depthLimit = typeof config.subagent_depth === "number" ? config.subagent_depth : 1
    let depth = 0
    let cursor = parent.data
    while (cursor.parentID) {
      depth++
      const ancestor = await this.api.session.get({ path: { id: cursor.parentID }, query: { directory: this.directory } })
      if (ancestor.error || !ancestor.data) break
      cursor = ancestor.data
      if (depth > 64) throw new Error("Subagent ancestry exceeds the safety limit")
    }
    if (!isSubagentDepthAllowed(depth, depthLimit)) {
      throw new Error(`Maximum subagent depth (${depthLimit}) reached; delegate from a shallower session.`)
    }
    const experimental = config.experimental && typeof config.experimental === "object"
      ? config.experimental as Record<string, unknown> : {}
    const primaryTools = Array.isArray(experimental.primary_tools)
      ? experimental.primary_tools.filter((item): item is string => typeof item === "string") : []
    const parentPermission = request.parentPermission ?? parent.data.permission
    if (!Array.isArray(parentPermission)) {
      throw new Error("Parent session permission context is unavailable; refusing to create a subagent without inherited restrictions.")
    }
    const permission = deriveSubagentSessionPermission({
      parentSessionPermission: normalizePermission(parentPermission),
      subagentPermission: normalizePermission(agent.permission),
      primaryTools,
    })
    return { parent: parent.data, agent, permission }
  }

  private async parentVariant(request: DispatchRequest): Promise<string | undefined> {
    if (request.parentVariant) return request.parentVariant
    const messages = await this.api.session.messages({
      path: { id: request.parentSessionId }, query: { directory: this.directory },
    })
    if (messages.error) return
    const message = messages.data?.find(item => item.info.id === request.parentMessageId)
    return message?.info.role === "assistant" ? message.info.variant : undefined
  }

  private async progressAfter(sessionHandle: string, startedAt: number, fallbackModel: string) {
    const messages = await this.api.session.messages({
      path: { id: sessionHandle }, query: { directory: this.directory },
    })
    if (messages.error) return { kind: "unknown" as const, reason: errorDetails(messages.error).message }
    const relevant = (messages.data ?? []).filter(message =>
      message.info.role === "assistant" &&
      typeof message.info.time?.created === "number" &&
      message.info.time.created >= startedAt,
    )
    const message = [...relevant].reverse().find(meaningful)
    if (!message) return { kind: "none" as const }
    return {
      kind: "progress" as const,
      actualModel: actualModel(message.info, fallbackModel),
      output: outputText(message),
    }
  }

  private async sendPrompt(input: {
    sessionHandle: string
    agent: string
    model: string
    variant?: string
    prompt: string
    background: boolean
  }): Promise<DispatchStartResult> {
    const model = modelRef(input.model)
    const startedAt = Date.now()
    const body = {
      agent: input.agent,
      model,
      ...(input.variant ? { variant: input.variant } : {}),
      parts: [{ type: "text", text: input.prompt }],
    }
    const reference = { runtime: "opencode" as const, sessionHandle: input.sessionHandle, taskHandle: input.sessionHandle }
    const rejected = async (error: unknown): Promise<DispatchStartResult> => {
      const progress = await this.progressAfter(input.sessionHandle, startedAt, input.model)
      if (progress.kind === "progress") {
        return {
          kind: "started",
          reference,
          actualModel: progress.actualModel,
          meaningfulProgress: true,
          output: progress.output,
        }
      }
      if (progress.kind === "unknown") {
        return { kind: "ambiguous", reason: progress.reason }
      }
      if (confirmedClientRejection(error)) {
        const abort = await this.api.session.abort({
          path: { id: input.sessionHandle }, query: { directory: this.directory },
        }).catch(() => ({ data: false }))
        if (abort.data) {
          const failure = classify(error)
          return { kind: "rejected", reason: errorDetails(error).message, cause: failure.modelCause, retryable: retryableModelFailure(error) }
        }
      }
      return { kind: "ambiguous", reason: errorDetails(error).message }
    }

    if (input.background) {
      const result = await this.api.session.promptAsync({
        path: { id: input.sessionHandle },
        query: { directory: this.directory },
        body,
      })
      if (result.error) return rejected(result.error)
      return {
        kind: "started",
        reference,
        actualModel: input.model,
        meaningfulProgress: false,
      }
    }
    const result = await this.api.session.prompt({
      path: { id: input.sessionHandle },
      query: { directory: this.directory },
      body,
    })
    if (result.error) return rejected(result.error)
    const message = result.data
    return {
      kind: "started",
      reference,
      actualModel: actualModel(message?.info, input.model),
      meaningfulProgress: meaningful(message),
      output: outputText(message),
    }
  }

  async start(input: { request: DispatchRequest; slot: ModelSlot; attemptId: string }): Promise<DispatchStartResult> {
    let context: Awaited<ReturnType<OpenCodeDispatchRuntime["parentContext"]>>
    try {
      context = await this.parentContext(input.request)
    } catch (error) {
      const detail = errorDetails(error)
      const failure = classify(error)
      if (confirmedClientRejection(error) || /unknown subagent|maximum subagent depth/.test(detail.message.toLowerCase())) {
        return { kind: "rejected", reason: detail.message, cause: failure.modelCause, retryable: false }
      }
      return { kind: "rejected", reason: detail.message, cause: "provider-error", retryable: false }
    }
    const variant = await this.parentVariant(input.request)
    const model = modelRef(input.slot.model)
    const title = `[lacode:${input.attemptId}] ${input.request.description} (@${input.request.subagentType} subagent)`
    const created = await this.api.session.create({
      query: { directory: this.directory },
      body: {
        parentID: input.request.parentSessionId,
        title,
        agent: input.request.subagentType,
        model,
        permission: context.permission,
        metadata: {
          lacodeAttemptId: input.attemptId,
          parentSessionId: input.request.parentSessionId,
          subagentType: input.request.subagentType,
        },
      },
    })
    if (created.error || !created.data) {
      if (created.error && confirmedClientRejection(created.error)) {
        const failure = classify(created.error)
        return { kind: "rejected", reason: errorDetails(created.error).message, cause: failure.modelCause, retryable: retryableModelFailure(created.error) }
      }
      return { kind: "ambiguous", reason: errorDetails(created.error ?? "OpenCode did not return a created session").message }
    }
    return this.sendPrompt({
      sessionHandle: created.data.id,
      agent: input.request.subagentType,
      model: input.slot.model,
      variant,
      prompt: input.request.prompt,
      background: input.request.background,
    })
  }

  async reconcile(attempt: DispatchAttemptRecord): Promise<DispatchReconciliation> {
    let session
    const isResume = Boolean(attempt.sessionHandle)
    if (attempt.sessionHandle) {
      const result = await this.api.session.get({
        path: { id: attempt.sessionHandle },
        query: { directory: this.directory },
      })
      if (result.error || !result.data) {
        return { kind: "unknown", reason: result.error ? errorDetails(result.error).message : "The original worker session is no longer available." }
      }
      session = result.data
    } else {
      const sessions = await this.api.session.list({ query: { directory: this.directory } })
      if (sessions.error) return { kind: "unknown", reason: errorDetails(sessions.error).message }
      session = sessions.data?.find(item =>
        item.metadata?.lacodeAttemptId === attempt.id || item.title?.includes(`[lacode:${attempt.id}]`),
      )
    }
    if (!session) {
      if (isResume) return { kind: "not-started", reason: "The original worker session no longer exists; resume did not start." }
      if (Date.now() - attempt.createdAt < 15_000) return { kind: "unknown", reason: "OpenCode has not yet made the attempted child session visible; retry reconciliation without starting another worker." }
      return { kind: "not-started", reason: "No child session matching the durable dispatch attempt was found." }
    }
    const messages = await this.api.session.messages({
      path: { id: session.id }, query: { directory: this.directory },
    })
    if (messages.error) return { kind: "unknown", reason: errorDetails(messages.error).message }
    const statusResult = await this.api.session.status({ query: { directory: this.directory } })
    if (statusResult.error) return { kind: "unknown", reason: errorDetails(statusResult.error).message }
    const status = statusResult.data?.[session.id]?.type
    const history = messages.data ?? []
    const relevantHistory = isResume
      ? history.filter(message => typeof message.info.time?.created === "number" && message.info.time.created >= attempt.createdAt)
      : history
    const hasPrompt = isResume
      ? relevantHistory.some(message => message.info.role === "user")
      : history.some(message => message.info.role === "user")
    if (!hasPrompt && status !== "busy") {
      if (isResume) return { kind: "not-started", reason: "No new resume prompt was accepted by the existing session." }
      const abort = await this.api.session.abort({
        path: { id: session.id }, query: { directory: this.directory },
      }).catch(() => ({ data: false }))
      return abort.data
        ? { kind: "not-started", reason: "Child session was created but no prompt was accepted; the empty session was aborted." }
        : { kind: "unknown", reason: "Child session exists but prompt acceptance is unknown; preserving the claim and session reference." }
    }
    const assistant = [...relevantHistory].reverse().find(message => message.info.role === "assistant")
    const progress = relevantHistory.some(message => meaningful(message))
    return {
      kind: "started",
      reference: { runtime: "opencode", sessionHandle: session.id, taskHandle: session.id },
      actualModel: actualModel(assistant?.info, attempt.model),
      meaningfulProgress: progress,
      output: outputText(assistant),
    }
  }

  async resume(input: { request: DispatchRequest; worker: Worker }): Promise<DispatchStartResult> {
    const session = await this.api.session.get({
      path: { id: input.worker.reference.sessionHandle },
      query: { directory: this.directory },
    })
    if (session.error || !session.data) {
      const error = session.error ?? new Error("Worker session no longer exists")
      const failure = classify(error)
      return { kind: "rejected", reason: errorDetails(error).message, cause: failure.modelCause, retryable: retryableModelFailure(error) }
    }
    if (session.data.parentID !== input.worker.targetId) {
      return { kind: "rejected", reason: "The task_id does not belong to this parent session.", cause: "provider-error", retryable: false }
    }
    return this.sendPrompt({
      sessionHandle: input.worker.reference.sessionHandle,
      agent: input.worker.agent,
      model: input.worker.actualModel,
      variant: input.request.parentVariant,
      prompt: input.request.prompt,
      background: input.request.background,
    })
  }
}
