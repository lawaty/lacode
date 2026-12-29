import type { RemoteEndpoint } from "../domain/remote-endpoint.ts"
import type { RemoteCommandTransport } from "./ports.ts"
import type { RemoteNotification } from "../domain/remote-notification.ts"

export async function sendRemoteNotification(input: {
  endpoint: RemoteEndpoint
  transport: RemoteCommandTransport
  notification: RemoteNotification
}): Promise<boolean> {
  try {
    const result = await input.transport.execute(input.endpoint, {
      type: "notification",
      notification: input.notification,
    }, { timeoutMs: input.endpoint.connectTimeoutMs + 3000, maxOutputBytes: 4096 })
    return result.ok && !result.timedOut
  } catch {
    return false
  }
}
