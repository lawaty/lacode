// Permission kinds YOLO auto-approves at config load and at runtime: filesystem
// reads/writes and the external-directory boundary. Decision-making kinds
// (bash, task, webfetch, websearch, question) keep asking; the `ykb` agent is
// the way to run with no asks at all.
export const FILESYSTEM_PERMISSION_KINDS: ReadonlySet<string> = new Set([
  "read",
  "glob",
  "grep",
  "list",
  "edit",
  "write",
  "apply_patch",
  "external_directory",
])

export function isFilesystemPermission(kind: unknown): boolean {
  return typeof kind === "string" && FILESYSTEM_PERMISSION_KINDS.has(kind)
}
