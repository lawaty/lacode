import type { TuiPluginApi } from "@opencode-ai/plugin/tui"
import { readModes, toggleMode } from "../opencode/modes.ts"
import { YOLO_PERMISSION_KINDS } from "../../domain/yolo-policy.ts"

export function createPermissionTuiContribution(api: TuiPluginApi) {
  const toast = (message: string, variant: "info" | "success" | "warning" | "error" = "info") =>
    api.ui.toast({ title: "LaCode permissions", message, variant, duration: 4000 })
  return {
    commands: [
      {
        name: "lacode.mode.yolo",
        title: "LaCode: toggle YOLO permission mode",
        category: "LaCode",
        namespace: "palette",
        slashName: "yolo",
        run: async () => {
          try {
            const next = toggleMode("yolo")
            toast("YOLO " + (next.yolo ? "on" : "off"))
            if (next.yolo) {
              const pending = await api.client.permission.list()
              const response = pending as { error?: unknown; data?: unknown }
              const pendingItems = Array.isArray(pending) ? pending : Array.isArray(response.data) ? response.data : []
              if (!response.error) {
                for (const request of pendingItems as Array<{ id?: string; permission?: string }>) {
                  if (!request.id || !request.permission || !YOLO_PERMISSION_KINDS.has(request.permission)) continue
                  const reply = await api.client.permission.reply({ requestID: request.id, reply: "once" })
                  if (reply.error) throw reply.error
                }
              }
            }
          } catch (error) {
            toast(error instanceof Error ? error.message : String(error), "error")
          }
        },
      },
      {
        name: "lacode.mode.status",
        title: "LaCode: show permission mode",
        category: "LaCode",
        namespace: "palette",
        slashName: "modes",
        run: async () => {
          try {
            toast("YOLO " + (readModes().yolo ? "on" : "off"))
          } catch (error) {
            toast(error instanceof Error ? error.message : String(error), "error")
          }
        },
      },
    ],
    bindings: [],
  }
}
