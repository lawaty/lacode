// Derive a small, bounded vocabulary of project + tech-stack terms for Hex
// dictation. Pure helper: it lives in src/lib/ and exports no plugin. All I/O
// goes through an injected readFile seam so tests never touch the real disk.

import { readFile } from "node:fs/promises"
import { existsSync } from "node:fs"
import { basename, join } from "node:path"

function resolveVocabPath(root: string): string {
  const current = join(root, ".lacode", "context")
  const legacy = join(root, ".opencode", "context")
  return join(existsSync(current) ? current : existsSync(legacy) ? legacy : current, "vocab.md")
}

export type ProjectVocabularyOptions = {
  root: string;
  readFile?: (path: string) => Promise<string | null>;
  maxTerms?: number;
}

const DEFAULT_MAX_TERMS = 40

const STOP = new Set([
  "the", "and", "for", "with", "from", "this", "that", "dev", "deps",
  "dependencies", "scripts", "package", "name", "version", "main", "type",
  "module", "exports", "files", "test", "tests", "build", "dist", "src",
  "lib", "require", "require-dev",
  "plugin", "plugins", "core", "utils", "util", "common", "types", "index",
  "bin", "docs", "example", "examples", "config", "configs", "client",
  "server", "shared", "app", "apps", "libs", "helpers", "parser",
])

const defaultReadFile = async (path: string): Promise<string | null> => {
  try {
    return await readFile(path, "utf8")
  } catch {
    return null
  }
}

// Trim surrounding whitespace, backticks and quotes without touching the
// term's interior (slashes, @scopes and dots are kept as written).
const trimTerm = (raw: unknown): string =>
  String(raw ?? "").trim().replace(/^[\s`'"]+|[\s`'"]+$/g, "")

// Trim whitespace/backticks/quotes. A scoped npm name (@scope/pkg) yields two
// terms: the scope without its leading @ and the package segment. Other
// path-like values (github.com/a/b, vendor/pkg) collapse to their last segment;
// a leading @ is dropped there. Everything else keeps its full package name.
const normalize = (raw: unknown): string[] => {
  let s = trimTerm(raw)
  if (s.startsWith("@") && s.includes("/")) {
    const slash = s.indexOf("/")
    const scope = s.slice(1, slash)
    const pkg = s.slice(slash + 1).split("/").pop() ?? ""
    return [scope, pkg]
  }
  if (s.includes("/")) {
    s = s.slice(s.lastIndexOf("/") + 1)
    if (s.startsWith("@")) s = s.slice(1)
  }
  return [s]
}

// A candidate made only of a version specifier is not a vocabulary term.
const isVersion = (s: string): boolean => {
  const t = s.replace(/^[vV^~<>=]+/, "")
  return /^\d+(?:\.\d+)*(?:[-+][0-9A-Za-z.-]+)?$/.test(t)
}

const passes = (s: string): boolean => {
  if (!s) return false
  if (s.length < 2 || s.length > 40) return false
  if (!/[A-Za-z]/.test(s)) return false
  if (s.includes("://")) return false
  if (isVersion(s)) return false
  if (STOP.has(s.toLowerCase())) return false
  return true
}

// Parse the curated .lacode/context/vocab.md. Only dash bullets are read;
// headings, blank lines, comments and every other line are ignored. Each term
// is kept verbatim (no last-"/"-segment normalization), filtered by passes(),
// deduped case-insensitively with first case/order preserved, then capped.
export function parseVocabMd(text: string, maxTerms: number): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  const cap = Number.isFinite(maxTerms) ? Math.max(0, Math.floor(maxTerms)) : 0
  for (const raw of String(text ?? "").split(/\r?\n/)) {
    const m = raw.match(/^\s*-\s+(.+?)\s*$/)
    if (!m) continue
    const term = trimTerm(m[1])
    if (!passes(term)) continue
    const key = term.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(term)
  }
  return out.slice(0, cap)
}

// Leading package name of a requirement line, before any version operator
// (==, >=, <=, ~=, !=, [, space) or inline comment.
const requirementName = (raw: unknown): string => {
  let s = String(raw ?? "").trim().replace(/^[\s`'"]+|[\s`'"]+$/g, "")
  const hash = s.indexOf("#")
  if (hash >= 0) s = s.slice(0, hash).trim()
  const m = s.match(/^[A-Za-z0-9_][A-Za-z0-9_.-]*/)
  return m ? m[0] : ""
}

const parsePackageJson = (text: string): string[] => {
  const data = JSON.parse(text)
  const out: string[] = []
  if (typeof data?.name === "string") out.push(data.name)
  for (const field of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
    const group = data?.[field]
    if (group && typeof group === "object") {
      for (const key of Object.keys(group)) out.push(key)
    }
  }
  return out
}

const parseComposer = (text: string): string[] => {
  const data = JSON.parse(text)
  const out: string[] = []
  if (typeof data?.name === "string") out.push(data.name)
  for (const field of ["require", "require-dev"]) {
    const group = data?.[field]
    if (group && typeof group === "object") {
      for (const key of Object.keys(group)) out.push(key)
    }
  }
  return out
}

const parseGoMod = (text: string): string[] => {
  const out: string[] = []
  let inRequireBlock = false
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/\/\/.*$/, "").trim()
    if (!line) continue
    if (inRequireBlock) {
      if (line === ")") {
        inRequireBlock = false
        continue
      }
      const first = line.split(/\s+/)[0]
      if (first) out.push(first)
      continue
    }
    if (/^require\s*\(/.test(line)) {
      inRequireBlock = true
      continue
    }
    const mod = line.match(/^module\s+(\S+)/)
    if (mod) {
      out.push(mod[1])
      continue
    }
    const req = line.match(/^require\s+(\S+)/)
    if (req) out.push(req[1])
  }
  return out
}

const parseCargo = (text: string): string[] => {
  const out: string[] = []
  let section = ""
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    const sec = line.match(/^\[([^\]]+)\]/)
    if (sec) {
      section = sec[1].trim()
      continue
    }
    if (!line || line.startsWith("#")) continue
    const eq = line.indexOf("=")
    if (eq < 0) continue
    const key = line.slice(0, eq).trim().replace(/^[\s`'"]+|[\s`'"]+$/g, "")
    const value = line.slice(eq + 1).split("#")[0].trim()
    if (section === "package" && key === "name") {
      out.push(value)
    } else if (section === "dependencies" || section === "dev-dependencies") {
      out.push(key)
    }
  }
  return out
}

const parsePyproject = (text: string): string[] => {
  const out: string[] = []
  let section = ""
  let collecting = false
  let buf = ""

  const flush = () => {
    if (!collecting) return
    for (const entry of buf.split(",")) {
      const name = requirementName(entry)
      if (name) out.push(name)
    }
    collecting = false
    buf = ""
  }

  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (collecting) {
      const close = line.indexOf("]")
      if (close >= 0) {
        buf += " " + line.slice(0, close)
        flush()
      } else {
        buf += " " + line
      }
      continue
    }
    const sec = line.match(/^\[([^\]]+)\]/)
    if (sec) {
      flush()
      section = sec[1].trim()
      continue
    }
    if (!line || line.startsWith("#")) continue
    const eq = line.indexOf("=")
    if (eq < 0) continue
    const key = line.slice(0, eq).trim().replace(/^[\s`'"]+|[\s`'"]+$/g, "")
    const value = line.slice(eq + 1).trim()
    if ((section === "project" || section === "tool.poetry") && key === "name") {
      out.push(value.split("#")[0].trim())
    } else if (section === "project" && key === "dependencies") {
      if (value.startsWith("[")) {
        const close = value.indexOf("]")
        if (close >= 0) {
          for (const entry of value.slice(1, close).split(",")) {
            const name = requirementName(entry)
            if (name) out.push(name)
          }
        } else {
          collecting = true
          buf = value.slice(1)
        }
      }
    } else if (section === "tool.poetry.dependencies") {
      out.push(key)
    }
  }
  flush()
  return out
}

const parseRequirements = (text: string): string[] => {
  const out: string[] = []
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith("#")) continue
    const name = requirementName(line)
    if (name) out.push(name)
  }
  return out
}

