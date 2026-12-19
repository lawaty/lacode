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
import { extractTaskHandle } from "../lib/pause.ts"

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

/**
 * Abort a task session's running descendant task tree (bottom-up), then abort
 * the task session itself. Never aborts `protectedSessionID` (the parent/viewed
 * session). Guards cycles and depth; tolerates per-branch errors.
 */
async function abortTaskTree(
  api: TuiPluginApi,
  sessionID: string,
  protectedSessionID: string,
  seen: Set<string> = new Set(),
  depth = 0,
): Promise<{ aborted: number; rootError?: unknown }> {
  if (!sessionID || sessionID === protectedSessionID) return { aborted: 0 }
  if (seen.has(sessionID) || depth > 8) return { aborted: 0 }
  seen.add(sessionID)

  let aborted = 0

  // Abort running descendant task subtrees first (bottom-up).
  try {
    const result = await api.client.session.messages({ sessionID })
    if (!(result as { error?: unknown }).error) {
      const messages = ((result as { data?: unknown }).data as MessageWithParts[]) ?? []
      if (Array.isArray(messages)) {
        const children = new Set<string>()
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
        for (const childID of children) {
          try {
            const res = await abortTaskTree(api, childID, protectedSessionID, seen, depth + 1)
            aborted += res.aborted
          } catch {
            // per-branch failure must not stop the rest
          }
        }
      }
    }
  } catch {
    // tolerate message-fetch errors; still attempt to abort this session
  }

  // Abort this session itself.
  try {
    const result = await api.client.session.abort({ sessionID })
    if ((result as { error?: unknown }).error) {
      return { aborted, rootError: new Error(String((result as { error?: unknown }).error)) }
    }
    aborted += 1
    return { aborted }
  } catch (err) {
    return { aborted, rootError: err }
  }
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
  if (viewedParentID) {
    const { rootError } = await abortTaskTree(api, viewedSessionID, viewedParentID)
    if (rootError) {
      api.ui.toast({
        variant: "error",
        title: "Pause: abort running sub-agent",
        message: readableError(rootError),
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

  // Root/primary session (no parentID) or session lookup failed: keep existing
  // behavior — pause the newest-started running direct child task.
  let messages: MessageWithParts[]
  try {
    const result = await api.client.session.messages({ sessionID: viewedSessionID })
    if ((result as { error?: unknown }).error) {
      throw new Error(String((result as { error?: unknown }).error))
    }
    messages = (result as { data?: unknown }).data as MessageWithParts[]
    if (!Array.isArray(messages)) messages = []
  } catch (err) {
    api.ui.toast({
      variant: "error",
      title: "Pause: abort running sub-agent",
      message: readableError(err),
    })
    return
  }

  // Find the newest-started running `task` tool part across all messages in the
  // currently viewed session. Start time comes from the tool part state when
  // numeric, falling back to the message creation time.
  const running = runningTaskParts(messages)
  if (running.length === 0) {
    api.ui.toast({ variant: "warning", message: "No active sub-agent" })
    return
  }

  let selected = running[0]
  for (let i = 1; i < running.length; i++) {
    if (running[i].start > selected.start) selected = running[i]
  }

  const newestPart = selected.part

  // Extract the child session handle from the task part. Never use the viewed
  // (root) session id as the child.
  const { childSessionID } = extractTaskHandle(newestPart)
  if (!childSessionID || childSessionID === viewedSessionID) {
    api.ui.toast({ variant: "warning", message: "No active sub-agent" })
    return
  }

  // Abort the selected task's running descendant task tree, then the selected
  // child session itself. The viewed root session is never aborted.
  const { rootError } = await abortTaskTree(api, childSessionID, viewedSessionID)
  if (rootError) {
    api.ui.toast({
      variant: "error",
      title: "Pause: abort running sub-agent",
      message: readableError(rootError),
    })
    return
  }

  const desc = taskDescription(newestPart)
  const descPart = desc ? ` "${desc}"` : ""
  const remaining = running.length - 1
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
