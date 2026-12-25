import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

export const SIDEBAR_SECTION_IDS = [
  "context",
  "review-steps",
  "todo",
  "files",
  "review-files",
  "timeline",
  "mcp",
  "lsp",
  "pool-slots",
] as const

export type SidebarSectionId = (typeof SIDEBAR_SECTION_IDS)[number]

export type SidebarSectionConfig = {
  id: SidebarSectionId
  enabled: boolean
  open: boolean
  order: number
}

export type SidebarConfigResult = {
  sections: SidebarSectionConfig[]
  warnings: string[]
  source: string
}

type SidebarSectionMeta = {
  id: SidebarSectionId
  label: string
  defaultOpen: boolean
}

export const SIDEBAR_SECTIONS: readonly SidebarSectionMeta[] = [
  { id: "context", label: "Context", defaultOpen: true },
  { id: "review-steps", label: "Review steps", defaultOpen: true },
  { id: "todo", label: "Todo", defaultOpen: true },
  { id: "files", label: "Modified files", defaultOpen: true },
  { id: "review-files", label: "Files under review", defaultOpen: true },
  { id: "timeline", label: "Timeline", defaultOpen: true },
  { id: "mcp", label: "MCP", defaultOpen: false },
  { id: "lsp", label: "LSP", defaultOpen: false },
  { id: "pool-slots", label: "Pool slots", defaultOpen: false },
]

const META_BY_ID = new Map<SidebarSectionId, SidebarSectionMeta>(
  SIDEBAR_SECTIONS.map((section) => [section.id, section]),
)

