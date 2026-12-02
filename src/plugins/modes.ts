import type { Hooks, PluginInput, PluginOptions } from "@opencode-ai/plugin"
import { readModes, type ModeDefaults } from "../lib/modes.ts"
import { isFilesystemPermission } from "../lib/permission-kinds.ts"

type ModesOptions = { yolo?: boolean }

export async function modesHooks(input: PluginInput, options?: PluginOptions): Promise<Hooks> {
  const opts = (options ?? {}) as ModesOptions
  const defaults: ModeDefaults = {}
  if (typeof opts.yolo === "boolean") defaults.yolo = opts.yolo

  const state = () => readModes(defaults)
  const warn = (message: string) => {
    input.client.app.log({ body: { service: "modes", level: "warn", message } }).catch(() => {})
  }

  return {
    "permission.ask": async (permission, output) => {
      if (!state().yolo) return
      if (!isFilesystemPermission(permission?.type)) return
      if (output.status === "ask") output.status = "allow"
    },

    event: async ({ event }) => {
      if (event.type !== "permission.asked") return
      if (!state().yolo) return
      const properties = event.properties as { id?: unknown; sessionID?: unknown; permission?: unknown }
      if (!isFilesystemPermission(properties?.permission)) return
      const requestID = typeof properties?.id === "string" ? properties.id : ""
      const sessionID = typeof properties?.sessionID === "string" ? properties.sessionID : ""
      if (!requestID || !sessionID) return
      try {
        const result = await input.client.postSessionIdPermissionsPermissionId({
          path: { id: sessionID, permissionID: requestID },
          body: { response: "once" },
        })
        if (result?.error) {
          warn(`could not auto-approve permission ${requestID}: ${String(result.error)}`)
        } else if (result?.data === false) {
          warn(`could not auto-approve permission ${requestID}: server did not approve the request`)
        }
      } catch (error) {
        warn(`could not auto-approve permission ${requestID}: ${String(error)}`)
      }
    },
  }
}
