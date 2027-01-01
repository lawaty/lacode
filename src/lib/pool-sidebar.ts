import { existsSync, readdirSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import {
  admittedStandbySlots,
  claimExpired,
  parseSlotText,
  quarantineActive,
  resolveModels,
  slotCeiling,
  USER_MODELS_PATH,
  USER_MODELS_TXT,
  type Claim,
  type Slot,
} from "./pool.ts"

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
  quarantineReason?: string
  standby?: boolean
  standbyArmed?: boolean
  lastResort?: boolean
  bucket?: string
  byBase?: Record<string, number>
}

export type PoolSidebarSnapshot = {
  slots: PoolSidebarSlot[]
  rows: string[]
  /** Number of slots currently carrying load. */
  active: number
  /** Non-ENOENT read errors encountered while loading state/config. Missing files/dirs are normal. */
  readError?: string
}

type ClaimLike = { k?: unknown; m?: unknown }
type LimitLike = { model?: unknown; until?: unknown; reason?: unknown }
type QuarantineLike = { model?: unknown }

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined

const asString = (value: unknown): string | undefined => (typeof value === "string" && value.trim() !== "" ? value : undefined)

const asFiniteNumber = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined

type ReadError = { message: string }

function errorCode(err: unknown): string | undefined {
  const code = (err as { code?: unknown } | null | undefined)?.code
  return typeof code === "string" && code !== "" ? code : undefined
}

function isEnoent(err: unknown): boolean {
  return errorCode(err) === "ENOENT"
}

function formatReadError(path: string, err: unknown): string {
  const code = errorCode(err)
  const msg = err instanceof Error ? err.message : String(err)
  return code ? `${path}: ${code}` : `${path}: ${msg}`
}

function pushReadError(errors: ReadError[] | undefined, path: string, err: unknown) {
  if (!errors || isEnoent(err)) return
  errors.push({ message: formatReadError(path, err) })
}

const asSlotIndex = (value: unknown): number | undefined => {
  const n = asFiniteNumber(value)
  if (n === undefined || !Number.isInteger(n) || n <= 0) return undefined
  return n
}

function parseSlot(value: unknown): (Slot & { bucket?: string }) | undefined {
  const rec = asRecord(value)
  if (!rec) return undefined
  const index = asSlotIndex(rec.index)
  const model = asString(rec.model)
  const weight = asFiniteNumber(rec.weight)
  if (index === undefined || !model || model.indexOf("/") < 0 || weight === undefined || weight <= 0) return undefined
  const ceilingRaw = asFiniteNumber(rec.ceiling)
  const ceiling = ceilingRaw !== undefined && ceilingRaw > 0 ? Math.floor(ceilingRaw) : undefined
  const bucket = asString(rec.bucket)
  const slot: Slot & { bucket?: string } = {
    index,
    model,
    weight,
    ...(ceiling !== undefined ? { ceiling } : {}),
    ...(rec.lastResort === true ? { lastResort: true } : {}),
    ...(rec.standby === true ? { standby: true } : {}),
    ...(bucket ? { bucket } : {}),
  }
  return slot
}

type ClaimRecord = { k: number; m?: string; v?: string; t?: number; hb?: number; g?: string; tr?: number }

