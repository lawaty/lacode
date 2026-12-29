import type { RemoteEndpoint } from "../domain/remote-endpoint.ts"
import type { RemoteCommandTransport } from "./ports.ts"
import type { RemoteNotification } from "../domain/remote-notification.ts"

export async function sendRemoteNotification(input: {
  endpoint: RemoteEndpoint
  transport: RemoteCommandTransport
  notification: RemoteNotification
}): Promise<{ delivered: boolean; action?: string }> {
  try {
    const actionable = Boolean(input.notification.requestIDs?.length)
    const result = await input.transport.execute(input.endpoint, {
      type: "notification",
      notification: input.notification,
    }, {
      timeoutMs: actionable ? 10 * 60_000 + 30_000 : input.endpoint.connectTimeoutMs + 3000,
      maxOutputBytes: 4096,
    })
    const action = result.stdout.toString("utf8").trim()
    return {
      delivered: result.ok && !result.timedOut,
      ...(action && ["once", "always", "reject"].includes(action) ? { action } : {}),
    }
  } catch {
    return { delivered: false }
  }
}
