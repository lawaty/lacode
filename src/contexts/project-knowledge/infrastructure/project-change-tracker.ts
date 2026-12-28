import { mkdir, readFile, readdir, rename, stat, writeFile } from "node:fs/promises"
import { dirname, join, relative, resolve, sep } from "node:path"
import { randomUUID } from "node:crypto"

const IGNORED = new Set([
  ".git", ".hg", ".svn", ".opencode", "node_modules", "dist", "build", "out", "coverage",
  ".next", ".turbo", ".cache", ".venv", "venv", "__pycache__", "vendor",
  "derived", "derived_outputs", "artifacts", "corpus", "corpora",
])
const IGNORED_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".pdf", ".zip", ".gz", ".tgz", ".mp4", ".mp3", ".wav", ".woff", ".woff2", ".ttf", ".otf", ".sqlite", ".db"])
type Snapshot = Record<string, string>

export class ProjectChangeTracker {
  private readonly root: string
  private readonly statePath: string
  constructor(root: string, stateDirectory: string) {
    this.root = resolve(root)
    this.statePath = join(stateDirectory, "lacode", "project-snapshots", this.key(), "snapshot.json")
  }
  private key() {
    // The state path is scoped by the absolute project root without exposing it in the filename.
    let hash = 2166136261
    for (const char of this.root) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619)
    return (hash >>> 0).toString(16)
  }
  private async current(): Promise<Snapshot> {
    const result: Snapshot = {}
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
  async changedFiles(limit = 100): Promise<string[]> {
    const current = await this.current()
    let previous: Snapshot = {}
    try { previous = JSON.parse(await readFile(this.statePath, "utf8")) as Snapshot } catch { /* first scan */ }
    const changed = Object.keys(current).filter(path => previous[path] !== current[path])
    const removed = Object.keys(previous).filter(path => current[path] === undefined)
    return [...changed, ...removed].sort().slice(0, limit)
  }
  async markCurrent(): Promise<void> {
    const snapshot = await this.current()
    await mkdir(dirname(this.statePath), { recursive: true })
    const temporary = this.statePath + "." + randomUUID() + ".tmp"
    await writeFile(temporary, JSON.stringify(snapshot), { encoding: "utf8", mode: 0o600 })
    await rename(temporary, this.statePath)
  }
}
