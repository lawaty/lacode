// Permission kinds YOLO auto-approves at config load and at runtime: filesystem
// reads/writes, the external-directory boundary, and `bash` (mechanical command
// execution, including git). Decision-making kinds (task, webfetch, websearch,
// question) keep asking; the `ykb` agent is the way to run with no asks at all.
export const YOLO_PERMISSION_KINDS: ReadonlySet<string> = new Set([
  "read",
  "glob",
  "grep",
  "list",
  "edit",
  "write",
  "apply_patch",
  "external_directory",
  "bash",
])

export function isYoloPermission(kind: unknown): boolean {
  return typeof kind === "string" && YOLO_PERMISSION_KINDS.has(kind)
}
