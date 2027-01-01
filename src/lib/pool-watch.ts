import { loadPoolSidebar, type PoolSidebarSlot, type PoolSidebarSnapshot } from "./pool-sidebar.ts"

export type PoolCliAction =
  | { kind: "status"; json?: boolean }
  | { kind: "watch"; intervalMs: number }
  | { kind: "error"; message: string }

export function parsePoolCliArgs(argv: string[]): PoolCliAction {
  if (argv.length === 0 || argv[0] === "status") {
    if (argv.length <= 1) return { kind: "status" }
    const rest = argv.slice(1)
    if (rest.length === 1 && rest[0] === "--json") return { kind: "status", json: true }
    const token = rest[0] ?? ""
    return { kind: "error", message: `unknown flag ${JSON.stringify(token)}` }
  }
  if (argv[0] === "watch") {
    const watchArgs = argv.slice(1)
    let intervalMs = 1000
    for (let i = 0; i < watchArgs.length; i++) {
      const arg = watchArgs[i]
      let raw: string | undefined
      if (arg === "--interval") {
        raw = watchArgs[++i]
      } else if (arg.startsWith("--interval=")) {
        raw = arg.slice("--interval=".length)
      } else {
        return { kind: "error", message: `unknown flag ${JSON.stringify(arg)}` }
      }

      if (raw === undefined) {
        return { kind: "error", message: "--interval requires a value in milliseconds" }
      }
      const n = Number(raw)
      if (!Number.isInteger(n) || n <= 0) {
        return { kind: "error", message: `invalid --interval ${JSON.stringify(raw)} (expected positive integer ms)` }
      }
      intervalMs = n
    }
    return { kind: "watch", intervalMs }
  }
  return { kind: "error", message: `unknown subcommand ${JSON.stringify(argv[0])}` }
}

/** Routing/health status for a pool slot, derived from sidebar state. */
export type PoolSlotStatus =
  | "open"
  | "cooling"
  | "quarantined"
  | "full"
  | "standby"
  | "standby·armed"
  | "standby·in"
  | "last-resort"
  | "last-resort·in"

/** Layout options for rendering a pool view. Omitted/undefined fields keep legacy behavior. */
export type PoolViewLayout = { columns?: number; maxSlotRows?: number }

/**
 * Compute the display/routing status for a slot at time `now` (ms).
 * Precedence: quarantined > cooling > full > standby > last-resort > open.
 * Standby/last-resort slots carrying load render the "-in" variant; an idle
 * standby whose trigger is currently met renders "standby·armed".
 */
export function slotStatus(slot: PoolSidebarSlot, now: number): PoolSlotStatus {
  if (slot.quarantined === true) return "quarantined"
  if (typeof slot.coolingUntil === "number" && slot.coolingUntil > now) return "cooling"
  if (slot.load >= slot.ceiling) return "full"
  if (slot.standby === true) {
    if (slot.load > 0) return "standby·in"
    if (slot.standbyArmed === true) return "standby·armed"
    return "standby"
  }
  if (slot.lastResort === true) return slot.load > 0 ? "last-resort·in" : "last-resort"
  return "open"
}

/**
 * Format a millisecond duration as a compact human string.
 * Negative values are clamped to 0.
 */
export function formatRemaining(ms: number): string {
  const clamped = Math.max(0, ms)
  if (clamped < 60_000) {
    const s = Math.ceil(clamped / 1000)
    return `${s}s`
  }
  const totalSec = Math.ceil(clamped / 1000)
  if (clamped < 3_600_000) {
    const m = Math.floor(totalSec / 60)
    const ss = totalSec % 60
    return `${m}m${String(ss).padStart(2, "0")}s`
  }
  const totalMin = Math.floor(totalSec / 60)
  const h = Math.floor(totalMin / 60)
  const m = totalMin % 60
  return `${h}h${String(m).padStart(2, "0")}m`
}