const ALIASES: Record<string, SidebarSectionId> = {
  "modified-files": "files",
  reviewFiles: "review-files",
  review_files: "review-files",
  reviewSteps: "review-steps",
  review_steps: "review-steps",
  pool: "pool-slots",
  poolSlots: "pool-slots",
  pool_slots: "pool-slots",
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function resolveId(value: unknown): SidebarSectionId | undefined {
  if (typeof value !== "string") return undefined
  if ((SIDEBAR_SECTION_IDS as readonly string[]).includes(value)) return value as SidebarSectionId
  return ALIASES[value]
}

function defaultSections(): SidebarSectionConfig[] {
  return SIDEBAR_SECTION_IDS.map((id, index) => {
    const meta = META_BY_ID.get(id)!
    return { id, enabled: true, open: meta.defaultOpen, order: index }
  })
}

function cloneSections(sections: SidebarSectionConfig[]): SidebarSectionConfig[] {
  return sections.map((section) => ({ ...section }))
}

function warn(source: string, message: string): string {
  return `[sidebar-config] ${source}: ${message}`
}

export function parseSidebarConfig(raw: unknown, source = "inline"): SidebarConfigResult {
  if (raw === false) {
    return { sections: [], warnings: [], source }
  }

  if (raw === undefined || raw === null) {
    return { sections: defaultSections(), warnings: [], source }
  }

  if (!isRecord(raw)) {
    return {
      sections: defaultSections(),
      warnings: [warn(source, "config must be an object or false; using defaults")],
      source,
    }
  }

  if (!("sections" in raw)) {
    return { sections: defaultSections(), warnings: [], source }
  }

  const entries = raw.sections
  if (!Array.isArray(entries)) {
    return {
      sections: defaultSections(),
      warnings: [warn(source, `"sections" must be an array; using defaults`)],
      source,
    }
  }

  const warnings: string[] = []
  const seen = new Set<SidebarSectionId>()
  const sections: SidebarSectionConfig[] = []

  for (const entry of entries) {
    if (!isRecord(entry)) {
      warnings.push(warn(source, "skipping non-object section entry"))
      continue
    }

    const id = resolveId(entry.id)
    if (!id) {
      const rawId = typeof entry.id === "string" ? entry.id : String(entry.id)
      warnings.push(warn(source, `skipping unknown section id "${rawId}"`))
      continue
    }

    if (seen.has(id)) {
      warnings.push(warn(source, `duplicate section id "${id}" ignored`))
      continue
    }
    seen.add(id)

    const meta = META_BY_ID.get(id)!
    const enabled = entry.enabled === false ? false : true
    const open = typeof entry.open === "boolean" ? entry.open : meta.defaultOpen
    // `order` is the output index after filtering invalid/duplicate entries.
    sections.push({ id, enabled, open, order: sections.length })
  }

  return { sections, warnings, source }
}

function expandHome(path: string, homeDir: string): string {
  if (path === "~") return homeDir
  if (path.startsWith("~/")) return join(homeDir, path.slice(2))
  return path
}

function defaultPath(env: NodeJS.ProcessEnv, homeDir: string): string {
  const base = env.XDG_CONFIG_HOME || join(homeDir, ".config")
  return join(base, "lacode", "sidebar.json")
}

function readConfigFile(path: string): { raw: unknown; missing: boolean; error?: string } {
  if (!existsSync(path)) {
    return { raw: undefined, missing: true }
  }
  try {
    const text = readFileSync(path, "utf8")
    return { raw: JSON.parse(text) as unknown, missing: false }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { raw: undefined, missing: false, error: message }
  }
}

function applyLegacyFlags(
  sections: SidebarSectionConfig[],
  options: { timeline?: unknown; reviewFiles?: unknown } | undefined,
): void {
  if (!options) return

  const timeline = options.timeline
  if (timeline === false || (isRecord(timeline) && timeline.enabled === false)) {
    const section = sections.find((item) => item.id === "timeline")
    if (section) section.enabled = false
  }

  const reviewFiles = options.reviewFiles
  if (reviewFiles === false || (isRecord(reviewFiles) && reviewFiles.enabled === false)) {
    const section = sections.find((item) => item.id === "review-files")
    if (section) section.enabled = false
  }
}

type LoadOptions = {
  sidebar?: unknown
  sidebarConfig?: string
  timeline?: unknown
  reviewFiles?: unknown
}

export function loadSidebarConfig(
  options: LoadOptions = {},
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = homedir(),
): SidebarConfigResult {
  const applyLegacy = (result: SidebarConfigResult): SidebarConfigResult => {
    const sections = cloneSections(result.sections)
    applyLegacyFlags(sections, options)
    return { ...result, sections }
  }

  const sidebar = options.sidebar

  if (sidebar === false || isRecord(sidebar)) {
    return applyLegacy(parseSidebarConfig(sidebar, "inline"))
  }

  if (typeof sidebar === "string") {
    const path = expandHome(sidebar, homeDir)
    const file = readConfigFile(path)
    if (file.missing) {
      return applyLegacy({ sections: defaultSections(), warnings: [], source: path })
    }
    if (file.error) {
      return applyLegacy({
        sections: defaultSections(),
        warnings: [warn(path, `could not read config: ${file.error}`)],
        source: path,
      })
    }
    return applyLegacy(parseSidebarConfig(file.raw, path))
  }

  if (typeof options.sidebarConfig === "string") {
    const path = expandHome(options.sidebarConfig, homeDir)
    const file = readConfigFile(path)
    if (file.missing) {
      return applyLegacy({ sections: defaultSections(), warnings: [], source: path })
    }
    if (file.error) {
      return applyLegacy({
        sections: defaultSections(),
        warnings: [warn(path, `could not read config: ${file.error}`)],
        source: path,
      })
    }
    return applyLegacy(parseSidebarConfig(file.raw, path))
  }

  const envPath = env.LACODE_SIDEBAR_CONFIG
  if (typeof envPath === "string" && envPath.length > 0) {
    const path = expandHome(envPath, homeDir)
    const file = readConfigFile(path)
    if (file.missing) {
      return applyLegacy({ sections: defaultSections(), warnings: [], source: path })
    }
    if (file.error) {
      return applyLegacy({
        sections: defaultSections(),
        warnings: [warn(path, `could not read config: ${file.error}`)],
        source: path,
      })
    }
    return applyLegacy(parseSidebarConfig(file.raw, path))
  }

  const path = defaultPath(env, homeDir)
  const file = readConfigFile(path)
  if (file.missing) {
    return applyLegacy({ sections: defaultSections(), warnings: [], source: path })
  }
  if (file.error) {
    return applyLegacy({
      sections: defaultSections(),
      warnings: [warn(path, `could not read config: ${file.error}`)],
      source: path,
    })
  }
  return applyLegacy(parseSidebarConfig(file.raw, path))
}
