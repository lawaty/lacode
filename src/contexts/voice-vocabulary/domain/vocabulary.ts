export type ProjectVocabulary = { terms: string[] }

const STOP = new Set([
  "the", "and", "for", "with", "from", "this", "that", "dev", "deps",
  "dependencies", "scripts", "package", "name", "version", "main", "type",
  "module", "exports", "files", "test", "tests", "build", "dist", "src",
  "lib", "require", "require-dev", "plugin", "plugins", "core", "utils",
  "util", "common", "types", "index", "bin", "docs", "example", "examples",
  "config", "configs", "client", "server", "shared", "app", "apps", "libs",
  "helpers", "parser",
])

function trimTerm(raw: string): string {
  return raw.trim().replace(/^[\s`'"]+|[\s`'"]+$/g, "")
}

function passes(term: string): boolean {
  if (!term || term.length < 2 || term.length > 40 || !/[A-Za-z]/.test(term)) return false
  if (term.includes("://") || STOP.has(term.toLowerCase())) return false
  const version = term.replace(/^[vV^~<>=]+/, "")
  if (/^\d+(?:\.\d+)*(?:[-+][0-9A-Za-z.-]+)?$/.test(version)) return false
  return true
}

export function parseProjectVocabulary(text: string, maxTerms = 40): ProjectVocabulary {
  const terms: string[] = []
  const seen = new Set<string>()
  const cap = Number.isFinite(maxTerms) ? Math.max(0, Math.floor(maxTerms)) : 0
  if (cap === 0) return { terms }
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^\s*-\s+(.+?)\s*$/)
    if (!match) continue
    const term = trimTerm(match[1])
    if (!passes(term)) continue
    const key = term.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    terms.push(term)
    if (terms.length >= cap) break
  }
  return { terms }
}

export function vocabularyPrompt(terms: readonly string[]): string | undefined {
  return terms.length ? "Project vocabulary (preserve these spellings): " + terms.join(", ") : undefined
}
