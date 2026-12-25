import { existsSync, readdirSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { parseSlotText, resolveModels, slotCeiling, USER_MODELS_PATH, USER_MODELS_TXT, type Slot } from "./pool.ts"

/**
 * A compact slot view for a TUI sidebar. `index` is the slot's 1-based pool
 * index (the same number stored as `k` on pool claims and shown by pool_status).
 */
export type PoolSidebarSlot = {
  index: number
  model: string
  weight: number
  ceiling: number
  load: number
  coolingUntil?: number
  coolingReason?: string
  quarantined?: boolean
  standby?: boolean
  lastResort?: boolean
}

export type PoolSidebarSnapshot = {
  slots: PoolSidebarSlot[]
  rows: string[]
  /** Number of slots currently carrying load. */
  active: number
}

type ClaimLike = { k?: unknown; m?: unknown }
type LimitLike = { model?: unknown; until?: unknown; reason?: unknown }
type QuarantineLike = { model?: unknown }

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined

const asString = (value: unknown): string | undefined => (typeof value === "string" && value.trim() !== "" ? value : undefined)

const asFiniteNumber = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined

const asSlotIndex = (value: unknown): number | undefined => {
  const n = asFiniteNumber(value)
  if (n === undefined || !Number.isInteger(n) || n <= 0) return undefined
  return n
}

function parseSlot(value: unknown): Slot | undefined {
  const rec = asRecord(value)
  if (!rec) return undefined
  const index = asSlotIndex(rec.index)
  const model = asString(rec.model)
  const weight = asFiniteNumber(rec.weight)
  if (index === undefined || !model || model.indexOf("/") < 0 || weight === undefined || weight <= 0) return undefined
  const ceilingRaw = asFiniteNumber(rec.ceiling)
  const ceiling = ceilingRaw !== undefined && ceilingRaw > 0 ? Math.floor(ceilingRaw) : undefined
  const slot: Slot = {
    index,
    model,
    weight,
    ...(ceiling !== undefined ? { ceiling } : {}),
    ...(rec.lastResort === true ? { lastResort: true } : {}),
    ...(rec.standby === true ? { standby: true } : {}),
  }
  return slot
}

function parseClaim(value: unknown): { k: number; m?: string } | undefined {
  const rec = asRecord(value)
  if (!rec) return undefined
  const k = asSlotIndex(rec.k)
  if (k === undefined) return undefined
  const m = asString(rec.m)
  return { k, ...(m ? { m } : {}) }
}

function parseLimit(value: unknown): { model: string; until: number; reason?: string } | undefined {
  const rec = asRecord(value)
  if (!rec) return undefined
  const model = asString(rec.model)
  const until = asFiniteNumber(rec.until)
  if (!model || until === undefined) return undefined
  const reason = asString(rec.reason)
  return { model, until, ...(reason ? { reason } : {}) }
}

function parseQuarantine(value: unknown): { model: string } | undefined {
  const rec = asRecord(value)
  if (!rec) return undefined
  const model = asString(rec.model)
  if (!model) return undefined
  return { model }
}

function formatRow(slot: PoolSidebarSlot): string {
  const flags = [
    slot.standby ? " [standby]" : "",
    slot.lastResort ? " [last-resort]" : "",
    slot.coolingUntil !== undefined ? " cooling" : "",
    slot.quarantined ? " quarantined" : "",
  ].join("")
  return `${slot.index} ${slot.model} ${slot.load}/${slot.ceiling}${flags}`
}

/**
 * Build a sidebar snapshot from already-loaded pool state. Pure: no filesystem
 * access, no mutation, no clock reads except the optional `now` override.
 */
export function buildPoolSidebarSnapshot(input: {
  slots: unknown[]
  claims: unknown[]
  limits: unknown[]
  quarantines: unknown[]
  now?: number
}): PoolSidebarSnapshot {
  const now = input.now ?? Date.now()
  const slots = (Array.isArray(input.slots) ? input.slots : [])
    .map(parseSlot)
    .filter((slot): slot is Slot => slot !== undefined)
    .sort((a, b) => a.index - b.index)

  const claims = (Array.isArray(input.claims) ? input.claims : [])
    .map(parseClaim)
    .filter((claim): claim is { k: number; m?: string } => claim !== undefined)

  const limits = (Array.isArray(input.limits) ? input.limits : [])
    .map(parseLimit)
    .filter((limit): limit is { model: string; until: number; reason?: string } => limit !== undefined)

  const quarantines = (Array.isArray(input.quarantines) ? input.quarantines : [])
    .map(parseQuarantine)
    .filter((entry): entry is { model: string } => entry !== undefined)

  const loadByIndex = new Map<number, number>()
  for (const claim of claims) {
    loadByIndex.set(claim.k, (loadByIndex.get(claim.k) ?? 0) + 1)
  }

  // A model may have several limit records; keep the one that stays cooling longest.
  const limitByModel = new Map<string, { until: number; reason?: string }>()
  for (const limit of limits) {
    if (limit.until <= now) continue
    const prev = limitByModel.get(limit.model)
    if (!prev || limit.until > prev.until) limitByModel.set(limit.model, { until: limit.until, reason: limit.reason })
  }

  const quarantinedModels = new Set(quarantines.map((entry) => entry.model))

  const outSlots: PoolSidebarSlot[] = slots.map((slot) => {
    const cooling = limitByModel.get(slot.model)
    return {
      index: slot.index,
      model: slot.model,
      weight: slot.weight,
      ceiling: slotCeiling(slot),
      load: loadByIndex.get(slot.index) ?? 0,
      ...(cooling ? { coolingUntil: cooling.until, ...(cooling.reason ? { coolingReason: cooling.reason } : {}) } : {}),
      ...(quarantinedModels.has(slot.model) ? { quarantined: true } : {}),
      ...(slot.standby ? { standby: true } : {}),
      ...(slot.lastResort ? { lastResort: true } : {}),
    }
  })

  return {
    slots: outSlots,
    rows: outSlots.map(formatRow),
    active: outSlots.filter((slot) => slot.load > 0).length,
  }
}

function readJsonFile(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as unknown
  } catch {
    return undefined
  }
}