function formatAgents(byBase: Record<string, number> | undefined): string {
  if (!byBase) return "-"
  const entries = Object.entries(byBase).filter(([, n]) => typeof n === "number" && Number.isFinite(n) && n > 0)
  if (entries.length === 0) return "-"
  entries.sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
  return entries.map(([base, n]) => `${base}x${n}`).join(" ")
}

function padRows(rows: string[][]): string[] {
  const widths: number[] = []
  for (const row of rows) {
    for (let i = 0; i < row.length; i++) {
      const len = row[i].length
      if (widths[i] === undefined || len > widths[i]) widths[i] = len
    }
  }
  return rows.map((row) => {
    const parts = row.map((cell, i) => {
      const w = widths[i] ?? 0
      return i === row.length - 1 ? cell : cell.padEnd(w, " ")
    })
    return parts.join("  ").trimEnd()
  })
}

function truncateCell(value: string, width: number): string {
  if (value.length <= width) return value
  if (width <= 0) return ""
  if (width === 1) return "…"
  return value.slice(0, width - 1) + "…"
}

function lineWidth(cells: string[], widths: number[]): number {
  let total = 0
  for (let i = 0; i < cells.length; i++) {
    total += Math.max(cells[i].length, widths[i] ?? 0)
    if (i < cells.length - 1) total += 2
  }
  return total
}

function renderTable(cellsRows: string[][], widths: number[]): string[] {
  return cellsRows.map((row) => {
    const parts = row.map((cell, i) => {
      const w = widths[i] ?? 0
      return i === row.length - 1 ? cell : cell.padEnd(w, " ")
    })
    return parts.join("  ").trimEnd()
  })
}

/**
 * Build plain-text lines for a pool status view. Pure and deterministic given `now`.
 * Reads no files and emits no ANSI codes.
 */
function fitLine(line: string, columns?: number): string {
  if (typeof columns !== "number" || columns <= 0) return line.trimEnd()
  const trimmed = line.trimEnd()
  return (trimmed.length > columns ? trimmed.slice(0, columns) : trimmed).trimEnd()
}

