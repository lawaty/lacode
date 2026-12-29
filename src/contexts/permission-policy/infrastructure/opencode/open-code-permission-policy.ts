import type { PluginInput } from "@opencode-ai/plugin"
import { shouldAutoApproveYolo, applyYoloPermissionPolicy } from "../../domain/yolo-policy.ts"
import { readModes } from "./modes.ts"

type Client = PluginInput["client"]

export function createOpenCodePermissionPolicy(defaultEnabled: boolean, client?: Client) {
  const isEnabled = () => readModes({ yolo: defaultEnabled }).yolo
  return {
    applyConfig(config: Record<string, unknown>) {
      if (!isEnabled()) return false
      return applyYoloPermissionPolicy(config)
    },
    async onPermissionAsk(permission: { type?: string }, output: { status: string }) {
      if (shouldAutoApproveYolo({
        enabled: isEnabled(),
        permission: permission?.type,
        status: output.status as "ask" | "allow" | "deny",
      })) output.status = "allow"
    },
    async onEvent(event: { type?: string; properties?: unknown }) {
      if (!isEnabled() || event.type !== "permission.asked" || !client) return
      const properties = event.properties as { id?: unknown; sessionID?: unknown; permission?: unknown } | undefined
      if (typeof properties?.permission !== "string" || !shouldAutoApproveYolo({
        enabled: isEnabled(),
        permission: properties.permission,
        status: "ask",
      })) return
      const requestID = typeof properties.id === "string" ? properties.id : ""
      const sessionID = typeof properties.sessionID === "string" ? properties.sessionID : ""
      if (!requestID || !sessionID) return
      try {
        const result = await client.postSessionIdPermissionsPermissionId({
          path: { id: sessionID, permissionID: requestID },
          body: { response: "once" },
        })
        if (result.error) {
          await client.app.log({
            service: "lacode-permission-policy",
            level: "warn",
            message: "Could not auto-approve a YOLO permission request.",
            extra: { requestID, error: String(result.error) },
          }).catch(() => undefined)
        }
      } catch (error) {
        await client.app.log({
          service: "lacode-permission-policy",
          level: "warn",
          message: "Could not auto-approve a YOLO permission request.",
          extra: { requestID, error: error instanceof Error ? error.message : String(error) },
        }).catch(() => undefined)
      }
    },
  }
}
