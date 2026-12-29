/**
 * Alt+P pause handler for the TUI.
 *
 * Behavior:
 * - Viewing a sub-agent session (a session with a non-empty `parentID`) + Alt+P
 *   aborts that viewed sub-agent session itself and its running descendant task
 *   tree (bottom-up). The viewed sub-agent's parent is never aborted.
 * - Viewing the primary/root session (no `parentID`) + Alt+P targets the
 *   newest-started running direct `task` tool part in that session (using
 *   `part.state.time.start` when numeric, falling back to
 *   `message.time.created`) and aborts that task's running descendant task tree,
 *   then aborts the selected task session itself. The viewed root session is
 *   never aborted.
 */
import type { TuiPluginApi } from "@opencode-ai/plugin/tui"
import type { Message, Part, Session, ToolPart } from "@opencode-ai/sdk/v2"
import { extractTaskHandle } from "../../domain/native-task-handle.ts"

type MessageWithParts = { info: Message; parts: Part[] }

function messageCreated(message: Message): number {
  return (message as { time?: { created?: number } }).time?.created ?? 0
}

function taskStartTime(part: ToolPart, message: Message): number {
  const t = (part.state as { time?: { start?: unknown } }).time?.start
  if (typeof t === "number" && Number.isFinite(t)) return t
  return messageCreated(message)
}

function taskDescription(part: ToolPart): string | undefined {
  const input = (part.state as { input?: unknown }).input
  if (!input || typeof input !== "object") return undefined
  const rec = input as Record<string, unknown>
  const desc = rec.description
  if (typeof desc === "string" && desc.trim().length > 0) return desc.trim()
  const title = rec.title
  if (typeof title === "string" && title.trim().length > 0) return title.trim()
  return undefined
}

function readableError(err: unknown): string {
  if (err instanceof Error) return err.message
  if (typeof err === "string") return err
  if (err && typeof err === "object") {
    const message = (err as { message?: unknown }).message
    if (typeof message === "string" && message.length > 0) return message
    try {
      return JSON.stringify(err)
    } catch {
      return String(err)
    }
  }
  return String(err)
}

function runningTaskParts(messages: MessageWithParts[]): { part: ToolPart; start: number }[] {
  const out: { part: ToolPart; start: number }[] = []
  for (const message of messages) {
    for (const part of message.parts) {
      if (part.type !== "tool" || part.tool !== "task") continue
      const tp = part as ToolPart
      if (tp.state.status !== "running") continue
      out.push({ part: tp, start: taskStartTime(tp, message.info) })
    }
  }
  return out
}

/** Session ids currently busy or retrying, as reported by the server. */
async function activeSessionIDs(api: TuiPluginApi): Promise<Set<string>> {
  try {
    const result = await api.client.session.status()
    if ((result as { error?: unknown }).error) return new Set()
    const data = (result as { data?: Record<string, { type?: string }> }).data
    if (!data || typeof data !== "object") return new Set()
    const active = new Set<string>()
    for (const [id, status] of Object.entries(data)) {
      if (status?.type === "busy" || status?.type === "retry") active.add(id)
    }
    return active
  } catch {
    return new Set()
  }
}

async function childSessions(api: TuiPluginApi, sessionID: string): Promise<Session[]> {
  try {
    const result = await api.client.session.children({ sessionID })
    if ((result as { error?: unknown }).error) return []
    const data = (result as { data?: unknown }).data
    return Array.isArray(data) ? (data as Session[]) : []
  } catch {
    return []
  }
}

async function abortSession(api: TuiPluginApi, sessionID: string): Promise<unknown> {
  try {
    const result = await api.client.session.abort({ sessionID })
    if ((result as { error?: unknown }).error) {
      return new Error(String((result as { error?: unknown }).error))
    }
    return undefined
  } catch (err) {
    return err instanceof Error ? err : new Error(String(err))
  }
}

