export const YOLO_PERMISSION_KINDS: ReadonlySet<string> = new Set([
  "read", "glob", "grep", "list", "edit", "write", "apply_patch", "external_directory", "bash",
])

export type PermissionDecision = "ask" | "allow" | "deny"

export function shouldAutoApproveYolo(input: {
  enabled: boolean
  permission: unknown
  status: PermissionDecision
}): boolean {
  return input.enabled && input.status === "ask" && typeof input.permission === "string" &&
    YOLO_PERMISSION_KINDS.has(input.permission)
}