const parseGemfile = (text: string): string[] => {
  const out: string[] = []
  for (const raw of text.split(/\r?\n/)) {
    const m = raw.match(/^\s*gem\s+(['"`])([^'"`]+)\1/)
    if (m) out.push(m[2])
  }
  return out
}

const SOURCES: Array<[string, (text: string) => string[]]> = [
  ["package.json", parsePackageJson],
  ["composer.json", parseComposer],
  ["go.mod", parseGoMod],
  ["Cargo.toml", parseCargo],
  ["pyproject.toml", parsePyproject],
  ["requirements.txt", parseRequirements],
  ["Gemfile", parseGemfile],
]

export async function deriveProjectVocabulary(opts: ProjectVocabularyOptions): Promise<string[]> {
  const root = typeof opts?.root === "string" ? opts.root : ""
  const read = typeof opts?.readFile === "function" ? opts.readFile : defaultReadFile
  const cap = typeof opts?.maxTerms === "number" && Number.isFinite(opts.maxTerms)
    ? Math.max(0, Math.floor(opts.maxTerms))
    : DEFAULT_MAX_TERMS

  // Prefer the curated vocabulary when it yields usable terms. Read it through
  // the same injected seam as the manifests; a missing/unreadable file simply
  // falls through to the manifest derivation below.
  let vocabText: string | null = null
  try {
    vocabText = await read(resolveVocabPath(root))
  } catch {
    vocabText = null
  }
  if (typeof vocabText === "string") {
    let terms: string[] = []
    try {
      terms = parseVocabMd(vocabText, cap)
    } catch {
      terms = []
    }
    if (terms.length > 0) {
      // The project name is always present, as on the manifest path.
      try {
        const base = basename(root)
        if (passes(base) && !terms.some((t) => t.toLowerCase() === base.toLowerCase())) {
          terms.push(base)
        }
      } catch {
        // A bad root must not sink the whole derivation.
      }
      return terms.slice(0, cap)
    }
  }

  // Fall back to the manifest derivation exactly as before.
  const out: string[] = []
  const seen = new Set<string>()
  const add = (raw: unknown) => {
    for (const term of normalize(raw)) {
      if (!passes(term)) continue
      const key = term.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      out.push(term)
    }
  }

  // The project name is always first.
  try {
    add(basename(root))
  } catch {
    // A bad root must not sink the whole derivation.
  }

  for (const [file, parser] of SOURCES) {
    let text: string | null
    try {
      text = await read(join(root, file))
    } catch {
      continue
    }
    if (typeof text !== "string") continue
    let candidates: string[]
    try {
      candidates = parser(text)
    } catch {
      continue
    }
    if (!Array.isArray(candidates)) continue
    for (const candidate of candidates) add(candidate)
  }

  return out.slice(0, cap)
}
