import { mkdir, readFile, readdir, rename, stat, writeFile } from "node:fs/promises"
import { dirname, join, relative, resolve, sep } from "node:path"
import { createHash, randomUUID } from "node:crypto"

const IGNORED = new Set([
  ".git", ".hg", ".svn", ".opencode", "node_modules", "dist", "build", "out", "coverage",
  ".next", ".turbo", ".cache", ".venv", "venv", "__pycache__", "vendor",
  "derived", "derived_outputs", "artifacts", "corpus", "corpora",
])
const IGNORED_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".pdf", ".zip", ".gz", ".tgz", ".mp4", ".mp3", ".wav", ".woff", ".woff2", ".ttf", ".otf", ".sqlite", ".db"])
export type ProjectSnapshot = Record<string, string>

export class ProjectChangeTracker {
  private readonly root: string
  private readonly statePath: string
  constructor(root: string, stateDirectory: string) {
    this.root = resolve(root)
    this.statePath = join(stateDirectory, "lacode", "project-snapshots", this.key(), "snapshot.json")
  }
  private key() {
    return createHash("sha256").update(this.root).digest("hex").slice(0, 24)
  }
  async capture(): Promise<ProjectSnapshot> {
    const result: ProjectSnapshot = {}
    let visited = 0
    const walk = async (directory: string, depth: number): Promise<void> => {
      if (depth > 12 || visited >= 20_000) return
      let entries
      try { entries = await readdir(directory, { withFileTypes: true }) } catch { return }
      entries.sort((a, b) => a.name.localeCompare(b.name))
      for (const entry of entries) {
        if (visited >= 20_000) break
        if (relative(this.root, directory) === ".lacode" && entry.name === "context") {
          // The map is output from this process and must never trigger itself.
          continue
        }
        if (entry.isDirectory()) {
          if (!IGNORED.has(entry.name)) await walk(join(directory, entry.name), depth + 1)
          continue
        }
        if (!entry.isFile()) continue
        const extension = entry.name.slice(entry.name.lastIndexOf(".")).toLowerCase()
        if (IGNORED_EXTENSIONS.has(extension) || entry.name.endsWith(".min.js")) continue
        const path = join(directory, entry.name)
        try {
          const info = await stat(path)
          result[relative(this.root, path).split(sep).join("/")] = info.size + ":" + info.mtimeMs
          visited++
        } catch { /* a concurrent delete is harmless */ }
      }
    }
    await walk(this.root, 0)
    return result
  }
  async changedFiles(limit = 250, captured?: ProjectSnapshot): Promise<string[]> {
    const current = captured ?? await this.capture()
    let previous: ProjectSnapshot = {}
    try { previous = JSON.parse(await readFile(this.statePath, "utf8")) as ProjectSnapshot } catch { /* first scan */ }
    const changed = Object.keys(current).filter(path => previous[path] !== current[path])
    const removed = Object.keys(previous).filter(path => current[path] === undefined)
    return [...changed, ...removed].sort().slice(0, limit)
  }
  async markCurrent(): Promise<void> {
    await this.markSnapshot(await this.capture())
  }
  async markSnapshot(snapshot: ProjectSnapshot, processedFiles?: string[]): Promise<void> {
    await mkdir(dirname(this.statePath), { recursive: true })
    let acknowledged = snapshot
    if (processedFiles) {
      let previous: ProjectSnapshot = {}
      try { previous = JSON.parse(await readFile(this.statePath, "utf8")) as ProjectSnapshot } catch { /* first scan */ }
      acknowledged = { ...previous }
      for (const file of processedFiles) {
        if (Object.prototype.hasOwnProperty.call(snapshot, file)) acknowledged[file] = snapshot[file]!
        else delete acknowledged[file]
      }
    }
    const temporary = this.statePath + "." + randomUUID() + ".tmp"
    await writeFile(temporary, JSON.stringify(acknowledged), { encoding: "utf8", mode: 0o600 })
    await rename(temporary, this.statePath)
  }
}