function readClaimsDir(stateDir: string): unknown[] {
  let entries: string[]
  try {
    entries = readdirSync(stateDir)
  } catch {
    return []
  }
  const out: unknown[] = []
  for (const entry of entries) {
    if (!entry.startsWith("claims.") || !entry.endsWith(".json") || entry.endsWith(".tmp")) continue
    const parsed = readJsonFile(join(stateDir, entry))
    const rec = asRecord(parsed)
    if (!rec) continue
    for (const value of Object.values(rec)) out.push(value)
  }
  return out
}

function readNamedJsonFiles(stateDir: string, prefix: string): unknown[] {
  let entries: string[]
  try {
    entries = readdirSync(stateDir)
  } catch {
    return []
  }
  const out: unknown[] = []
  for (const entry of entries) {
    if (!entry.startsWith(prefix) || !entry.endsWith(".json") || entry.endsWith(".tmp")) continue
    const parsed = readJsonFile(join(stateDir, entry))
    if (parsed !== undefined) out.push(parsed)
  }
  return out
}

function resolveSlotsFromConfigDir(configDir: string): Slot[] {
  const txt = join(configDir, "pool.txt")
  const json = join(configDir, "pool.json")
  const path = existsSync(txt) ? txt : existsSync(json) ? json : undefined
  if (!path) return []
  try {
    const text = readFileSync(path, "utf8")
    const parsed = parseSlotText(text, path)
    return parsed.slots
  } catch {
    // readSlotFile() would fall back to built-in defaults; the sidebar wants
    // "no slots" when the configured source cannot be read.
    return []
  }
}

function resolveSlotsDefault(): Slot[] {
  const resolved = resolveModels()
  return resolved.slots
}

/**
 * Load pool slots and shared state from disk and build a sidebar snapshot.
 * Read-only and tolerant: missing/invalid files are ignored and this never throws.
 */
export function loadPoolSidebar(options?: {
  stateDir?: string
  configDir?: string
  now?: number
  env?: NodeJS.ProcessEnv
}): PoolSidebarSnapshot {
  try {
    const env = options?.env ?? process.env
    const stateDir = options?.stateDir ?? env.LACODE_POOL_DIR ?? join(homedir(), ".local", "share", "opencode", "agent-pool")
    const slots = options?.configDir ? resolveSlotsFromConfigDir(options.configDir) : resolveSlotsDefault()
    if (slots.length === 0) return { slots: [], rows: [], active: 0 }

    const claims = readClaimsDir(stateDir)
    const limits = readNamedJsonFiles(stateDir, "limit.")
    const quarantines = readNamedJsonFiles(stateDir, "quarantine.")

    return buildPoolSidebarSnapshot({
      slots,
      claims,
      limits,
      quarantines,
      now: options?.now,
    })
  } catch {
    return { slots: [], rows: [], active: 0 }
  }
}

// Re-exported for callers/tests that want the same default locations as pool.ts.
export const POOL_SIDEBAR_DEFAULT_STATE_DIR = join(homedir(), ".local", "share", "opencode", "agent-pool")
export const POOL_SIDEBAR_USER_MODELS_TXT = USER_MODELS_TXT
export const POOL_SIDEBAR_USER_MODELS_PATH = USER_MODELS_PATH
