import { randomUUID } from "node:crypto"
import { lstat, mkdir, readFile, realpath, rename, stat, writeFile } from "node:fs/promises"
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { MAP_SPECS, VOCAB_FILE, VOCAB_TEMPLATE } from "../domain/map-contract.ts"
import type { ProjectKnowledgeRepository, SourceReference } from "../application/ports.ts"

function normalizeHeading(value: string) {
  return value.toLowerCase().replace(/[`*_]/g, "").replace(/^\s*\d+(?:\.\d+)*[.)]?\s*/, "").replace(/[^a-z0-9]+/g, " ").trim()
}
function sectionText(source: string, wanted: string): string | undefined {
  const lines = source.split(/\r?\n/)
  const target = normalizeHeading(wanted)
  for (let index = 0; index < lines.length; index++) {
    const match = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(lines[index] ?? "")
    if (!match) continue
    const heading = normalizeHeading(match[2] ?? "")
    if (!(heading === target || heading.includes(target) || target.includes(heading))) continue
    let end = lines.length
    for (let cursor = index + 1; cursor < lines.length; cursor++) {
      const next = /^(#{1,6})\s+/.exec(lines[cursor] ?? "")
      if (next && next[1]!.length <= match[1]!.length) { end = cursor; break }
    }
    return lines.slice(index + 1, end).join("\n")
  }
  return undefined
}

export class FileProjectKnowledgeRepository implements ProjectKnowledgeRepository {
  private readonly root: string
  private readonly mapDirectory: string
  private readonly allowed = new Set([...MAP_SPECS.map(spec => spec.file), VOCAB_FILE])
  constructor(root: string, mapDirectory = ".lacode/context") {
    this.root = resolve(root)
    this.mapDirectory = resolve(this.root, mapDirectory)
    const rel = relative(this.root, this.mapDirectory)
    if (rel.startsWith("..") || isAbsolute(rel)) throw new Error("Project map directory must remain inside the project root")
  }

  private async safeMapDirectory(create: boolean): Promise<string | undefined> {
    if (create) await mkdir(this.mapDirectory, { recursive: true })
    try {
      const [rootReal, mapReal] = await Promise.all([realpath(this.root), realpath(this.mapDirectory)])
      const rel = relative(rootReal, mapReal)
      if (rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)) {
        throw new Error("Project context map directory resolves outside the project root")
      }
      return mapReal
    } catch (error) {
      if (!create && (error as { code?: string }).code === "ENOENT") return undefined
      throw error
    }
  }

  async readMap(file: string): Promise<string | undefined> {
    if (!this.allowed.has(file)) throw new Error("Cartographer may only read its six owned map files")
    const directory = await this.safeMapDirectory(false)
    if (!directory) return
    const target = join(directory, file)
    try {
      const info = await lstat(target)
      if (info.isSymbolicLink() || !info.isFile()) throw new Error("Cartographer map entries must be regular files")
      return await readFile(target, "utf8")
    } catch (error) {
      if ((error as { code?: string }).code === "ENOENT") return undefined
      throw error
    }
  }

  async writeMap(file: string, content: string): Promise<void> {
    if (!this.allowed.has(file)) throw new Error("Cartographer may only write its six owned map files")
    const directory = await this.safeMapDirectory(true)
    if (!directory) throw new Error("Unable to create project context map directory")
    const target = join(directory, file)
    const temporary = target + "." + process.pid + "." + randomUUID() + ".tmp"
    await writeFile(temporary, content, { encoding: "utf8", mode: 0o600 })
    await rename(temporary, target)
  }

  async ensureVocabulary(): Promise<boolean> {
    if (await this.readMap(VOCAB_FILE) !== undefined) return false
    await this.writeMap(VOCAB_FILE, VOCAB_TEMPLATE)
    return true
  }

  async resolveSource(pointer: string, section?: string): Promise<SourceReference> {
    const clean = pointer.trim().replace(/^`|`$/g, "").replace(/[\\/]$/, "")
      .replace(/(?::\d+(?:-\d+)?|#L\d+(?:-L?\d+)?)$/i, "")
    if (!clean || isAbsolute(clean)) return { exists: false }
    const candidate = resolve(this.root, clean)
    const lexical = relative(this.root, candidate)
    if (lexical === ".." || lexical.startsWith(".." + sep) || isAbsolute(lexical)) return { exists: false }
    try {
      const [rootReal, fileReal] = await Promise.all([realpath(this.root), realpath(candidate)])
      const realRelative = relative(rootReal, fileReal)
      if (realRelative === ".." || realRelative.startsWith(".." + sep) || isAbsolute(realRelative)) return { exists: false }
      const info = await stat(fileReal)
      if (!info.isFile()) return { exists: false }
      let text: string | undefined
      if (info.size <= 512 * 1024) text = await readFile(fileReal, "utf8")
      if (section && text !== undefined) {
        const found = sectionText(text, section)
        return { exists: true, sectionFound: found !== undefined, modifiedAt: info.mtimeMs, text: found ?? text }
      }
      return { exists: true, modifiedAt: info.mtimeMs, ...(text === undefined ? {} : { text }) }
    } catch {
      return { exists: false }
    }
  }
}
