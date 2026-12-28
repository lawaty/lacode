export type MapMarker = "binding" | "provisional" | "disputed"
export type MapSpec = {
  file: string
  charter: string
  budget: number
  minEntries: number
  provisionalDays: number
}
export const MAP_SPECS: readonly MapSpec[] = [
  { file: "architecture.md", charter: "cross-context architecture and dependency boundaries", budget: 150, minEntries: 3, provisionalDays: 30 },
  { file: "contexts.md", charter: "context responsibilities, entry points, and invariants", budget: 200, minEntries: 3, provisionalDays: 30 },
  { file: "conventions.md", charter: "repository-specific engineering conventions", budget: 150, minEntries: 3, provisionalDays: 30 },
  { file: "workflows.md", charter: "runtime workflows worth tracing", budget: 150, minEntries: 2, provisionalDays: 30 },
  { file: "decisions.md", charter: "operative architectural constraints", budget: 120, minEntries: 1, provisionalDays: 30 },
]
export const VOCAB_FILE = "vocab.md"
export const VOCAB_LIMIT = 40
export const VOCAB_TEMPLATE = "# Vocabulary\n"
export type MapEntry = {
  startLine: number
  endLine: number
  marker: MapMarker
  rule: string
  pointer?: string
  section?: string
  verified?: string
}
export type KnowledgeIssue = {
  file: string
  line?: number
  kind: "missing" | "budget" | "schema" | "dangling" | "stale" | "charter" | "duplicate" | "archive" | "restatement"
  message: string
}
const ENTRY = /^[-*+]\s+\[(binding|provisional|disputed)\]\s+(.*)$/i
const POINTER = /(?:—|–|→|->)\s*See\s+`([^`\n]+)`(?:\s*§\s*([^()\n]+?))?\s*\(verified\s+(\d{4}-\d{2}-\d{2})\)\s*$/i
const DAY = 86_400_000
const isCalendarDate = (value: string) => {
  const parsed = new Date(value + "T00:00:00Z")
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value
}
const normalize = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()

export function parseMapEntries(text: string): MapEntry[] {
  const lines = text.split(/\r?\n/)
  const entries: MapEntry[] = []
  for (let i = 0; i < lines.length; i++) {
    const match = ENTRY.exec(lines[i] ?? "")
    if (!match) continue
    const start = i
    const body = [match[2]]
    i++
    while (i < lines.length && /^\s{2,}\S/.test(lines[i] ?? "")) body.push((lines[i++] ?? "").trim())
    i--
    const flat = body.join(" ").replace(/\s+/g, " ").trim()
    const pointer = POINTER.exec(flat)
    const rule = flat.replace(POINTER, "").trim()
    entries.push({
      startLine: start, endLine: i + 1,
      marker: match[1].toLowerCase() as MapMarker,
      rule,
      ...(pointer?.[1] ? { pointer: pointer[1] } : {}),
      ...(pointer?.[2] ? { section: pointer[2].trim() } : {}),
      ...(pointer?.[3] ? { verified: pointer[3] } : {}),
    })
  }
  return entries
}

export function validateMap(input: {
  file: string
  text: string
  now: number
  resolve: (pointer: string, section?: string) => { exists: boolean; sectionFound?: boolean; modifiedAt?: number; text?: string }
}): KnowledgeIssue[] {
  const spec = MAP_SPECS.find(item => item.file === input.file)
  if (!spec) return [{ file: input.file, kind: "schema", message: "Unknown map file" }]
  const lines = input.text.split(/\r?\n/)
  const nonBlank = lines.filter(line => line.trim()).length
  const entries = parseMapEntries(input.text)
  const issues: KnowledgeIssue[] = []
  const add = (kind: KnowledgeIssue["kind"], message: string, line?: number) =>
    issues.push({ file: input.file, kind, message, ...(line === undefined ? {} : { line: line + 1 }) })
  if (!nonBlank) add("charter", "Map file is empty")
  if (nonBlank > spec.budget) add("budget", `${nonBlank} non-blank lines exceeds ${spec.budget}`)
  if (entries.length < spec.minEntries) add("charter", `Expected at least ${spec.minEntries} useful entries for: ${spec.charter}`)
  if (entries.length && !entries.some(entry => entry.marker === "binding")) add("charter", "At least one binding constraint is required")
  if (/^\s*(?:#{1,6}\s*)?(?:\*\*)?(?:Context|Decision|Consequences|Alternatives|Status|Trade-?offs|Rationale)(?:\*\*)?\s*(?::|$)/im.test(input.text)) {
    add("schema", "Decision-record narrative is not allowed; record only the operative constraint")
  }
  if (/\b(?:archive of record|this (?:is|file is|map is) the only (?:copy|record)|exists only (?:in|here)|survives only here)\b/i.test(input.text)) {
    add("archive", "The derived map must never claim to be the only copy or archive of record")
  }
  const starts = new Set(entries.map(entry => entry.startLine))
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? ""
    if (/^\s*(?:[-*+] |\d+[.)] )/.test(line) && !starts.has(i)) add("schema", "Every list item must use a provenance marker", i)
    if (/^\s*\|.*\|\s*$/.test(line)) add("schema", "Tables are not allowed in the navigation map", i)
    if (/^\s*(?:```|~~~)/.test(line)) add("schema", "Fenced code blocks are not allowed in the navigation map", i)
  }
  for (const entry of entries) {
    const line = entry.startLine
    if (entry.endLine - entry.startLine > 3) add("schema", "An entry may occupy at most three lines", line)
    if (!entry.pointer) { add("schema", "Entry needs a source pointer", line); continue }
    if (/\.md$/i.test(entry.pointer) && !entry.section) add("schema", "Markdown page pointers require a §section", line)
    if (!entry.verified || !isCalendarDate(entry.verified)) {
      add("schema", "Entry needs a valid (verified YYYY-MM-DD) date", line); continue
    }
    const verifiedAt = Date.parse(entry.verified + "T00:00:00Z")
    if (verifiedAt > input.now + DAY) add("schema", "Verification date is in the future", line)
    const source = input.resolve(entry.pointer, entry.section)
    if (!source.exists) { add("dangling", `Source ${entry.pointer} does not exist; preserve the entry and report it`, line); continue }
    if (entry.section && source.sectionFound === false) { add("dangling", `Section §${entry.section} no longer exists in ${entry.pointer}`, line); continue }
    if (source.modifiedAt !== undefined && source.modifiedAt > verifiedAt + DAY) add("stale", `Source changed after verification; re-check ${entry.pointer}`, line)
    const numericClaims = entry.rule.match(/\b\d+(?:\.\d+)?\b/g) ?? []
    const sourceText = source.text ?? ""
    for (const number of numericClaims) if (!sourceText.includes(number)) add("stale", "Numeric claim " + number + " is absent from the cited source", line)
    const words = entry.rule.toLowerCase().match(/[a-z0-9_]+/g) ?? []
    const normalizedSource = sourceText.toLowerCase().replace(/[^a-z0-9_]+/g, " ")
    for (let offset = 0; offset <= words.length - 8; offset++) {
      const phrase = words.slice(offset, offset + 8).join(" ")
      if (phrase.length > 35 && normalizedSource.includes(phrase)) {
        add("restatement", "Entry repeats a long verbatim span from its cited source; summarize the constraint and point to the source", line)
        break
      }
    }
  }
  const seen = new Map<string, string>()
  for (const entry of entries) {
    const key = normalize(entry.rule)
    if (key.length < 12) continue
    const prior = seen.get(key)
    if (prior) add("duplicate", `Same rule already appears in ${prior}`, entry.startLine)
    else seen.set(key, input.file)
  }
  return issues
}