function parseClaim(value: unknown): ClaimRecord | undefined {
  const rec = asRecord(value)
  if (!rec) return undefined
  const k = asSlotIndex(rec.k)
  if (k === undefined) return undefined
  const m = asString(rec.m)
  const v = asString(rec.v)
  const t = asFiniteNumber(rec.t)
  const hb = asFiniteNumber(rec.hb)
  const g = asString(rec.g)
  const tr = asFiniteNumber(rec.tr)
  return {
    k,
    ...(m ? { m } : {}),
    ...(v ? { v } : {}),
    ...(t !== undefined ? { t } : {}),
    ...(hb !== undefined ? { hb } : {}),
    ...(g ? { g } : {}),
    ...(tr !== undefined ? { tr } : {}),
  }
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

function parseQuarantine(value: unknown): { model: string; at?: number; reason?: string } | undefined {
  const rec = asRecord(value)
  if (!rec) return undefined
  const model = asString(rec.model)
  if (!model) return undefined
  const at = asFiniteNumber(rec.at)
  const reason = asString(rec.reason)
  return { model, ...(at !== undefined ? { at } : {}), ...(reason ? { reason } : {}) }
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
  readError?: string
}): PoolSidebarSnapshot {
  const now = input.now ?? Date.now()
  const readError = asString(input.readError)
  const slots = (Array.isArray(input.slots) ? input.slots : [])
    .map(parseSlot)
    .filter((slot): slot is (Slot & { bucket?: string }) => slot !== undefined)
    .sort((a, b) => a.index - b.index)

  const claims = (Array.isArray(input.claims) ? input.claims : [])
    .map(parseClaim)
    .filter((claim): claim is ClaimRecord => claim !== undefined)
    .filter((claim) => !claimExpired(claim as Claim, now))

  const limits = (Array.isArray(input.limits) ? input.limits : [])
    .map(parseLimit)
    .filter((limit): limit is { model: string; until: number; reason?: string } => limit !== undefined)

  const quarantines = (Array.isArray(input.quarantines) ? input.quarantines : [])
    .map(parseQuarantine)
    .filter((entry): entry is { model: string; at?: number; reason?: string } => entry !== undefined)

  const loadByIndex = new Map<number, number>()
  const baseByIndex = new Map<number, Record<string, number>>()
  for (const claim of claims) {
    loadByIndex.set(claim.k, (loadByIndex.get(claim.k) ?? 0) + 1)
    if (claim.v) {
      const counts = baseByIndex.get(claim.k) ?? {}
      counts[claim.v] = (counts[claim.v] ?? 0) + 1
      baseByIndex.set(claim.k, counts)
    }
  }

  // A model may have several limit records; keep the one that stays cooling longest.
  const limitByModel = new Map<string, { until: number; reason?: string }>()
  for (const limit of limits) {
    if (limit.until <= now) continue
    const prev = limitByModel.get(limit.model)
    if (!prev || limit.until > prev.until) limitByModel.set(limit.model, { until: limit.until, reason: limit.reason })
  }

  // Survival mode is in-process state not visible to this read-only view.
  // Use the conservative non-survival TTL so a quarantine never disappears
  // early from the sidebar; worst case it lingers a bit longer.
  const quarantineByModel = new Map<string, { reason?: string }>()
  for (const entry of quarantines) {
    if (!quarantineActive({ at: entry.at }, now, false)) continue
    const prev = quarantineByModel.get(entry.model)
    if (!prev || (!prev.reason && entry.reason)) quarantineByModel.set(entry.model, { reason: entry.reason })
  }

  const outSlots: PoolSidebarSlot[] = slots.map((slot) => {
    const cooling = limitByModel.get(slot.model)
    const byBase = baseByIndex.get(slot.index)
    const quarantine = quarantineByModel.get(slot.model)
    return {
      index: slot.index,
      model: slot.model,
      weight: slot.weight,
      ceiling: slotCeiling(slot),
      load: loadByIndex.get(slot.index) ?? 0,
      ...(cooling ? { coolingUntil: cooling.until, ...(cooling.reason ? { coolingReason: cooling.reason } : {}) } : {}),
      ...(quarantine ? { quarantined: true, ...(quarantine.reason ? { quarantineReason: quarantine.reason } : {}) } : {}),
      ...(slot.standby ? { standby: true } : {}),
      ...(slot.lastResort ? { lastResort: true } : {}),
      ...(slot.bucket ? { bucket: slot.bucket } : {}),
      ...(byBase && Object.keys(byBase).length > 0 ? { byBase } : {}),
    }
  })

  // Standby arming is computed with the same pure trigger predicate as routing.
  // This view only sees disk state, so "usable" here means not cooling and not
  // quarantined (provider readiness/catalog are not represented).
  const normalSlots = slots.filter((slot) => !slot.lastResort)
  const coolingMap = new Map<string, { until: number }>()
  for (const [model, limit] of limitByModel) coolingMap.set(model, { until: limit.until })
  const quarantined = new Set(quarantineByModel.keys())
  const isUsable = (slot: Slot & { bucket?: string }) => !coolingMap.has(slot.model) && !quarantined.has(slot.model)
  const usablePrimaryCount = normalSlots.filter((slot) => !slot.standby && isUsable(slot)).length
  const standbyUsable = normalSlots.filter((slot) => slot.standby && isUsable(slot))
  const armed = new Set(
    admittedStandbySlots({
      normalSlots,
      usablePrimaryCount,
      standbyUsable,
      counts: loadByIndex,
      cooling: coolingMap,
      quarantined,
      now,
    }).map((slot) => slot.index),
  )
  for (const slot of outSlots) {
    if (armed.has(slot.index)) slot.standbyArmed = true
  }

  return {
    slots: outSlots,
    rows: outSlots.map(formatRow),
    active: outSlots.filter((slot) => slot.load > 0).length,
    ...(readError ? { readError } : {}),
  }
}

function readJsonFile(path: string, errors?: ReadError[]): unknown {
  let text: string
  try {
    text = readFileSync(path, "utf8")
  } catch (err) {
    pushReadError(errors, path, err)
    return undefined
  }
  try {
    return JSON.parse(text) as unknown
  } catch (err) {
    // Malformed JSON is a non-ENOENT read/parse problem; note it but keep tolerant behavior.
    pushReadError(errors, path, err)
    return undefined
  }
}