/**
 * Abort a task session's running descendant task tree (bottom-up), then abort
 * the task session itself. Descendants are found both from running task parts
 * and from active child sessions, so a resumed/orphaned child that is still
 * busy is stopped even when its parent's task part is no longer marked running.
 * Never aborts `protectedSessionID` (the parent/viewed session). Guards cycles
 * and depth; tolerates per-branch errors.
 */
async function abortTaskTree(
  api: TuiPluginApi,
  sessionID: string,
  protectedSessionID: string,
  seen: Set<string> = new Set(),
  depth = 0,
  active: Set<string> = new Set(),
): Promise<{ aborted: number; rootError?: unknown }> {
  if (!sessionID || sessionID === protectedSessionID) return { aborted: 0 }
  if (seen.has(sessionID) || depth > 8) return { aborted: 0 }
  seen.add(sessionID)

  let aborted = 0
  let firstError: unknown
  const children = new Set<string>()

  // Running task parts named in this session's messages.
  try {
    const result = await api.client.session.messages({ sessionID })
    if (!(result as { error?: unknown }).error) {
      const messages = ((result as { data?: unknown }).data as MessageWithParts[]) ?? []
      if (Array.isArray(messages)) {
        for (const msg of messages) {
          for (const part of msg.parts) {
            if (part.type !== "tool" || part.tool !== "task") continue
            const tp = part as ToolPart
            if (tp.state.status !== "running") continue
            const { childSessionID } = extractTaskHandle(tp)
            if (childSessionID && childSessionID !== sessionID && childSessionID !== protectedSessionID) {
              children.add(childSessionID)
            }
          }
        }
      }
    }
  } catch {
    // tolerate message-fetch errors; still check active children and abort this session
  }

  // Busy descendants that may be orphaned behind an old/non-running task part.
  if (active.size > 0) {
    for (const child of await childSessions(api, sessionID)) {
      const id = typeof child?.id === "string" ? child.id : undefined
      if (id && id !== sessionID && id !== protectedSessionID && active.has(id)) children.add(id)
    }
  }

  for (const childID of children) {
    if (childID === protectedSessionID) continue
    try {
      const res = await abortTaskTree(api, childID, protectedSessionID, seen, depth + 1, active)
      aborted += res.aborted
      if (res.rootError && !firstError) firstError = res.rootError
    } catch (err) {
      if (!firstError) firstError = err
    }
  }

  const error = await abortSession(api, sessionID)
  if (error) return { aborted, rootError: firstError ?? error }
  return { aborted: aborted + 1, rootError: firstError }
}

/** Interrupt the currently running foreground sub-agent task without killing
 * the parent session. The child session's context is left intact; the server
 * plugin writes the pause receipt.
 */
