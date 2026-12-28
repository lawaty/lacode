export type PermissionRule = { permission: string; pattern: string; action: "allow" | "ask" | "deny" }

export function deriveSubagentSessionPermission(input: {
  parentSessionPermission: readonly PermissionRule[]
  subagentPermission: readonly PermissionRule[]
  primaryTools?: readonly string[]
}): PermissionRule[] {
  const inheritedRestrictions = input.parentSessionPermission.filter(
    rule => rule.permission === "external_directory" || rule.action === "deny",
  )
  const childToolDenies: PermissionRule[] = []
  if (!input.subagentPermission.some(rule => rule.permission === "todowrite")) {
    childToolDenies.push({ permission: "todowrite", pattern: "*", action: "deny" })
  }
  if (!input.subagentPermission.some(rule => rule.permission === "task")) {
    childToolDenies.push({ permission: "task", pattern: "*", action: "deny" })
  }
  for (const tool of input.primaryTools ?? []) {
    childToolDenies.push({ permission: tool, pattern: "*", action: "deny" })
  }
  const unique = new Map<string, PermissionRule>()
  for (const rule of [...inheritedRestrictions, ...childToolDenies]) {
    unique.set(JSON.stringify([rule.permission, rule.pattern, rule.action]), rule)
  }
  return [...unique.values()]
}

export function isSubagentDepthAllowed(depth: number, configuredLimit?: number): boolean {
  const limit = Number.isInteger(configuredLimit) && configuredLimit! >= 0 ? configuredLimit! : 1
  return depth < limit
}
