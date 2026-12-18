import {
  mkdir as fsMkdir,
  readFile as fsReadFile,
  rename as fsRename,
  writeFile as fsWriteFile,
} from "node:fs/promises"
import { homedir } from "node:os"
import { join, posix } from "node:path"
import { CONTEXT_DIR } from "./context-dir.ts"
import { resolveContextDir } from "./context-path.ts"
import type { WorkspaceEntry, WorkspaceMap } from "./workspace-map.ts"
import {
  buildWorkspaceMap,
  displayFor,
  loadVsCodeWorkspaceUris,
  readWorkspaceMap,
  workspaceMapPath,
  writeWorkspaceMap,
} from "./workspace-map.ts"

export type WorkspaceCliDeps = {
  readFile?: (path: string) => Promise<string | null>
  writeFile?: (path: string, data: string) => Promise<void>
  rename?: (from: string, to: string) => Promise<void>
  mkdir?: (path: string) => Promise<void>
  home?: string
  storagePath?: string
  mapPath?: string
}

function emptyMap(): WorkspaceMap {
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

function resolveDeps(deps: WorkspaceCliDeps = {}): Required<WorkspaceCliDeps> {
  const home = deps.home ?? homedir()
  return {
    readFile: deps.readFile ?? defaultReadFile,
    writeFile: deps.writeFile ?? defaultWriteFile,
    rename: deps.rename ?? defaultRename,
    mkdir: deps.mkdir ?? defaultMkdir,
    home,
    storagePath: deps.storagePath ?? join(home, ".config", "Code", "User", "globalStorage", "storage.json"),
    mapPath: deps.mapPath ?? workspaceMapPath(home),
  }
}

export async function syncWorkspaces(deps?: WorkspaceCliDeps): Promise<WorkspaceMap> {
  let existing = emptyMap()
  try {
    const d = resolveDeps(deps)
    existing = await readWorkspaceMap(d.mapPath, d.readFile)
    const { open, recent } = await loadVsCodeWorkspaceUris(d.readFile, d.storagePath)
    const manual = Object.values(existing.workspaces).filter((entry) => entry.source === "manual")
    const map = buildWorkspaceMap({ open, recent, manual })
    await writeWorkspaceMap(map, d.mapPath, d.writeFile, d.rename, d.mkdir)
    return map
  } catch {
    return existing
  }
}

export async function listWorkspaces(deps?: WorkspaceCliDeps): Promise<WorkspaceMap> {
  try {
    const d = resolveDeps(deps)
    return await readWorkspaceMap(d.mapPath, d.readFile)
  } catch {
    return emptyMap()
  }
}

export async function addWorkspace(
  input: { title: string; root: string; host?: string },
  deps?: WorkspaceCliDeps,
): Promise<WorkspaceMap> {
  let existing = emptyMap()
  try {
    const d = resolveDeps(deps)
    existing = await readWorkspaceMap(d.mapPath, d.readFile)
    const transport = input.host ? "ssh" : "local"
    const title = input.title || displayFor({ transport, host: input.host, root: input.root })
    const vocab = transport === "local"
      ? posix.join(input.root, resolveContextDir(input.root), "vocab.md")
      : posix.join(input.root, CONTEXT_DIR, "vocab.md")
    const entry: WorkspaceEntry = {
      transport,
      root: input.root,
      vocab,
      title,
      source: "manual",
    }
    if (input.host) entry.host = input.host
    const key = `${transport}:${input.host ?? ""}:${title}`
    const map: WorkspaceMap = {
      version: 1,
      workspaces: { ...existing.workspaces, [key]: entry },
      ambiguous: { ...existing.ambiguous },
    }
    await writeWorkspaceMap(map, d.mapPath, d.writeFile, d.rename, d.mkdir)
    return map
  } catch {
    return existing
  }
}

export async function removeWorkspace(title: string, deps?: WorkspaceCliDeps): Promise<WorkspaceMap> {
  let existing = emptyMap()
  try {
    const d = resolveDeps(deps)
    existing = await readWorkspaceMap(d.mapPath, d.readFile)
    const workspaces = Object.fromEntries(
      Object.entries(existing.workspaces).filter(([, entry]) => entry.title !== title),
    )
    const map: WorkspaceMap = {
      version: 1,
      workspaces,
      ambiguous: { ...existing.ambiguous },
    }
    await writeWorkspaceMap(map, d.mapPath, d.writeFile, d.rename, d.mkdir)
    return map
  } catch {
    return existing
  }
}