export async function runPauseSubagent(api: TuiPluginApi, shortcut?: string): Promise<void> {
  // Determine the current session ID from the TUI route (an actual API getter,
  // not a guessed field name).
  const route = api.route.current as { name?: string; params?: Record<string, unknown> } | undefined
  const viewedSessionID =
    route?.name === "session" && typeof route.params?.sessionID === "string" ? route.params.sessionID : undefined
  if (!viewedSessionID) {
    api.ui.toast({ variant: "warning", message: "No active session" })
    return
  }

  // Fetch the viewed session's info so we can tell whether the user is viewing
  // a sub-agent session (has a parentID) or the primary/root session. On any
  // lookup failure, degrade to the existing "pause newest child task" behavior.
  let viewedSession: Session | undefined
  try {
    const result = await api.client.session.get({ sessionID: viewedSessionID })
    if (!(result as { error?: unknown }).error) {
      const data = (result as { data?: unknown }).data
      if (data && typeof data === "object") viewedSession = data as Session
    }
  } catch {
    // degrade to existing behavior below
  }

  // If the viewed session is a sub-agent (non-empty parentID), abort that viewed
  // sub-agent session itself and its running descendants. Never abort its parent.
  const viewedParentID =
    viewedSession && typeof viewedSession.parentID === "string" && viewedSession.parentID.length > 0
      ? viewedSession.parentID
      : undefined
  const active = await activeSessionIDs(api)
  if (viewedParentID) {
    const { aborted, rootError } = await abortTaskTree(api, viewedSessionID, viewedParentID, new Set(), 0, active)
    if (rootError) {
      api.ui.toast({
        variant: aborted > 0 ? "warning" : "error",
        title: "Pause: sub-agent abort incomplete",
        message: `${readableError(rootError)} (aborted ${aborted} session(s); context preserved)`,
      })
      return
    }

    const title =
      viewedSession && typeof viewedSession.title === "string" && viewedSession.title.trim().length > 0
        ? viewedSession.title.trim()
        : undefined
    const descPart = title ? ` "${title}"` : ""
    api.ui.toast({ variant: "success", message: `Paused sub-agent${descPart} — context preserved` })
    return
  }

  // Root/primary session (no parentID) or session lookup failed: pause the
  // newest-started running direct child task, or fall back to an active child
  // session when the parent task part is no longer marked running.
  let messages: MessageWithParts[]
  let messagesError: unknown
  try {
    const result = await api.client.session.messages({ sessionID: viewedSessionID })
    if ((result as { error?: unknown }).error) {
      throw new Error(String((result as { error?: unknown }).error))
    }
    messages = (result as { data?: unknown }).data as MessageWithParts[]
    if (!Array.isArray(messages)) messages = []
  } catch (err) {
    messages = []
    messagesError = err
  }

  const running = runningTaskParts(messages)
  const ordered = [...running].sort((a, b) => b.start - a.start)
  let childSessionID: string | undefined
  let desc: string | undefined
  let remaining = 0
  for (const candidate of ordered) {
    const handle = extractTaskHandle(candidate.part)
    if (handle.childSessionID && handle.childSessionID !== viewedSessionID) {
      childSessionID = handle.childSessionID
      desc = taskDescription(candidate.part)
      remaining = Math.max(0, running.length - 1)
      break
    }
  }

  if (!childSessionID) {
    const activeChildren = (await childSessions(api, viewedSessionID))
      .filter((child) => typeof child?.id === "string" && child.id !== viewedSessionID && active.has(child.id))
      .sort((a, b) => (b.time?.updated ?? 0) - (a.time?.updated ?? 0))
    const fallback = activeChildren[0]
    if (fallback?.id) {
      childSessionID = fallback.id
      desc = typeof fallback.title === "string" && fallback.title.trim().length > 0 ? fallback.title.trim() : undefined
      remaining = Math.max(0, activeChildren.length - 1)
    }
  }

  if (!childSessionID) {
    if (messagesError) {
      api.ui.toast({
        variant: "error",
        title: "Pause: abort running sub-agent",
        message: readableError(messagesError),
      })
    } else {
      api.ui.toast({ variant: "warning", message: "No active sub-agent" })
    }
    return
  }

  // Abort the selected child and its active descendants. The viewed root is never aborted.
  const { aborted, rootError } = await abortTaskTree(api, childSessionID, viewedSessionID, new Set(), 0, active)
  if (rootError) {
    api.ui.toast({
      variant: aborted > 0 ? "warning" : "error",
      title: "Pause: sub-agent abort incomplete",
      message: `${readableError(rootError)} (aborted ${aborted} session(s); context preserved)`,
    })
    return
  }

  const descPart = desc ? ` "${desc}"` : ""
  const again =
    typeof shortcut === "string" && shortcut.length > 0
      ? `press ${shortcut} again for the next`
      : "press the pause shortcut again for the next"
  const message =
    remaining > 0
      ? `Paused sub-agent${descPart} (${remaining} other running task(s); ${again})`
      : `Paused sub-agent${descPart} — context preserved`

  api.ui.toast({ variant: "success", message })
}
