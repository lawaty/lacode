import type { TuiPluginApi } from "@opencode-ai/plugin/tui"
import { readModes, toggleMode } from "../opencode/modes.ts"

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
        run: async () => toast("YOLO " + (readModes().yolo ? "on" : "off")),
      },
    ],
    bindings: [],
  }
}
