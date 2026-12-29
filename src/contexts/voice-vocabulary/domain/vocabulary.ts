export type ProjectVocabulary = { terms: string[] }

const STOP = new Set(["the", "and", "for", "with", "from", "this", "that", "test", "tests", "build", "src", "lib", "docs", "config"])

export function parseProjectVocabulary(text: string, maxTerms = 40): ProjectVocabulary {
  const terms: string[] = []
  const seen = new Set<string>()
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^\s*-\s+(.+?)\s*$/)
    if (!match) continue
    const term = match[1].trim().replace(/^[`'"]+|[`'"]+$/g, "")
    const key = term.toLowerCase()
    if (term.length < 2 || term.length > 40 || !/[a-z]/i.test(term) || STOP.has(key) || seen.has(key)) continue
    seen.add(key)
    terms.push(term)
    if (terms.length >= maxTerms) break
  }
  return { terms }
}

export function vocabularyPrompt(terms: readonly string[]): string | undefined {
  return terms.length ? "Project vocabulary (preserve these spellings): " + terms.join(", ") : undefined
}
