// Sync a derived term list into Hex's SHARED vocabulary. The invariant that
// matters: this module only ever removes terms it previously added itself, so
// a term a user typed into Hex by hand is never taken away. Ownership is
// tracked in a small local state file; Hex itself is the source of truth for
// what is currently present.
//
// Everything here degrades: a missing `hex` binary, a malformed list reply, a
// failed add/remove or an unwritable state file all leave the process running
// and never throw out of `syncHexVocabulary`.
import { execFile } from "node:child_process"
import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { promisify } from "node:util"

const execFileAsync = promisify(execFile)

export type HexVocabularyEntry = { term: string; sounds_like?: string[] }
export type HexVocabularyState = { version: 1; terms: string[] }
export type HexRunResult = { ok: boolean; stdout?: string }
export type HexVocabularyDeps = {
  run: (args: string[]) => Promise<HexRunResult>
  readState: () => Promise<HexVocabularyState | null>
  writeState: (state: HexVocabularyState) => Promise<void>
  log: (message: string) => void
}
export type HexSyncResult = { added: string[]; removed: string[]; kept: string[]; skipped: boolean }

const SKIPPED = (): HexSyncResult => ({ added: [], removed: [], kept: [], skipped: true })

/**
 * Reconcile `desiredTerms` with Hex's shared vocabulary.
 *
 * Comparison is case-insensitive throughout. Removals run before additions so
 * a rename does not briefly collide. Only terms recorded in the previous state
 * are eligible for removal, and only if they are still present in Hex.
 */
export async function syncHexVocabulary(desiredTerms: string[], deps: HexVocabularyDeps): Promise<HexSyncResult> {
  const safeLog = (message: string): void => {
    try {
      deps.log(message)
    } catch {
      /* logging is best effort and must never break a sync */
    }
  }

  try {
    // 1. Read what Hex actually has. A failed or unparseable list means we do
    //    not know enough to safely remove anything, so we stop before writing.
    const listed = await deps.run(["vocabulary", "list", "--json"])
    if (!listed || listed.ok !== true) {
      safeLog("hex vocabulary: could not list current terms; skipping sync")
      return SKIPPED()
    }

    const current = new Set<string>()
    try {
      const parsed = JSON.parse(typeof listed.stdout === "string" ? listed.stdout : "") as unknown
      const entries = parsed && typeof parsed === "object" && Array.isArray((parsed as { entries?: unknown }).entries)
        ? (parsed as { entries: unknown[] }).entries
        : []
      for (const entry of entries) {
        const term = entry && typeof entry === "object" ? (entry as { term?: unknown }).term : undefined
        if (typeof term === "string") current.add(term.toLowerCase())
      }
    } catch {
      safeLog("hex vocabulary: could not parse the current term list; skipping sync")
      return SKIPPED()
    }

    // 2. Read ownership. A missing or invalid state file means we own nothing.
    let previous: HexVocabularyState = { version: 1, terms: [] }
    try {
      const state = await deps.readState()
      if (state && state.version === 1 && Array.isArray(state.terms)) previous = state
    } catch {
      previous = { version: 1, terms: [] }
    }

    const desired = new Set(desiredTerms.map((term) => term.toLowerCase()))

    const toRemove: string[] = []
    for (const term of previous.terms) {
      const lower = term.toLowerCase()
      if (!desired.has(lower) && current.has(lower)) toRemove.push(term)
    }

    const toAdd: string[] = []
    const kept: string[] = []
    for (const term of desiredTerms) {
      if (current.has(term.toLowerCase())) kept.push(term)
      else toAdd.push(term)
    }

    const added: string[] = []
    const removed: string[] = []

    // 3. Removals first, then additions. A single failed command is skipped;
    //    it neither aborts the run nor gets recorded as a success.
    for (const term of toRemove) {
      try {
        const result = await deps.run(["vocabulary", "remove", term, "--json"])
        if (result && result.ok === true) removed.push(term)
      } catch {
        /* one bad command does not stop the rest */
      }
    }
    for (const term of toAdd) {
      try {
        const result = await deps.run(["vocabulary", "add", term, "--json"])
        if (result && result.ok === true) added.push(term)
      } catch {
        /* one bad command does not stop the rest */
      }
    }

    // 4. Persist only what we still own: previously owned terms that are still
    //    desired, plus terms we just added successfully. Manual terms that
    //    happen to be desired are kept in Hex but never become ours.
    const terms: string[] = []
    const seen = new Set<string>()
    const remember = (term: string): void => {
      const lower = term.toLowerCase()
      if (seen.has(lower)) return
      seen.add(lower)
      terms.push(term)
    }
    for (const term of previous.terms) {
      if (desired.has(term.toLowerCase())) remember(term)
    }
    for (const term of added) remember(term)

    try {
      await deps.writeState({ version: 1, terms })
    } catch {
      /* a state write is best effort; Hex is already in sync */
    }

    return { added, removed, kept, skipped: false }
  } catch (error) {
    safeLog(`hex vocabulary: unexpected error; skipping sync (${String(error)})`)
    return SKIPPED()
  }
}

const defaultRunCommand = async (cmd: string, args: string[]): Promise<{ ok: boolean; stdout: string }> => {
  try {
    const { stdout } = await execFileAsync(cmd, args, { timeout: 15000, maxBuffer: 1 << 20 })
    return { ok: true, stdout: typeof stdout === "string" ? stdout : "" }
  } catch {
    // ENOENT (hex not installed), a timeout, a non-zero exit: all mean "no
    // usable result" and are reported as a plain failure.
    return { ok: false, stdout: "" }
  }
}

/**
 * Wire the real `hex` CLI and the local state file behind `HexVocabularyDeps`.
 * Every external effect is overridable so tests never spawn a process or touch
 * the filesystem.
 */
export function createHexCliDeps(opts: {
  runCommand?: (cmd: string, args: string[]) => Promise<{ ok: boolean; stdout: string }>
  statePath?: string
  log?: (message: string) => void
} = {}): HexVocabularyDeps {
  const runCommand = opts.runCommand ?? defaultRunCommand
  const configHome = process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config")
  const statePath = opts.statePath ?? `${configHome}/lacode/hex-vocabulary.json`
  const log = opts.log ?? (() => {})

  return {
    run: async (args) => {
      try {
        const result = await runCommand("hex", args)
        return { ok: result.ok, stdout: result.stdout }
      } catch {
        return { ok: false, stdout: "" }
      }
    },

    readState: async () => {
      try {
        const parsed = JSON.parse(await readFile(statePath, "utf8")) as unknown
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null
        const candidate = parsed as Partial<HexVocabularyState>
        if (candidate.version !== 1 || !Array.isArray(candidate.terms)) return null
        if (!candidate.terms.every((term) => typeof term === "string")) return null
        return { version: 1, terms: candidate.terms as string[] }
      } catch {
        return null
      }
    },

    writeState: async (state) => {
      try {
        await mkdir(dirname(statePath), { recursive: true })
        const tmp = `${statePath}.tmp`
        await writeFile(tmp, JSON.stringify(state))
        await rename(tmp, statePath)
      } catch {
        /* best effort: a lost ownership note only means a later run may skip a removal */
      }
    },

    log,
  }
}
