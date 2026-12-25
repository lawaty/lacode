import { BASES } from "./pool.ts"

/**
 * Remove literal pool slot-variant names from text handed to a model.
 *
 * A prompt that names a variant teaches the model that name, and a model that
 * has seen it will type it. The variant name is an internal routing detail; the
 * model must only ever see the bare base. This scrubs the assembled system
 * prompt so a stale prompt file cannot keep leaking names.
 */
const SLOT = new RegExp(`\\b(${BASES.join("|")})(?:(?:-[1-9][0-9]*)+|-paid[0-9]*)\\b`, "g")

export function scrubSlotNames(text: string): string {
  return text.replace(SLOT, "$1")
}

/**
 * Scrub pool variant names from every string inside a JSON-like value in place.
 * Used on outgoing chat history and task results so the spawner never sees an
 * internal `explore-3` / `explore-paid` name, whichever field opencode stores it
 * in. Leaves non-plain objects (Date, Map, class instances) untouched.
 */
export function scrubSlotNamesDeep(value: unknown, seen: WeakSet<object> = new WeakSet()): unknown {
  if (typeof value === "string") return scrubSlotNames(value)
  if (!value || typeof value !== "object") return value
  if (seen.has(value)) return value
  seen.add(value)
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const next = scrubSlotNamesDeep(value[i], seen)
      if (next !== value[i]) value[i] = next
    }
    return value
  }
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) return value
  const record = value as Record<string, unknown>
  for (const key of Object.keys(record)) {
    const next = scrubSlotNamesDeep(record[key], seen)
    if (next !== record[key]) record[key] = next
  }
  return value
}