export function buildPoolViewLines(
  snapshot: PoolSidebarSnapshot,
  now?: number,
  layout?: PoolViewLayout,
): string[] {
  const t = now ?? Date.now()
  const slots = [...snapshot.slots].sort((a, b) => a.index - b.index)
  const warning = typeof snapshot.readError === "string" && snapshot.readError.trim() !== "" ? `warning: ${snapshot.readError.trim()}` : undefined

  if (slots.length === 0) {
    const lines = ["agent-pool: no slots configured"]
    if (warning) lines.push(warning)
    return lines.map((line) => fitLine(line, layout?.columns))
  }

  const nCooling = slots.filter((s) => typeof s.coolingUntil === "number" && s.coolingUntil > t).length
  const nQuarantined = slots.filter((s) => s.quarantined === true).length
  const header = `pool state @ ${new Date(t).toISOString().slice(11, 19)}Z  slots=${slots.length} active=${snapshot.active} cooling=${nCooling} quarantined=${nQuarantined}`

  const showBucket = slots.some((s) => typeof s.bucket === "string" && s.bucket.trim() !== "")
  const showReason = slots.some(
    (s) =>
      (typeof s.coolingUntil === "number" && s.coolingUntil > t && typeof s.coolingReason === "string" && s.coolingReason.trim() !== "") ||
      (s.quarantined === true && typeof s.quarantineReason === "string" && s.quarantineReason.trim() !== ""),
  )

  const columns = ["#", "MODEL", "STATUS", "LOAD", "BACK", "AGENTS"]
  if (showBucket) columns.push("BUCKET")
  if (showReason) columns.push("REASON")

  const slotRows: string[][] = []
  for (const slot of slots) {
    const status = slotStatus(slot, t)
    const cooling = typeof slot.coolingUntil === "number" && slot.coolingUntil > t
    const quarantined = slot.quarantined === true
    const row: string[] = [
      String(slot.index),
      slot.model,
      status,
      `${slot.load}/${slot.ceiling}`,
      cooling ? formatRemaining((slot.coolingUntil as number) - t) : "-",
      formatAgents(slot.byBase),
    ]
    if (showBucket) row.push(typeof slot.bucket === "string" && slot.bucket.trim() !== "" ? slot.bucket : "-")
    if (showReason) {
      let reason = "-"
      if (cooling && typeof slot.coolingReason === "string" && slot.coolingReason.trim() !== "") {
        reason = slot.coolingReason
      } else if (quarantined && typeof slot.quarantineReason === "string" && slot.quarantineReason.trim() !== "") {
        reason = slot.quarantineReason
      }
      row.push(reason)
    }
    slotRows.push(row)
  }

  let truncationLine: string | undefined
  let visibleSlotRows = slotRows
  const maxSlotRows = layout?.maxSlotRows
  if (typeof maxSlotRows === "number" && maxSlotRows > 0 && slotRows.length > maxSlotRows) {
    const keep = Math.max(0, maxSlotRows - 1)
    visibleSlotRows = slotRows.slice(0, keep)
    truncationLine = `+${slotRows.length - visibleSlotRows.length} more slots`
  }

  let table: string[][] = [columns, ...visibleSlotRows]
  let widths: number[] = []
  const computeWidths = () => {
    widths = []
    for (const row of table) {
      for (let i = 0; i < row.length; i++) {
        const len = row[i].length
        if (widths[i] === undefined || len > widths[i]) widths[i] = len
      }
    }
  }
  computeWidths()

  const footer = "live from shared state dir · provider credentials/catalog not checked · standby/last-resort admit only under trigger/fallback conditions"

  const targetCols = layout?.columns
  const hasColumnLimit = typeof targetCols === "number" && targetCols > 0
  if (hasColumnLimit) {
    const colLimit = targetCols as number
    const minWidthFor = (name: string): number => {
      if (name === "MODEL") return 8
      if (name === "AGENTS") return 6
      if (name === "BUCKET") return 6
      if (name === "REASON") return 6
      return 1
    }
    const isFlexible = (name: string) => name === "MODEL" || name === "AGENTS" || name === "BUCKET" || name === "REASON"

    const currentWidth = () => Math.max(lineWidth(table[0], widths), ...table.slice(1).map((r) => lineWidth(r, widths)))

    // Reduce widest flexible column until fits or mins reached.
    let guard = 10000
    while (currentWidth() > colLimit && guard-- > 0) {
      let bestIdx = -1
      let bestWidth = -1
      for (let i = 0; i < table[0].length; i++) {
        const name = table[0][i]
        if (!isFlexible(name)) continue
        const w = widths[i] ?? 0
        if (w > minWidthFor(name) && w > bestWidth) {
          bestWidth = w
          bestIdx = i
        }
      }
      if (bestIdx === -1) break
      const newW = (widths[bestIdx] ?? 1) - 1
      widths[bestIdx] = newW
      for (const row of table) {
        row[bestIdx] = truncateCell(row[bestIdx], newW)
      }
      // recompute widths to be exact after truncation (may shrink)
      computeWidths()
    }

    // Drop optional columns in order if still too wide.
    const dropOrder = ["REASON", "BUCKET", "AGENTS"]
    for (const dropName of dropOrder) {
      if (currentWidth() <= colLimit) break
      const idx = table[0].indexOf(dropName)
      if (idx === -1) continue
      for (const row of table) {
        row.splice(idx, 1)
      }
      computeWidths()
    }

    const lines = [header]
    if (warning) lines.push(fitLine(warning, colLimit))
    lines.push(...renderTable(table, widths))
    if (truncationLine) lines.push(fitLine(truncationLine, colLimit))
    lines.push(footer)
    return lines.map((line) => fitLine(line, colLimit))
  }

  const lines = [header]
  if (warning) lines.push(warning)
  lines.push(...renderTable(table, widths))
  if (truncationLine) lines.push(truncationLine)
  lines.push(footer)
  return lines
}

