import type { PluginInput } from "@opencode-ai/plugin"
import type { createSessionNotificationService } from "../../application/create-session-notification-service.ts"
import { isInternalSessionTitle, isRecognizedSessionFailure } from "../../domain/session-notification-policy.ts"
import type { NotificationClaimStore } from "../../application/ports.ts"

type Client = PluginInput["client"]
type SessionNotifier = ReturnType<typeof createSessionNotificationService>
type SessionInfo = { id?: string; title?: string; parentID?: string }

function requestSet(map: Map<string, Set<string>>, sessionID: string, max = 500): Set<string> {
  if (!map.has(sessionID) && map.size >= max) map.delete(map.keys().next().value as string)
  const existing = map.get(sessionID) ?? new Set<string>()
  map.set(sessionID, existing)
  return existing
}

function shortText(value: unknown, max = 180): string {
  if (typeof value !== "string") return ""
  return value.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max)
}

export function createOpenCodeSessionNotificationObserver(options: {
  client: Client
  directory: string
  notifications: SessionNotifier
  isYoloEnabled: () => boolean
  isYoloPermission: (permission: string) => boolean
  claims: NotificationClaimStore
  hasActiveWorkers?: (sessionID: string) => Promise<boolean>
  log?: (message: string, extra?: Record<string, unknown>) => Promise<void>
}) {
  const active = new Set<string>()
  const observed = new Set<string>()
  const terminalNotified = new Set<string>()
  const turns = new Map<string, number>()
  const titles = new Map<string, string>()
  const questions = new Map<string, Set<string>>()
  const permissions = new Map<string, Set<string>>()
  const notifiedQuestions = new Set<string>()
  const permissionTimers = new Map<string, NodeJS.Timeout>()
  const permissionDetails = new Map<string, string[]>()
  const MAX_TRACKED = 500

  const boundSet = (set: Set<string>) => {
    while (set.size > MAX_TRACKED) set.delete(set.values().next().value as string)
  }
  const remember = (set: Set<string>, value: string) => {
    set.delete(value)
    set.add(value)
    boundSet(set)
  }
  const bumpTurn = (sessionID: string) => {
    turns.set(sessionID, (turns.get(sessionID) ?? 0) + 1)
    while (turns.size > MAX_TRACKED) turns.delete(turns.keys().next().value as string)
  }
  const rememberTitle = (sessionID: string, title: string) => {
    titles.delete(sessionID)
    titles.set(sessionID, title)
    while (titles.size > MAX_TRACKED) titles.delete(titles.keys().next().value as string)
  }
  const clearPermissionBatch = (sessionID: string) => {
    const timer = permissionTimers.get(sessionID)
    if (timer) clearTimeout(timer)
    permissionTimers.delete(sessionID)
    permissionDetails.delete(sessionID)
  }
  const sessionInfo = async (sessionID: string): Promise<SessionInfo | undefined> => {
    const result = await options.client.session.get({ path: { id: sessionID }, query: { directory: options.directory } })
    if (result.error) throw result.error
    const data = result.data as (SessionInfo & { session?: unknown }) | undefined
    if (data?.session && typeof data.session === "object") return data.session as SessionInfo
    return data
  }
  const isInternalSession = async (sessionID: string): Promise<boolean> => {
    const cached = titles.get(sessionID)
    if (cached) return isInternalSessionTitle(cached)
    const info = await sessionInfo(sessionID)
    if (info?.title) rememberTitle(sessionID, info.title)
    return isInternalSessionTitle(info?.title)
  }
  const isNestedSession = async (sessionID: string): Promise<boolean> => {
    const asking = await sessionInfo(sessionID)
    if (!asking?.parentID) return false
    const parent = await sessionInfo(asking.parentID)
    return Boolean(parent?.parentID)
  }
  const clearSession = (sessionID: string) => {
    active.delete(sessionID)
    observed.delete(sessionID)
    terminalNotified.delete(sessionID)
    turns.delete(sessionID)
    void options.claims.releaseCompletion(sessionID)
    titles.delete(sessionID)
    questions.delete(sessionID)
    permissions.delete(sessionID)
    clearPermissionBatch(sessionID)
    for (const key of notifiedQuestions) if (key.startsWith(sessionID + ":")) notifiedQuestions.delete(key)
  }

  const announcePermissionBatch = (sessionID: string) => {
    permissionTimers.delete(sessionID)
    const details = permissionDetails.get(sessionID) ?? []
    permissionDetails.delete(sessionID)
    if (!details.length) return
    const unique = [...new Set(details)]
    const first = unique[0] ?? "Permission request"
    const message = unique.length > 1 ? unique.length + " permission requests: " + first : first
    void (async () => {
      const key = "permission:" + sessionID + ":" + first
      if (!await options.claims.claimOnce(key)) return
      const requestIDs = [...(permissions.get(sessionID) ?? [])].filter(Boolean)
      const delivery = await options.notifications.notify({
        kind: "permission",
        detail: message,
        yoloEnabled: options.isYoloEnabled(),
        requestIDs,
        sessionID,
      })
      if (!delivery.delivered) {
        await options.claims.releaseOnce(key)
        return
      }
      const permissionReply = (["once", "always", "reject"] as const).find(action => action === delivery.action)
      if (permissionReply) {
        for (const requestID of requestIDs) {
          try {
            const reply = await options.client.permission.reply({ requestID, reply: permissionReply })
            if (reply.error) {
              const error = reply.error as { status?: unknown; response?: { status?: unknown }; cause?: { status?: unknown } }
              const status = error.response?.status ?? error.cause?.status ?? error.status
              if (status === 404) {
                permissions.get(sessionID)?.delete(requestID)
              } else {
                await options.log?.("Permission action from desktop notification could not be applied", {
                  sessionID, requestID, error: String(reply.error),
                })
              }
            } else {
              permissions.get(sessionID)?.delete(requestID)
            }
          } catch (error) {
            await options.log?.("Permission action from desktop notification failed", {
              sessionID, requestID, error: error instanceof Error ? error.message : String(error),
            })
          }
        }
        if (permissions.get(sessionID)?.size === 0) permissions.delete(sessionID)
      }
    })().catch(error => options.log?.("Permission notification batch failed", {
      sessionID, error: error instanceof Error ? error.message : String(error),
    }))
  }

  const onEvent = async (event: { type?: string; properties?: unknown }) => {
    try {
      const properties = (event.properties ?? {}) as Record<string, unknown>
      if (event.type === "session.status") {
        const sessionID = typeof properties.sessionID === "string" ? properties.sessionID : ""
        const status = properties.status as { type?: string } | undefined
        if (sessionID && status?.type === "busy") {
          remember(active, sessionID)
          remember(observed, sessionID)
          bumpTurn(sessionID)
          terminalNotified.delete(sessionID)
          await options.claims.releaseCompletion(sessionID)
        }
        return
      }

      if (event.type === "message.updated") {
        const info = properties.info as { sessionID?: string; role?: string } | undefined
        if (info?.sessionID) {
          remember(observed, info.sessionID)
          if (info.role === "user") {
            remember(active, info.sessionID)
            bumpTurn(info.sessionID)
            terminalNotified.delete(info.sessionID)
            await options.claims.releaseCompletion(info.sessionID)
          }
        }
        return
      }

      if (event.type === "session.updated") {
        const info = properties.info as SessionInfo | undefined
        if (info?.id) {
          if (info.title) rememberTitle(info.id, info.title)
          remember(observed, info.id)
        }
        return
      }

      if (event.type === "question.asked") {
        const sessionID = typeof properties.sessionID === "string" ? properties.sessionID : ""
        if (!sessionID || await isInternalSession(sessionID)) return
        const requestID = typeof properties.id === "string" ? properties.id : "anonymous"
        if (requestID !== "anonymous" && await isNestedSession(sessionID)) {
          const nestedKey = "nested-question:" + sessionID + ":" + requestID
          if (!await options.claims.claimOnce(nestedKey)) return
          const questionClient = options.client as unknown as { question?: { reject?: (input: { requestID: string }) => Promise<{ error?: unknown }> } }
          let rejected: { error?: unknown } | undefined
          try { rejected = await questionClient.question?.reject?.({ requestID }) }
          catch { rejected = undefined }
          if (rejected && !rejected.error) {
            await options.notifications.notify({
              kind: "nested-question",
              detail: "A nested sub-agent question was automatically rejected so its parent can continue.",
            })
            return
          }
          await options.claims.releaseOnce(nestedKey)
        }
        const key = sessionID + ":" + requestID
        if (notifiedQuestions.has(key)) return
        remember(observed, sessionID)
        remember(active, sessionID)
        requestSet(questions, sessionID).add(requestID)
        const claimed = await options.claims.claimOnce("question:" + key)
        if (!claimed) return
        const items = Array.isArray(properties.questions) ? properties.questions as Array<{ question?: unknown }> : []
        const headline = items.map(item => shortText(item.question, 100)).filter(Boolean).slice(0, 3).join("; ")
        const delivery = await options.notifications.notify({ kind: "question", detail: headline || "An agent is waiting for your answer" })
        if (delivery.delivered) remember(notifiedQuestions, key)
        else await options.claims.releaseOnce("question:" + key)
        return
      }

      if (event.type === "question.replied" || event.type === "question.rejected") {
        const sessionID = typeof properties.sessionID === "string" ? properties.sessionID : ""
        const requestID = typeof properties.requestID === "string" ? properties.requestID : ""
        if (sessionID) {
          const set = questions.get(sessionID)
          if (requestID) set?.delete(requestID)
          else questions.delete(sessionID)
          if (set?.size === 0) questions.delete(sessionID)
        }
        return
      }

      if (event.type === "permission.asked") {
        const sessionID = typeof properties.sessionID === "string" ? properties.sessionID : ""
        const permission = typeof properties.permission === "string" ? properties.permission : "permission"
        if (!sessionID || await isInternalSession(sessionID)) return
        if (options.isYoloEnabled() && options.isYoloPermission(permission)) return
        const requestID = typeof properties.id === "string" ? properties.id : "anonymous"
        const set = requestSet(permissions, sessionID, MAX_TRACKED)
        if (set.has(requestID)) return
        set.add(requestID)
        remember(observed, sessionID)
        remember(active, sessionID)
        const patterns = Array.isArray(properties.patterns) ? properties.patterns.map(item => shortText(item, 80)).filter(Boolean) : []
        const detail = permission + (patterns.length ? ": " + patterns.slice(0, 3).join(", ") : "")
        const pending = permissionDetails.get(sessionID) ?? []
        pending.push(detail)
        permissionDetails.set(sessionID, pending)
        if (!permissionTimers.has(sessionID)) {
          permissionTimers.set(sessionID, setTimeout(() => announcePermissionBatch(sessionID), 250))
        }
        return
      }

      if (event.type === "permission.replied") {
        const sessionID = typeof properties.sessionID === "string" ? properties.sessionID : ""
        const requestID = typeof properties.requestID === "string" ? properties.requestID : ""
        if (sessionID) {
          const set = permissions.get(sessionID)
          if (requestID) set?.delete(requestID)
          else permissions.delete(sessionID)
          if (set?.size === 0) {
            permissions.delete(sessionID)
            clearPermissionBatch(sessionID)
          }
        }
        return
      }

      if (event.type === "session.error") {
        const sessionID = typeof properties.sessionID === "string" ? properties.sessionID : ""
        if (!sessionID || terminalNotified.has(sessionID)) return
        const turn = turns.get(sessionID) ?? 0
        const error = properties.error
        const info = await sessionInfo(sessionID)
        if ((turns.get(sessionID) ?? 0) !== turn) return
        if (!info) return
        const title = info.title ?? titles.get(sessionID)
        if (info.parentID || isInternalSessionTitle(title)) return
        questions.delete(sessionID)
        permissions.delete(sessionID)
        clearPermissionBatch(sessionID)
        const errorMessage = error instanceof Error ? error.message : typeof error === "string" ? error : (error as { message?: unknown } | undefined)?.message
        const detail = shortText(errorMessage, 240) || "An OpenCode task failed"
        if (!await options.claims.claimCompletion(sessionID)) return
        if ((turns.get(sessionID) ?? 0) !== turn) {
          await options.claims.releaseCompletion(sessionID)
          return
        }
        remember(terminalNotified, sessionID)
        if (!isRecognizedSessionFailure(detail)) {
          await options.notifications.notify({ kind: "error", sessionTitle: title, detail })
          if ((turns.get(sessionID) ?? 0) !== turn) {
            await options.claims.releaseCompletion(sessionID)
            return
          }
        }
        await options.claims.completeCompletion(sessionID)
        return
      }

      if (event.type === "session.deleted") {
        const info = properties.info as { id?: string } | undefined
        if (info?.id) clearSession(info.id)
        return
      }

      if (event.type !== "session.idle") return
      const sessionID = typeof properties.sessionID === "string" ? properties.sessionID : ""
      if (!sessionID || terminalNotified.has(sessionID) || (!active.has(sessionID) && !observed.has(sessionID))) return
      if ((questions.get(sessionID)?.size ?? 0) > 0 || (permissions.get(sessionID)?.size ?? 0) > 0) return
      const turn = turns.get(sessionID) ?? 0
      const info = await sessionInfo(sessionID)
      if (!info || (turns.get(sessionID) ?? 0) !== turn) return
      const title = info.title ?? titles.get(sessionID)
      if (info.parentID || isInternalSessionTitle(title)) return
      if (await options.hasActiveWorkers?.(sessionID)) return
      if ((turns.get(sessionID) ?? 0) !== turn) return
      if (!await options.claims.claimCompletion(sessionID)) return
      if ((turns.get(sessionID) ?? 0) !== turn) {
        await options.claims.releaseCompletion(sessionID)
        return
      }
      await options.notifications.notify({ kind: "done", sessionTitle: title })
      if ((turns.get(sessionID) ?? 0) !== turn) {
        await options.claims.releaseCompletion(sessionID)
        return
      }
      await options.claims.completeCompletion(sessionID)
      remember(terminalNotified, sessionID)
    } catch (error) {
      await options.log?.("OpenCode session notification event failed", {
        type: event.type,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  return {
    onEvent,
    dispose() {
      for (const timer of permissionTimers.values()) clearTimeout(timer)
      permissionTimers.clear()
      permissionDetails.clear()
    },
  }
}