function readClaimsDir(stateDir: string, errors?: ReadError[]): unknown[] {
  let entries: string[]
  try {
    entries = readdirSync(stateDir)
  } catch (err) {
    pushReadError(errors, stateDir, err)
    return []
  }
  const out: unknown[] = []
  for (const entry of entries) {
    if (!entry.startsWith("claims.") || !entry.endsWith(".json") || entry.endsWith(".tmp")) continue
    const parsed = readJsonFile(join(stateDir, entry), errors)
    const rec = asRecord(parsed)
    if (!rec) continue
    for (const value of Object.values(rec)) out.push(value)
  }
  return out
}

function readNamedJsonFiles(stateDir: string, prefix: string, errors?: ReadError[]): unknown[] {
  let entries: string[]
  try {
    entries = readdirSync(stateDir)
  } catch (err) {
    pushReadError(errors, stateDir, err)
    return []
  }
  const out: unknown[] = []
  for (const entry of entries) {
    if (!entry.startsWith(prefix) || !entry.endsWith(".json") || entry.endsWith(".tmp")) continue
    const parsed = readJsonFile(join(stateDir, entry), errors)
    if (parsed !== undefined) out.push(parsed)
  }
  return out
}

function resolveSlotsFromConfigDir(configDir: string, errors?: ReadError[]): Slot[] {
  const txt = join(configDir, "pool.txt")
  const json = join(configDir, "pool.json")
  const path = existsSync(txt) ? txt : existsSync(json) ? json : undefined
  if (!path) return []
  try {
    const text = readFileSync(path, "utf8")
    const parsed = parseSlotText(text, path)
    return parsed.slots
  } catch (err) {
    // readSlotFile() would fall back to built-in defaults; the sidebar wants
    // "no slots" when the configured source cannot be read.
    pushReadError(errors, path, err)
    return []
  }
}

function resolveSlotsDefault(): Slot[] {
  const resolved = resolveModels()
  return resolved.slots
}

function joinReadErrors(errors: ReadError[]): string | undefined {
  if (errors.length === 0) return undefined
  // Keep it short and human-readable; dedupe identical messages.
  const uniq: string[] = []
  for (const e of errors) {
    if (!uniq.includes(e.message)) uniq.push(e.message)
  }
  return uniq.join("; ")
}

/**
 * Load pool slots and shared state from disk and build a sidebar snapshot.
 * Read-only and tolerant: missing/invalid files are skipped, but non-ENOENT
 * read/parse failures are surfaced as `readError` (without throwing).
 */
export function loadPoolSidebar(options?: {
  stateDir?: string
  configDir?: string
  now?: number
  env?: NodeJS.ProcessEnv
}): PoolSidebarSnapshot {
  const errors: ReadError[] = []
  try {
    const env = options?.env ?? process.env
    const stateDir = options?.stateDir ?? env.LACODE_POOL_DIR ?? join(homedir(), ".local", "share", "opencode", "agent-pool")

    let slots: Slot[] = []
    if (options?.configDir) {
      slots = resolveSlotsFromConfigDir(options.configDir, errors)
    } else {
      try {
        slots = resolveSlotsDefault()
      } catch (err) {
        pushReadError(errors, USER_MODELS_TXT, err)
        slots = []
      }
    }

    const readErrorFromConfig = joinReadErrors(errors)
    if (slots.length === 0) return { slots: [], rows: [], active: 0, ...(readErrorFromConfig ? { readError: readErrorFromConfig } : {}) }

    const claims = readClaimsDir(stateDir, errors)
    const limits = readNamedJsonFiles(stateDir, "limit.", errors)
    const quarantines = readNamedJsonFiles(stateDir, "quarantine.", errors)

    return buildPoolSidebarSnapshot({
      slots,
      claims,
      limits,
      quarantines,
      now: options?.now,
      readError: joinReadErrors(errors),
    })
  } catch (err) {
    pushReadError(errors, options?.stateDir ?? "pool state", err)
    const readError = joinReadErrors(errors) ?? formatReadError(options?.stateDir ?? "pool state", err)
    return { slots: [], rows: [], active: 0, readError }
  }
}

// Re-exported for callers/tests that want the same default locations as pool.ts.
export const POOL_SIDEBAR_DEFAULT_STATE_DIR = join(homedir(), ".local", "share", "opencode", "agent-pool")
export const POOL_SIDEBAR_USER_MODELS_TXT = USER_MODELS_TXT
export const POOL_SIDEBAR_USER_MODELS_PATH = USER_MODELS_PATH
