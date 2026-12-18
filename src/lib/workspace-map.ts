import {
  mkdir as fsMkdir,
  readFile as fsReadFile,
  rename as fsRename,
  writeFile as fsWriteFile,
} from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join, posix } from "node:path"
import { CONTEXT_DIR } from "./context-dir.ts"
import { resolveContextDir } from "./context-path.ts"

export type WorkspaceTransport = "local" | "ssh"

export type WorkspaceEntry = {
  transport: WorkspaceTransport
  host?: string
  root: string
  vocab: string
  title: string
  source: "open" | "recent" | "manual"
}

export type WorkspaceMap = {
  version: 1
  workspaces: Record<string, WorkspaceEntry>
  ambiguous: Record<string, string[]>
}

type DecodedWorkspace = Omit<WorkspaceEntry, "title" | "source">

const CONTROL_CHAR = /[\u0000-\u001f\u007f-\u009f]/
const SSH_AUTHORITY_PREFIX = "ssh-remote%2b"

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function emptyWorkspaceMap(): WorkspaceMap {
  return { version: 1, workspaces: {}, ambiguous: {} }
}

function defaultReadFile(path: string): Promise<string | null> {
  return fsReadFile(path, "utf8").catch(() => null)
}

function defaultWriteFile(path: string, data: string): Promise<void> {
  return fsWriteFile(path, data)
}

function defaultRename(from: string, to: string): Promise<void> {
  return fsRename(from, to)
}

function defaultMkdir(path: string): Promise<void> {
  return fsMkdir(path, { recursive: true }).then(() => undefined)
}

function vocabPath(root: string, transport: WorkspaceTransport): string {
  // Local roots can be checked on this machine; prefer the current map dir
  // but fall back to a legacy-only context dir so existing projects
  // remain readable before migration runs.
  if (transport === "local") {
    return posix.join(root, resolveContextDir(root), "vocab.md")
  }
  // Remote (ssh) roots are not locally checkable; default to the current
  // path. Remote read paths apply their own legacy fallback.
  return posix.join(root, CONTEXT_DIR, "vocab.md")
}

function decodeRoot(rawPath: string): string {
  const decoded = decodeURIComponent(rawPath)
  if (!posix.isAbsolute(decoded) || CONTROL_CHAR.test(decoded)) {
    throw new Error("Malformed workspace path")
  }
  if (decoded.split("/").includes("..")) {
    throw new Error("Workspace path contains traversal")
  }

  const normalized = posix.normalize(decoded)
  if (normalized.split("/").includes("..")) {
    throw new Error("Workspace path contains traversal")
  }
  return normalized === "/" ? normalized : normalized.replace(/\/+$/, "")
}

function decodeHost(token: string): string {
  let host: string
  if (/^(?:[0-9a-f]{2})+$/.test(token)) {
    const decoded: unknown = JSON.parse(Buffer.from(token, "hex").toString("utf8"))
    if (!isRecord(decoded) || typeof decoded.hostName !== "string" || decoded.hostName.length === 0) {
      throw new Error("Malformed SSH authority")
    }
    host = decoded.hostName
  } else {
    host = token
  }

  if (host.length === 0 || CONTROL_CHAR.test(host)) {
    throw new Error("Malformed SSH host")
  }
  return host
}

