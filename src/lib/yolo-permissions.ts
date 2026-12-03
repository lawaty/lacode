import { isYoloPermission } from "./permission-kinds.ts"

export type PermissionAction = "ask" | "allow" | "deny"

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
}

/**
 * Upgrade every "ask" to "allow" in a single YOLO permission value,
 * preserving "deny" and everything else. Handles both the scalar form ("ask")
 * and the pattern-map object form ({ "*": "ask", ... }). Mutates objects in
 * place. Returns true if any value changed.
 */
export function upgradePermissionValue(value: unknown): boolean {
  if (value === "ask") return true
  if (!isPlainObject(value)) return false

  let changed = false
  for (const key of Object.keys(value)) {
    const child = value[key]
    if (child === "ask") {
      value[key] = "allow"
      changed = true
    } else if (isPlainObject(child)) {
      if (upgradePermissionValue(child)) changed = true
    }
  }
  return changed
}

/**
 * Upgrade only the YOLO kinds inside a permission map. Every other kind
 * (task, webfetch, websearch, question, ...) is left untouched, so a
 * decision-making "ask" keeps asking. Mutates the map in place. Returns true
 * if any value changed.
 */
function upgradeYoloFields(permission: Record<string, unknown>): boolean {
  let changed = false
  for (const key of Object.keys(permission)) {
    if (!isYoloPermission(key)) continue

    const value = permission[key]
    if (value === "ask") {
      permission[key] = "allow"
      changed = true
    } else if (isPlainObject(value)) {
      if (upgradePermissionValue(value)) changed = true
    }
  }
  return changed
}

function upgradePermissionField(target: Record<string, unknown>, key: string, injectGlobalDefaults: boolean): boolean {
  const p = target[key]
  let changed = false

  if (p === undefined) {
    if (injectGlobalDefaults) {
      target[key] = { bash: "allow", external_directory: "allow" }
      return true
    }
    return false
  }

  // A scalar can only be ask/allow/deny and cannot express a partial grant, so
  // it is never upgraded: a top-level `permission: "ask"` stays as it is.
  if (typeof p === "string") return false

  if (isPlainObject(p)) {
    if (upgradeYoloFields(p)) changed = true
    if (injectGlobalDefaults) {
      if (p.bash === undefined) {
        p.bash = "allow"
        changed = true
      }
      if (p.external_directory === undefined) {
        p.external_directory = "allow"
        changed = true
      }
    }
  }

  return changed
}

/**
 * Apply YOLO permission relaxation to an OpenCode config object, in place.
 *
 * YOLO auto-approves filesystem permission kinds (read, glob, grep, list,
 * edit, write, apply_patch, external_directory) and `bash` (mechanical command
 * execution, including git). Decision-making kinds (task, webfetch, websearch,
 * question, ...) keep their "ask"; "deny" is always preserved.
 *
 * - Upgrades the YOLO keys of `cfg.permission` (object form): every "ask"
 *   -> "allow", "deny" preserved. A top-level scalar `permission` is left
 *   unchanged, since a scalar cannot express a partial grant.
 * - If `cfg.permission` is an object and `bash`/`external_directory` is
 *   undefined, sets them to "allow" (YOLO must not prompt for bash or external
 *   directory access). If present, they are upgraded like any other YOLO rule
 *   (ask->allow, deny preserved).
 * - Upgrades the YOLO keys of every `cfg.agent[name].permission` the same
 *   way (do not inject bash/external_directory per-agent; the global rule covers
 *   inheritance).
 * - Defensive: ignore null/non-object cfg, non-object agents, disabled agents,
 *   arrays, and unknown value shapes.
 * Returns true if anything changed.
 */
export function applyYoloPermissions(cfg: Record<string, unknown>): boolean {
  if (!isPlainObject(cfg)) return false

  let changed = upgradePermissionField(cfg, "permission", true)

  const agents = cfg.agent
  if (isPlainObject(agents)) {
    for (const value of Object.values(agents)) {
      if (!isPlainObject(value)) continue
      if (value.disable === true) continue
      if (value.permission === undefined) continue
      if (upgradePermissionField(value, "permission", false)) changed = true
    }
  }

  return changed
}
