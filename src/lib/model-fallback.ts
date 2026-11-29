import { readdir, readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { providerOf, resolveModels, type Slot } from "./pool.ts"

export type PoolSlot = { model: string; provider: string; index: number; fallback: boolean }

export type ModelFallbackDeps = {
  resolveModels?: () => { slots: PoolSlot[]; fallbackSlots?: PoolSlot[] }
  now?: () => number
  readCooldowns?: () => Promise<Set<string>>
  readDefaultModel?: () => Promise<string | undefined>
}

function mapSlot(slot: Slot, fallback: boolean): PoolSlot {
  return {
    model: slot.model,
    provider: providerOf(slot.model),
    index: slot.index,
    fallback,
  }
}

function defaultResolveModels(): { slots: PoolSlot[]; fallbackSlots?: PoolSlot[] } {
  try {
    const source = resolveModels()
    const slots = source.slots.filter((slot) => !slot.fallback).map((slot) => mapSlot(slot, false))
    const fallbackSlots = source.slots.filter((slot) => slot.fallback).map((slot) => mapSlot(slot, true))
    return fallbackSlots.length > 0 ? { slots, fallbackSlots } : { slots }
  } catch {
    return { slots: [] }
  }
}

function cooldownDir(): string {
  const dataHome = process.env.XDG_DATA_HOME || join(process.env.HOME || homedir(), ".local", "share")
  return join(dataHome, "opencode", "agent-pool")
}

/** Read active cooldown records without pruning or deleting expired files. */
async function readCooldownFiles(now: () => number): Promise<Set<string>> {
  const cooling = new Set<string>()
  try {
    const at = now()
    const dir = cooldownDir()
    const entries = await readdir(dir)
    for (const entry of entries) {
      if (!entry.startsWith("limit.") || !entry.endsWith(".json")) continue
      try {
        const parsed: unknown = JSON.parse(await readFile(join(dir, entry), "utf8"))
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue
        const { model, until } = parsed as { model?: unknown; until?: unknown }
        if (
          typeof model !== "string" ||
          model.length === 0 ||
          typeof until !== "number" ||
          !Number.isFinite(until) ||
          until <= at
        ) continue
        cooling.add(model)
      } catch {
        // A malformed or unreadable sibling says nothing about the other models.
      }
    }
  } catch {
    // Missing state is the same as no active cooldowns.
  }
  return cooling
}

export async function activeCooldowns(deps: ModelFallbackDeps = {}): Promise<Set<string>> {
  try {
    const read = deps?.readCooldowns ?? (() => readCooldownFiles(deps?.now ?? Date.now))
    const cooling = await read()
    return cooling instanceof Set ? cooling : new Set()
  } catch {
    return new Set()
  }
}

export async function isCooling(model: string, deps: ModelFallbackDeps = {}): Promise<boolean> {
  try {
    return (await activeCooldowns(deps)).has(model)
  } catch {
    return false
  }
}

export async function openCodeGoModels(deps: ModelFallbackDeps = {}): Promise<string[]> {
  try {
    const source = (deps?.resolveModels ?? defaultResolveModels)()
    const cooling = await activeCooldowns(deps)
    const primary = Array.isArray(source?.slots) ? source.slots : []
    const fallback = Array.isArray(source?.fallbackSlots) ? source.fallbackSlots : []
    const seen = new Set<string>()
    const models: string[] = []
    for (const slot of [...primary, ...fallback]) {
      if (!slot || slot.provider !== "opencode-go" || typeof slot.model !== "string" || slot.model.length === 0) continue
      if (seen.has(slot.model) || cooling.has(slot.model)) continue
      seen.add(slot.model)
      models.push(slot.model)
    }
    return models
  } catch {
    return []
  }
}

export async function pickFallbackModel(deps: ModelFallbackDeps = {}): Promise<string | undefined> {
  try {
    return (await openCodeGoModels(deps))[0]
  } catch {
    return undefined
  }
}

/**
 * Turn JSONC into strict JSON without pulling in the JSONC parser package: its
 * bundled UMD build uses a dynamic `require("./impl/format")` which fails inside
 * the installed CLI. Two string-aware passes keep line comments, block comments
 * and commas that live inside string values untouched.
 */
function stripJsonc(text: string): string {
  let withoutComments = ""
  let i = 0
  let inString = false
  let escaped = false
  while (i < text.length) {
    const ch = text[i]
    if (inString) {
      withoutComments += ch
      if (escaped) escaped = false
      else if (ch === "\\") escaped = true
      else if (ch === '"') inString = false
      i++
      continue
    }
    if (ch === '"') {
      inString = true
      withoutComments += ch
      i++
      continue
    }
    if (ch === "/" && text[i + 1] === "/") {
      i += 2
      while (i < text.length && text[i] !== "\n" && text[i] !== "\r") i++
      continue
    }
    if (ch === "/" && text[i + 1] === "*") {
      i += 2
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++
      i += 2
      continue
    }
    withoutComments += ch
    i++
  }

  let result = ""
  let j = 0
  inString = false
  escaped = false
  while (j < withoutComments.length) {
    const ch = withoutComments[j]
    if (inString) {
      result += ch
      if (escaped) escaped = false
      else if (ch === "\\") escaped = true
      else if (ch === '"') inString = false
      j++
      continue
    }
    if (ch === '"') {
      inString = true
      result += ch
      j++
      continue
    }
    if (ch === ",") {
      let k = j + 1
      while (k < withoutComments.length && /\s/.test(withoutComments[k])) k++
      if (k < withoutComments.length && (withoutComments[k] === "}" || withoutComments[k] === "]")) {
        j++
        continue
      }
    }
    result += ch
    j++
  }
  return result
}

async function defaultReadDefaultModel(): Promise<string | undefined> {
  try {
    const base = process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config")
    const text = await readFile(join(base, "opencode", "opencode.jsonc"), "utf8")
    const parsed: unknown = JSON.parse(stripJsonc(text))
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined
    const model = (parsed as { model?: unknown }).model
    return typeof model === "string" && model.length > 0 ? model : undefined
  } catch {
    return undefined
  }
}

/** Read OpenCode's configured default without throwing into a caller. */
export async function readDefaultModel(deps: ModelFallbackDeps = {}): Promise<string | undefined> {
  try {
    const model = deps?.readDefaultModel ? await deps.readDefaultModel() : await defaultReadDefaultModel()
    return typeof model === "string" && model.length > 0 ? model : undefined
  } catch {
    return undefined
  }
}
