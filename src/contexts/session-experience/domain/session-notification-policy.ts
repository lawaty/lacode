export type SessionNotificationKind = "done" | "question" | "nested-question" | "permission" | "error"

export type SessionNotificationDecision = {
  title: string
  message: string
  urgency: "low" | "normal" | "critical"
  requestIDs?: string[]
  sessionID?: string
  sound: "done" | "question" | "permission" | "error" | "none"
}

export type SessionNotificationInput = {
  kind: SessionNotificationKind
  sessionTitle?: string
  detail?: string
  permission?: string
  yoloEnabled?: boolean
  requestIDs?: string[]
  sessionID?: string
  soundEnabled?: boolean
}

const YOLO_SAFE_PERMISSIONS = new Set([
  "read", "glob", "grep", "list", "edit", "write", "apply_patch", "external_directory", "bash",
])

export function isInternalSessionTitle(title: string | undefined): boolean {
  const normalized = (title ?? "").trim().toLowerCase()
  return normalized.startsWith("cartographer") ||
    normalized.startsWith("context (auto") ||
    normalized.startsWith("pool probe") ||
    normalized.startsWith("lacode pool probe")
}

export function isRecognizedSessionFailure(error: unknown): boolean {
  let value: string
  try { value = typeof error === "string" ? error : JSON.stringify(error ?? "") ?? String(error) }
  catch { value = String(error) }
  return /rate.?limit|quota|insufficient_quota|too many requests|\b429\b|abort(ed)?|cancelled|canceled|timeout/i.test(value)
}

export function decideSessionNotification(input: SessionNotificationInput): SessionNotificationDecision | undefined {
  if (input.kind === "permission" && input.yoloEnabled && input.permission && YOLO_SAFE_PERMISSIONS.has(input.permission)) {
    return undefined
  }
  if (input.kind === "error" && isRecognizedSessionFailure(input.detail)) return undefined

  switch (input.kind) {
    case "done":
      if (isInternalSessionTitle(input.sessionTitle)) return undefined
      return { title: "Task finished", message: input.sessionTitle || "Your OpenCode task finished", urgency: "low", sound: input.soundEnabled === false ? "none" : "done" }
    case "question":
      return { title: "Agent needs an answer", message: input.detail || "An agent is waiting for your answer", urgency: "normal", sound: input.soundEnabled === false ? "none" : "question" }
    case "nested-question":
      return { title: "Nested question auto-rejected", message: input.detail || "A nested agent question was auto-rejected so its parent can continue", urgency: "low", sound: input.soundEnabled === false ? "none" : "question" }
    case "permission":
      return { title: "Permission needed", message: input.detail || "An agent is waiting for permission", urgency: "normal", sound: input.soundEnabled === false ? "none" : "permission", requestIDs: input.requestIDs, sessionID: input.sessionID }
    case "error":
      return { title: "Agent failed", message: input.detail || "An OpenCode task failed", urgency: "critical", sound: input.soundEnabled === false ? "none" : "error" }
  }
}