export type PoolStatusSlotData = {
  index: number
  model: string
  weight: number
  ceiling: number
  load: number
  status: PoolSlotStatus
  coolingRemainingMs?: number
  coolingUntil?: number
  coolingReason?: string
  quarantineReason?: string
  bucket?: string
  byBase?: Record<string, number>
  standby?: boolean
  standbyArmed?: boolean
  lastResort?: boolean
}

export type PoolStatusData = {
  generatedAt: number
  active: number
  cooling: number
  quarantined: number
  readError?: string
  slots: PoolStatusSlotData[]
}

/**
 * Build a JSON-serializable pool status object. Pure and deterministic given `now`.
 */
export function buildPoolViewData(snapshot: PoolSidebarSnapshot, now?: number): PoolStatusData {
  const t = now ?? Date.now()
  const slots = [...snapshot.slots].sort((a, b) => a.index - b.index)
  const outSlots: PoolStatusSlotData[] = slots.map((slot) => {
    const status = slotStatus(slot, t)
    const out: PoolStatusSlotData = {
      index: slot.index,
      model: slot.model,
      weight: slot.weight,
      ceiling: slot.ceiling,
      load: slot.load,
      status,
    }
    if (status === "cooling" && typeof slot.coolingUntil === "number") {
      out.coolingRemainingMs = Math.max(0, slot.coolingUntil - t)
    }
    if (typeof slot.coolingUntil === "number") out.coolingUntil = slot.coolingUntil
    if (typeof slot.coolingReason === "string" && slot.coolingReason.trim() !== "") out.coolingReason = slot.coolingReason
    if (slot.quarantined === true && typeof slot.quarantineReason === "string" && slot.quarantineReason.trim() !== "") {
      out.quarantineReason = slot.quarantineReason
    }
    if (typeof slot.bucket === "string" && slot.bucket.trim() !== "") out.bucket = slot.bucket
    if (slot.byBase && Object.keys(slot.byBase).length > 0) out.byBase = slot.byBase
    if (slot.standby === true) out.standby = true
    if (slot.standbyArmed === true) out.standbyArmed = true
    if (slot.lastResort === true) out.lastResort = true
    return out
  })

  const nCooling = slots.filter((s) => typeof s.coolingUntil === "number" && s.coolingUntil > t).length
  const nQuarantined = slots.filter((s) => s.quarantined === true).length
  const data: PoolStatusData = {
    generatedAt: t,
    active: snapshot.active,
    cooling: nCooling,
    quarantined: nQuarantined,
    slots: outSlots,
  }
  if (typeof snapshot.readError === "string" && snapshot.readError.trim() !== "") data.readError = snapshot.readError
  return data
}

/**
 * Render a one-shot pool status string from shared pool state on disk.
 */
export function renderPoolStatus(options?: { stateDir?: string; configDir?: string; now?: number }): string {
  const t = options?.now ?? Date.now()
  const snap = loadPoolSidebar({ stateDir: options?.stateDir, configDir: options?.configDir, now: t })
  return buildPoolViewLines(snap, t).join("\n")
}

/**
 * Render a one-shot pool status as JSON from shared pool state on disk.
 */
export function renderPoolStatusJson(options?: { stateDir?: string; configDir?: string; now?: number }): string {
  const t = options?.now ?? Date.now()
  const snap = loadPoolSidebar({ stateDir: options?.stateDir, configDir: options?.configDir, now: t })
  return JSON.stringify(buildPoolViewData(snap, t), null, 2)
}

/** Minimal stdin surface used by startPoolWatch for quit handling/tests. */
export type PoolWatchStdin = {
  isTTY?: boolean
  setRawMode?: (mode: boolean) => void
  resume?: () => void
  pause?: () => void
  on?: (event: "data", listener: (chunk: unknown) => void) => void
  removeListener?: (event: "data", listener: (chunk: unknown) => void) => void
}

/** Options for the live terminal pool watcher. */
export type PoolWatchOptions = {
  stateDir?: string
  configDir?: string
  intervalMs?: number
  useAltScreen?: boolean
  isTTY?: boolean
  write?: (text: string) => void
  now?: () => number
  onQuit?: () => void
  /** Injectable stdin for tests; defaults to process.stdin. */
  stdin?: PoolWatchStdin
}

