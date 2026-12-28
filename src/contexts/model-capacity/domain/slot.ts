export type ModelSlot = {
  index: number
  model: string
  weight: number
  ceiling?: number
  bucket?: string
  context?: number
  tpm?: number
  standby?: boolean
  lastResort?: boolean
  paidInput?: number
  paidOutput?: number
  notify?: boolean
}
export type SlotFile = { slots: ModelSlot[]; problems: string[] }
export const MAX_WEIGHT = 100
export const MIN_SLOT_CONTEXT = 100_000
export const MIN_SLOT_TPM = 20_000

function parseEntry(raw: unknown, label: string, problems: string[]): Omit<ModelSlot, "index"> | undefined {
  if (!raw || typeof raw !== "object") {
    problems.push(\`\${label}: slot must be an object\`)
    return
  }
  const value = raw as Record<string, unknown>
  const model = typeof value.model === "string" ? value.model.trim() : ""
  if (!/^[^/\s]+\/.+$/.test(model)) {
    problems.push(\`\${label}: model must be provider/model-id; slot dropped\`)
    return
  }
  const rawWeight = value.weight ?? (value.tier === "primary" ? 2 : value.tier === "overflow" ? 1 : 1)
  const parsedWeight = Number(rawWeight)
  const weight = Number.isFinite(parsedWeight) && parsedWeight > 0 && parsedWeight <= MAX_WEIGHT ? parsedWeight : 1
  if (weight !== parsedWeight) problems.push(\`\${label} (\${model}): invalid weight; using 1\`)
  const parsedCeiling = value.ceiling === undefined ? undefined : Number(value.ceiling)
  const ceiling = parsedCeiling !== undefined && Number.isFinite(parsedCeiling) && parsedCeiling >= weight && parsedCeiling <= MAX_WEIGHT
    ? Math.floor(parsedCeiling) : undefined
  if (value.ceiling !== undefined && ceiling === undefined) problems.push(\`\${label} (\${model}): invalid ceiling; using weight as the cap\`)
  const parsedContext = value.context === undefined ? undefined : Number(value.context)
  if (parsedContext !== undefined && (!Number.isFinite(parsedContext) || parsedContext <= 0)) problems.push(\`\${label} (\${model}): invalid context limit; ignoring it\`)
  if (parsedContext !== undefined && Number.isFinite(parsedContext) && parsedContext > 0 && parsedContext < MIN_SLOT_CONTEXT) {
    problems.push(\`\${label} (\${model}): context below minimum; slot dropped\`)
    return
  }
  const parsedTpm = value.tpm === undefined ? undefined : Number(value.tpm)
  if (parsedTpm !== undefined && (!Number.isFinite(parsedTpm) || parsedTpm <= 0)) problems.push(\`\${label} (\${model}): invalid TPM; ignoring it\`)
  if (parsedTpm !== undefined && Number.isFinite(parsedTpm) && parsedTpm > 0 && parsedTpm < MIN_SLOT_TPM) {
    problems.push(\`\${label} (\${model}): TPM below minimum; slot dropped\`)
    return
  }
  const bucket = typeof value.bucket === "string" && value.bucket.trim() ? value.bucket.trim() : undefined
  if (value.bucket !== undefined && !bucket) problems.push(\`\${label} (\${model}): empty quota bucket; defaulting to model identity\`)
  const price = (input: unknown) => input === undefined ? undefined : Number.isFinite(Number(input)) && Number(input) >= 0 ? Number(input) : undefined
  return {
    model, weight,
    ...(ceiling === undefined ? {} : { ceiling }),
    ...(bucket ? { bucket } : {}),
    ...(parsedContext && Number.isFinite(parsedContext) ? { context: parsedContext } : {}),
    ...(parsedTpm && Number.isFinite(parsedTpm) ? { tpm: parsedTpm } : {}),
    ...(value.standby === true || value.tier === "standby" ? { standby: true } : {}),
    ...(value.lastResort === true || value.tier === "lastResort" || value.tier === "paid" ? { lastResort: true } : {}),
    ...(typeof value.notify === "boolean" ? { notify: value.notify } : {}),
    ...(price(value.paidInput) === undefined ? {} : { paidInput: price(value.paidInput) }),
    ...(price(value.paidOutput) === undefined ? {} : { paidOutput: price(value.paidOutput) }),
  }
}

export function parseSlots(raw: unknown, origin = "model slots"): SlotFile {
  const problems: string[] = []
  const value = raw && typeof raw === "object" ? raw as Record<string, unknown> : {}
  const primary = Array.isArray(value.slots) ? value.slots : []
  const fallback = Array.isArray(value.fallbackSlots) ? value.fallbackSlots : []
  const standby = Array.isArray(value.standbySlots) ? value.standbySlots : []
  if (fallback.length) problems.push(\`\${origin}: fallbackSlots is deprecated; appended to the ordered slot list\`)
  const entries = [
    ...primary.map((entry, index) => ({ entry, label: \`slot \${index + 1}\`, standby: false })),
    ...fallback.map((entry, index) => ({ entry, label: \`fallback slot \${index + 1}\`, standby: false })),
    ...standby.map((entry, index) => ({ entry, label: \`standby slot \${index + 1}\`, standby: true })),
  ]
  const slots: ModelSlot[] = []
  for (const item of entries) {
    const parsed = parseEntry(item.entry, item.label, problems)
    if (parsed) slots.push({ ...parsed, ...(item.standby ? { standby: true } : {}), index: slots.length + 1 })
  }
  if (!slots.length) problems.push(\`\${origin}: no usable slots configured\`)
  return { slots, problems }
}

export function parseTextSlots(text: string, origin = "pool.txt"): SlotFile {
  const primary: Record<string, unknown>[] = []
  const standby: Record<string, unknown>[] = []
  let inStandby = false
  for (const raw of text.split(/\r?\n/)) {
    const trimmed = raw.trim()
    if (/^(?:#\s*-*\s*standby(?:\s+slots)?\s*-*|\[standby\])$/i.test(trimmed)) { inStandby = true; continue }
    if (/^(?:#\s*-*\s*fallback(?:\s+slots)?\s*-*|\[fallback\])$/i.test(trimmed)) continue
    const line = raw.split("#", 1)[0].trim()
    if (!line) continue
    const [model, ...tokens] = line.split(/\s+/)
    const entry: Record<string, unknown> = { model }
    for (const token of tokens) {
      if (/^lastresort$/i.test(token)) entry.lastResort = true
      else if (/^ceil:/i.test(token)) entry.ceiling = token.slice(5)
      else if (/^b:/i.test(token)) entry.bucket = token.slice(2)
      else if (/^c:/i.test(token)) entry.context = token.slice(2)
      else if (/^tpm:/i.test(token)) entry.tpm = token.slice(4)
      else if (/^in:/i.test(token)) entry.paidInput = token.slice(3)
      else if (/^out:/i.test(token)) entry.paidOutput = token.slice(4)
      else if (/^notify:/i.test(token)) entry.notify = /^(?:on|true|1|yes)$/i.test(token.slice(7))
      else if (entry.weight === undefined && /^\d+(?:\.\d+)?$/.test(token)) entry.weight = token
    }
    ;(inStandby ? standby : primary).push(entry)
  }
  return parseSlots({ slots: primary, standbySlots: standby }, origin)
}
