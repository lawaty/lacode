import type { TuiPlugin } from "@opencode-ai/plugin/tui"
import { loadSidebarConfig } from "../lib/sidebar-config.ts"
import { reportDebug } from "../lib/reporter.ts"
import { registerBuiltinSidebarSection, registerPoolSlotsSection, registerReviewStepsSection } from "./sidebar-sections.tsx"
import { registerTimelineSection } from "./timeline.tsx"
import { registerReviewFilesSection } from "./review-files.tsx"

type SidebarApi = Parameters<TuiPlugin>[0]

type PluginListItem = string | { id?: unknown; name?: unknown }

export const INTERNAL_SIDEBAR_PLUGIN_IDS = [
  "internal:sidebar-context",
  "internal:sidebar-mcp",
  "internal:sidebar-lsp",
  "internal:sidebar-todo",
  "internal:sidebar-files",
] as const

let mounted = false

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function pluginIds(value: unknown): Set<string> {
  if (!Array.isArray(value)) return new Set()
  const ids = new Set<string>()
  for (const item of value as PluginListItem[]) {
    if (typeof item === "string") {
      ids.add(item)
      continue
    }
    if (isRecord(item)) {
      if (typeof item.id === "string") ids.add(item.id)
      if (typeof item.name === "string") ids.add(item.name)
    }
  }
  return ids
}

async function hideBuiltinSidebarPlugins(api: SidebarApi): Promise<void> {
  const kv = (api as unknown as { kv?: { get?: (key: string, fallback: unknown) => unknown; set?: (key: string, value: unknown) => void } }).kv
  const plugins = (api as unknown as {
    plugins?: {
      list?: () => unknown
      deactivate?: (id: string) => Promise<void> | void
    }
  }).plugins

  let saved: Record<string, unknown> = {}
  let canRestoreSnapshot = true
  try {
    const raw = kv?.get?.("plugin_enabled", {})
    if (isRecord(raw)) {
      saved = { ...raw }
    } else {
      canRestoreSnapshot = false
      reportDebug("tui.sidebar", "plugin_enabled KV is not a record; skipping restore after deactivation", { value: raw })
    }
  } catch (error) {
    canRestoreSnapshot = false
    reportDebug("tui.sidebar", "Could not read plugin_enabled KV; skipping restore after deactivation", { error })
  }

  let available = new Set<string>()
  try {
    available = pluginIds(plugins?.list?.())
  } catch (error) {
    reportDebug("tui.sidebar", "Could not list plugins; skipping built-in sidebar deactivation", { error })
    return
  }

  for (const id of INTERNAL_SIDEBAR_PLUGIN_IDS) {
    if (!available.has(id)) continue
    try {
      await plugins?.deactivate?.(id)
    } catch (error) {
      reportDebug("tui.sidebar", `Could not deactivate ${id}; continuing`, { error })
    }
  }

  // Restore the persisted plugin_enabled map immediately. `deactivate()` marks the
  // plugin disabled for this runtime session but also persists `false` in KV; the
  // runtime plugin manager does not re-read KV until the next startup. Restoring
  // the snapshot now keeps built-ins deactivated for the current session while
  // leaving the next launch/uninstall with the user's original enabled state.
  // If the snapshot could not be read safely, skip restore rather than wiping KV.
  if (canRestoreSnapshot) {
    try {
      kv?.set?.("plugin_enabled", saved)
    } catch (error) {
      reportDebug("tui.sidebar", "Could not restore plugin_enabled KV after deactivation", { error })
    }
  }
}

export async function mountSidebar(api: SidebarApi, options: unknown): Promise<void> {
  if (mounted) return
  mounted = true

  const config = loadSidebarConfig((options ?? {}) as { sidebar?: unknown; sidebarConfig?: string; timeline?: unknown; reviewFiles?: unknown })
  for (const warning of config.warnings) {
    reportDebug("tui.sidebar", warning)
  }

  await hideBuiltinSidebarPlugins(api)

  for (const section of config.sections) {
    if (!section.enabled) continue

    const opts = { order: 1000 + section.order * 10, open: section.open }
    try {
      switch (section.id) {
        case "context":
        case "mcp":
        case "lsp":
        case "todo":
        case "files":
          registerBuiltinSidebarSection(api, section.id, opts)
          break
        case "review-steps":
          registerReviewStepsSection(api, opts)
          break
        case "pool-slots":
          registerPoolSlotsSection(api, opts)
          break
        case "timeline":
          registerTimelineSection(api, opts)
          break
        case "review-files":
          registerReviewFilesSection(api, opts)
          break
        default: {
          const _exhaustive: never = section.id
          reportDebug("tui.sidebar", `Unknown sidebar section: ${String(_exhaustive)}`)
        }
      }
    } catch (error) {
      reportDebug("tui.sidebar", `Failed to register sidebar section ${section.id}`, { error })
    }
  }
}
