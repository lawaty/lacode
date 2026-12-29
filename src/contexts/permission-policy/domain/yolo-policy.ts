export const YOLO_PERMISSION_KINDS: ReadonlySet<string> = new Set([
  "read", "glob", "grep", "list", "edit", "write", "apply_patch", "external_directory", "bash",
])

export type PermissionDecision = "ask" | "allow" | "deny"
type RecordValue = Record<string, unknown>
const isRecord = (value: unknown): value is RecordValue =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/** Upgrade only YOLO permission kinds; preserve explicit denies and decision-making prompts. */
export function applyYoloPermissionPolicy(config: RecordValue): boolean {
  let changed = false
  const upgradeValue = (value: unknown): boolean => {
    if (!isRecord(value)) return false
    let updated = false
    for (const key of Object.keys(value)) {
      if (value[key] === "ask") {
        value[key] = "allow"
        updated = true
      } else if (isRecord(value[key]) && upgradeValue(value[key])) updated = true
    }
    return updated
  }
  const upgradePermission = (target: RecordValue, injectDefaults: boolean): boolean => {
    const permission = target.permission
    if (permission === undefined) {
      if (injectDefaults) {
        target.permission = { bash: "allow", external_directory: "allow" }
        return true
      }
      return false
    }
    if (!isRecord(permission)) return false
    let updated = false
    for (const key of Object.keys(permission)) {
      if (!YOLO_PERMISSION_KINDS.has(key)) continue
      if (permission[key] === "ask") {
        permission[key] = "allow"
        updated = true
      } else if (isRecord(permission[key]) && upgradeValue(permission[key])) updated = true
    }
    if (injectDefaults) {
      for (const key of ["bash", "external_directory"]) {
        if (permission[key] === undefined) {
          permission[key] = "allow"
          updated = true
        }
      }
    }
    return updated
  }
  if (upgradePermission(config, true)) changed = true
  if (isRecord(config.agent)) {
    for (const agent of Object.values(config.agent)) {
      if (!isRecord(agent) || agent.disable === true || agent.permission === undefined) continue
      if (upgradePermission(agent, false)) changed = true
    }
  }
  return changed
}

export function shouldAutoApproveYolo(input: { enabled: boolean; permission: unknown; status: PermissionDecision }): boolean {
  return input.enabled && input.status === "ask" && typeof input.permission === "string" &&
    YOLO_PERMISSION_KINDS.has(input.permission)
}