/** Returns true when a raw stdin chunk should quit the live watcher. */
export function isQuitKey(chunk: unknown): boolean {
  const s = typeof chunk === "string" ? chunk : Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk)
  return s.includes("q") || s.includes("\u001b") || s.includes("\u0003")
}

/**
 * Start a continuously refreshed terminal view of the agent pool.
 * Returns an idempotent stop() function that clears the timer and restores the terminal.
 */
export function startPoolWatch(options?: PoolWatchOptions): () => void {
  const intervalMs = Math.max(100, options?.intervalMs ?? 1000)
  const tty = options?.isTTY ?? Boolean(process.stdout.isTTY)
  const write = options?.write ?? ((s: string) => process.stdout.write(s))
  const useAlt = (options?.useAltScreen ?? true) && tty
  const useDefaultWriter = options?.write == null
  const stdin = (options?.stdin ?? (process.stdin as unknown as PoolWatchStdin)) as PoolWatchStdin

  let stopped = false
  let quitHandled = false
  let timer: ReturnType<typeof setInterval> | undefined

  const canUseStdin =
    tty &&
    Boolean(stdin?.isTTY) &&
    typeof stdin?.setRawMode === "function"

  const stop = () => {
    if (stopped) return
    stopped = true
    if (timer !== undefined) clearInterval(timer)
    if (canUseStdin) {
      try {
        stdin.removeListener?.("data", onStdinData)
      } catch {
        // ignore
      }
      try {
        stdin.setRawMode?.(false)
      } catch {
        // ignore
      }
      try {
        stdin.pause?.()
      } catch {
        // ignore
      }
    }
    if (useDefaultWriter) {
      try {
        process.stdout.removeListener("error", onStdoutError)
      } catch {
        // ignore
      }
    }
    if (useAlt) {
      try {
        write("\x1b[?25h\x1b[?1049l")
      } catch {
        // ignore write errors
      }
    }
  }

  const onStdoutError = (err: unknown) => {
    const code = (err as { code?: string } | null | undefined)?.code
    if (code === "EPIPE") stop()
    // ignore non-EPIPE (simplest; avoids throwing on broken pipe)
  }

  const onStdinData = (chunk: unknown) => {
    if (stopped || quitHandled) return
    if (isQuitKey(chunk)) {
      quitHandled = true
      stop()
      try {
        options?.onQuit?.()
      } catch {
        // ignore onQuit errors
      }
    }
  }

  const paint = () => {
    try {
      const t = options?.now?.() ?? Date.now()
      const snap = loadPoolSidebar({ stateDir: options?.stateDir, configDir: options?.configDir, now: t })
      const cols = (process.stdout as { columns?: number } | undefined)?.columns
      const rows = (process.stdout as { rows?: number } | undefined)?.rows
      const layout = tty
        ? {
            columns: typeof cols === "number" && cols > 0 ? cols : undefined,
            maxSlotRows: typeof rows === "number" && rows > 0 ? Math.max(1, rows - 4) : undefined,
          }
        : undefined
      const lines = buildPoolViewLines(snap, t, layout)
      if (tty) lines.push("q or Ctrl-C to quit")
      const body = lines.join("\n") + "\n"
      if (useAlt) write("\x1b[H\x1b[2J" + body)
      else write(body)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      try {
        write(`pool-watch error: ${msg}\n`)
      } catch {
        // ignore write errors
      }
    }
  }

  if (useDefaultWriter) {
    try {
      process.stdout.on("error", onStdoutError)
    } catch {
      // ignore
    }
  }

  if (canUseStdin) {
    try {
      stdin.setRawMode?.(true)
      stdin.resume?.()
      stdin.on?.("data", onStdinData)
    } catch {
      // never throw on stdin setup issues
    }
  }

  if (useAlt) write("\x1b[?1049h\x1b[?25l")
  paint()
  timer = setInterval(paint, intervalMs)

  return stop
}
