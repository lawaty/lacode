import { decideSessionNotification, type SessionNotificationInput } from "../domain/session-notification-policy.ts"
import type { DesktopNotificationPort } from "./ports.ts"

export function createSessionNotificationService(options: {
  delivery: DesktopNotificationPort
  log?: (message: string, extra?: Record<string, unknown>) => Promise<void>
}) {
  return {
    async notify(input: SessionNotificationInput): Promise<boolean> {
      const decision = decideSessionNotification(input)
      if (!decision) return false
      try {
        const delivered = await options.delivery.send(decision)
        if (!delivered) await options.log?.("Desktop notification was not delivered", { kind: input.kind, title: decision.title })
        return delivered
      } catch (error) {
        await options.log?.("Desktop notification delivery failed", {
          kind: input.kind,
          error: error instanceof Error ? error.message : String(error),
        })
        return false
      }
    },
  }
}
