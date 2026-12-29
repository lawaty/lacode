export type RemoteNotification = {
  title: string
  message: string
  urgency: "low" | "normal" | "critical"
  requestIDs?: string[]
  sessionID?: string
  sound?: "done" | "question" | "permission" | "error" | "none"
}

export type RemoteNotificationCommand = { type: "notification"; notification: RemoteNotification }

const clean = (value: string, max: number) => value.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max)

export function encodeRemoteNotificationCommand(input: RemoteNotificationCommand): string {
  const payload: Record<string, unknown> = {
    title: clean(input.notification.title, 160),
    message: clean(input.notification.message, 1200),
    urgency: input.notification.urgency,
  }
  if (input.notification.requestIDs?.length) {
    payload.requestIDs = input.notification.requestIDs.slice(0, 20).map(id => clean(id, 128)).filter(Boolean)
  }
  if (input.notification.sessionID) payload.sessionID = clean(input.notification.sessionID, 256)
  if (input.notification.sound) payload.sound = input.notification.sound
  if (!payload.title || !payload.message || !["low", "normal", "critical"].includes(String(payload.urgency))) {
    throw new Error("Invalid remote notification")
  }
  return "notify:" + Buffer.from(JSON.stringify(payload)).toString("base64url")
}

export function decodeRemoteNotificationCommand(command: string): RemoteNotification | undefined {
  if (!command.startsWith("notify:")) return undefined
  const encoded = command.slice("notify:".length)
  if (!encoded || encoded.length > 8192 || !/^[A-Za-z0-9_-]+$/.test(encoded)) return undefined
  try {
    const bytes = Buffer.from(encoded, "base64url")
    if (bytes.toString("base64url") !== encoded) return undefined
    const value = JSON.parse(bytes.toString("utf8")) as Record<string, unknown>
    if (typeof value.title !== "string" || typeof value.message !== "string") return undefined
    if (value.urgency !== "low" && value.urgency !== "normal" && value.urgency !== "critical") return undefined
    if (value.requestIDs !== undefined && (!Array.isArray(value.requestIDs) || value.requestIDs.length > 20 || value.requestIDs.some(id => typeof id !== "string" || id.length > 128))) return undefined
    if (value.sessionID !== undefined && (typeof value.sessionID !== "string" || value.sessionID.length > 128)) return undefined
    if (value.sound !== undefined && !["done", "question", "permission", "error", "none"].includes(String(value.sound))) return undefined
    const title = clean(value.title, 160)
    const message = clean(value.message, 1200)
    const requestIDs = Array.isArray(value.requestIDs) ? value.requestIDs.map(id => clean(id as string, 128)).filter(Boolean) : undefined
    const sessionID = typeof value.sessionID === "string" ? clean(value.sessionID, 128) : undefined
    const sound = typeof value.sound === "string" ? value.sound as RemoteNotification["sound"] : undefined
    return title && message ? {
      title, message, urgency: value.urgency,
      ...(requestIDs?.length ? { requestIDs } : {}),
      ...(sessionID ? { sessionID } : {}),
      ...(sound ? { sound } : {}),
    } : undefined
  } catch {
    return undefined
  }
}
