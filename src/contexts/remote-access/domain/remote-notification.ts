export type RemoteNotification = {
  title: string
  message: string
  urgency: "low" | "normal" | "critical"
}

export type RemoteNotificationCommand = { type: "notification"; notification: RemoteNotification }

const clean = (value: string, max: number) => value.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max)

export function encodeRemoteNotificationCommand(input: RemoteNotificationCommand): string {
  const payload = {
    title: clean(input.notification.title, 160),
    message: clean(input.notification.message, 1200),
    urgency: input.notification.urgency,
  }
  if (!payload.title || !payload.message || !["low", "normal", "critical"].includes(payload.urgency)) {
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
    const title = clean(value.title, 160)
    const message = clean(value.message, 1200)
    return title && message ? { title, message, urgency: value.urgency } : undefined
  } catch {
    return undefined
  }
}