export function decodeWorkspaceUri(uri: string): DecodedWorkspace {
  if (typeof uri !== "string") throw new TypeError("Workspace URI must be a string")

  const match = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/([^/?#]*)([^?#]*)$/.exec(uri)
  if (!match) throw new Error("Malformed workspace URI")

  const scheme = match[1].toLowerCase()
  const authority = match[2]
  const root = decodeRoot(match[3])

  if (scheme === "file") {
    if (authority !== "") throw new Error("Malformed file workspace URI")
    return { transport: "local", root, vocab: vocabPath(root, "local") }
  }

  if (scheme === "vscode-remote") {
    if (!authority.toLowerCase().startsWith(SSH_AUTHORITY_PREFIX)) {
      throw new Error("Malformed remote workspace URI")
    }
    const token = decodeURIComponent(authority.slice(SSH_AUTHORITY_PREFIX.length))
    const host = decodeHost(token)
    return { transport: "ssh", host, root, vocab: vocabPath(root, "ssh") }
  }

  throw new Error("Unsupported workspace URI")
}

export function displayFor(entry: { transport: WorkspaceTransport; host?: string; root: string }): string {
  if (entry.root === "/") return "/"
  const base = posix.basename(entry.root)
  return entry.transport === "ssh" ? `${base} [SSH: ${entry.host ?? ""}]` : base
}

export function normalizeTitle(title: string): string | null {
  if (typeof title !== "string") return null
  const body = title.replace(/ - Visual Studio Code$/, "")
  return body.length > 0 ? body : null
}

export function titleMatches(title: string, display: string): boolean {
  const body = normalizeTitle(title)
  return body !== null && (body === display || body.endsWith(" - " + display))
}

function workspaceKey(transport: WorkspaceTransport, host: string | undefined, display: string): string {
  return `${transport}:${host ?? ""}:${display}`
}

function sortedRecord<T>(entries: Map<string, T>): Record<string, T> {
  return Object.fromEntries(
    [...entries].sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0),
  )
}

function isWorkspaceEntry(value: unknown): value is WorkspaceEntry {
  if (!isRecord(value)) return false
  if (value.transport !== "local" && value.transport !== "ssh") return false
  if (value.host !== undefined && typeof value.host !== "string") return false
  return typeof value.root === "string"
    && typeof value.vocab === "string"
    && typeof value.title === "string"
    && (value.source === "open" || value.source === "recent" || value.source === "manual")
}

function copyWorkspaceEntry(entry: WorkspaceEntry): WorkspaceEntry {
  const copy: WorkspaceEntry = {
    transport: entry.transport,
    root: entry.root,
    vocab: entry.vocab,
    title: entry.title,
    source: entry.source,
  }
  if (entry.host !== undefined) copy.host = entry.host
  return copy
}

export function buildWorkspaceMap(input: { open: string[]; recent?: string[]; manual?: WorkspaceEntry[] }): WorkspaceMap {
  const groups = new Map<string, Map<string, WorkspaceEntry>>()

  const addUri = (uri: unknown, source: "open" | "recent"): void => {
    if (typeof uri !== "string") return
    let decoded: DecodedWorkspace
    try {
      decoded = decodeWorkspaceUri(uri)
    } catch {
      return
    }

    const display = displayFor(decoded)
    let group = groups.get(display)
    if (!group) {
      group = new Map<string, WorkspaceEntry>()
      groups.set(display, group)
    }
    const identity = JSON.stringify([decoded.transport, decoded.host ?? null, decoded.root])
    if (!group.has(identity)) {
      group.set(identity, { ...decoded, title: display, source })
    }
  }

  for (const uri of Array.isArray(input?.open) ? input.open : []) addUri(uri, "open")
  for (const uri of Array.isArray(input?.recent) ? input.recent : []) addUri(uri, "recent")

  const workspaces = new Map<string, WorkspaceEntry>()
  const ambiguous = new Map<string, string[]>()

  for (const [display, group] of groups) {
    const candidates = [...group.values()]
    if (candidates.length > 1) {
      ambiguous.set(display, [...new Set(candidates.map((entry) => entry.root))])
      continue
    }
    const entry = candidates[0]
    workspaces.set(workspaceKey(entry.transport, entry.host, display), entry)
  }

  for (const entry of Array.isArray(input?.manual) ? input.manual : []) {
    if (!isWorkspaceEntry(entry)) continue
    const display = entry.title
    workspaces.set(workspaceKey(entry.transport, entry.host, display), copyWorkspaceEntry({ ...entry, source: "manual" }))
    ambiguous.delete(display)
  }

  return {
    version: 1,
    workspaces: sortedRecord(workspaces),
    ambiguous: sortedRecord(ambiguous),
  }
}

export function resolveWindow(map: WorkspaceMap, windowTitle: string | undefined): { entry?: WorkspaceEntry; reason?: "unknown" | "ambiguous" } {
  if (typeof windowTitle !== "string" || normalizeTitle(windowTitle) === null) {
    return { reason: "unknown" }
  }

  const entries = isRecord(map?.workspaces)
    ? Object.values(map.workspaces).filter(isWorkspaceEntry)
    : []
  const matches = entries.filter((entry) => titleMatches(windowTitle, entry.title))
  if (matches.length === 1) return { entry: matches[0] }
  return { reason: matches.length === 0 ? "unknown" : "ambiguous" }
}

export function workspaceMapPath(home?: string): string {
  const base = process.env.XDG_CONFIG_HOME ?? join(home ?? homedir(), ".config")
  return join(base, "lacode", "workspaces.json")
}

export async function readWorkspaceMap(
  path: string,
  readFile: (p: string) => Promise<string | null> = defaultReadFile,
): Promise<WorkspaceMap> {
  try {
    const text = await readFile(path)
    if (typeof text !== "string") return emptyWorkspaceMap()
    const parsed: unknown = JSON.parse(text)
    if (!isRecord(parsed) || parsed.version !== 1) return emptyWorkspaceMap()

    const workspaces = new Map<string, WorkspaceEntry>()
    if (isRecord(parsed.workspaces)) {
      for (const [key, value] of Object.entries(parsed.workspaces)) {
        if (isWorkspaceEntry(value)) workspaces.set(key, copyWorkspaceEntry(value))
      }
    }

    const ambiguous = new Map<string, string[]>()
    if (isRecord(parsed.ambiguous)) {
      for (const [display, value] of Object.entries(parsed.ambiguous)) {
        if (!Array.isArray(value)) continue
        ambiguous.set(display, value.filter((root): root is string => typeof root === "string"))
      }
    }

    return {
      version: 1,
      workspaces: sortedRecord(workspaces),
      ambiguous: sortedRecord(ambiguous),
    }
  } catch {
    return emptyWorkspaceMap()
  }
}

export async function writeWorkspaceMap(
  map: WorkspaceMap,
  path: string,
  writeFile: (p: string, data: string) => Promise<void> = defaultWriteFile,
  rename: (a: string, b: string) => Promise<void> = defaultRename,
  mkdir: (p: string) => Promise<void> = defaultMkdir,
): Promise<void> {
  try {
    await mkdir(dirname(path))
    const tmp = `${path}.tmp`
    await writeFile(tmp, JSON.stringify(map))
    await rename(tmp, path)
  } catch {
    // Persistence is best effort; callers continue with the in-memory map.
  }
}

export async function loadVsCodeWorkspaceUris(
  readFile: (p: string) => Promise<string | null>,
  storagePath: string,
): Promise<{ open: string[]; recent: string[] }> {
  const empty = { open: [] as string[], recent: [] as string[] }
  try {
    const text = await readFile(storagePath)
    if (typeof text !== "string") return empty
    const parsed: unknown = JSON.parse(text)
    if (!isRecord(parsed)) return empty

    const open: string[] = []
    const seen = new Set<string>()
    const addFolder = (value: unknown): void => {
      if (!isRecord(value)) return
      const uri = value.folderUri
      if (typeof uri !== "string" || uri.length === 0 || seen.has(uri)) return
      seen.add(uri)
      open.push(uri)
    }

    const windowsState = isRecord(parsed.windowsState) ? parsed.windowsState : null
    if (windowsState && Array.isArray(windowsState.openedWindows)) {
      for (const window of windowsState.openedWindows) addFolder(window)
    }
    if (windowsState) addFolder(windowsState.lastActiveWindow)

    const backupWorkspaces = isRecord(parsed.backupWorkspaces) ? parsed.backupWorkspaces : null
    if (backupWorkspaces && Array.isArray(backupWorkspaces.folders)) {
      for (const folder of backupWorkspaces.folders) addFolder(folder)
    }

    return { open, recent: [] }
  } catch {
    return empty
  }
}
