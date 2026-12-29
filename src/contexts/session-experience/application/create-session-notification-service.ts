import { decideSessionNotification, type SessionNotificationInput } from "../domain/session-notification-policy.ts"
import type { DesktopNotificationPort, NotificationDeliveryResult } from "./ports.ts"

export function createSessionNotificationService(options: {
  delivery: DesktopNotificationPort
  soundEnabled?: () => boolean
  maxInFlightDeliveries?: number
  log?: (message: string, extra?: Record<string, unknown>) => Promise<void>
}) {
  const maxInFlight = Math.max(1, options.maxInFlightDeliveries ?? 4)
  let inFlight = 0
  return {
    async notify(input: SessionNotificationInput): Promise<NotificationDeliveryResult> {
      const decision = decideSessionNotification({ ...input, soundEnabled: options.soundEnabled?.() ?? true })
      if (!decision) return { delivered: false }
      if (inFlight >= maxInFlight) {
        await options.log?.("Notification delivery skipped at the in-flight limit", { kind: input.kind, inFlight, maxInFlight })
        return { delivered: false }
      }
      inFlight++
      try {
        const result = await options.delivery.send(decision)
        const delivery = typeof result === "boolean" ? { delivered: result } : result
        if (!delivery.delivered) await options.log?.("Desktop notification was not delivered", { kind: input.kind, title: decision.title })
        return delivery
      } catch (error) {
        await options.log?.("Desktop notification delivery failed", {
          kind: input.kind,
          error: error instanceof Error ? error.message : String(error),
        })
        return { delivered: false }
      } finally {
        inFlight--
      }
    },
  }
}