export function validateVocabulary(text: string): KnowledgeIssue[] {
  const lines = text.split(/\r?\n/)
  const first = lines.find(line => line.trim())
  const issues: KnowledgeIssue[] = []
  if (first !== "# Vocabulary") issues.push({ file: VOCAB_FILE, kind: "schema", message: "First non-blank line must be # Vocabulary" })
  const terms = lines.filter(line => line.startsWith("- ") && line.slice(2).trim())
  for (const [index, line] of lines.entries()) {
    if (!line.trim() || line === "# Vocabulary" || /^- \S.*$/.test(line)) continue
    issues.push({ file: VOCAB_FILE, kind: "schema", line: index + 1, message: "Only flat - term lines are allowed" })
  }
  if (terms.length > VOCAB_LIMIT) issues.push({ file: VOCAB_FILE, kind: "budget", message: `${terms.length} terms exceeds ${VOCAB_LIMIT}` })
  return issues
}

export function expireProvisionalEntries(file: string, text: string, now: number, canResolve: (pointer: string, section?: string) => boolean) {
  const spec = MAP_SPECS.find(item => item.file === file)
  if (!spec) return { text, removed: 0 }
  const lines = text.split(/\r?\n/)
  const entries = parseMapEntries(text)
  const remove = new Set<number>()
  for (const entry of entries) {
    if (entry.marker !== "provisional" || !entry.verified || !entry.pointer || !canResolve(entry.pointer, entry.section)) continue
    const verifiedAt = Date.parse(entry.verified + "T00:00:00Z")
    if (!Number.isFinite(verifiedAt) || now - verifiedAt <= spec.provisionalDays * DAY) continue
    for (let line = entry.startLine; line < entry.endLine; line++) remove.add(line)
  }
  if (!remove.size) return { text, removed: 0 }
  const kept = lines.filter((_, index) => !remove.has(index)).join("\n").replace(/\n{3,}/g, "\n\n")
  return { text: kept.endsWith("\n") ? kept : kept + "\n", removed: remove.size }
}
