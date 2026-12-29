export interface ContextUsage {
  tokens: number
  percent: number | null
  cost: number
}

type Obj = Record<string, unknown>

function isObj(value: unknown): value is Obj {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0
}

function str(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined
}

function nonEmptyStr(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function messageObj(value: unknown): Obj | undefined {
  return isObj(value) ? value : undefined
}

function tokenTotal(tokens: unknown): number {
  if (!isObj(tokens)) return 0
  const cache = isObj(tokens.cache) ? tokens.cache : undefined
  return (
    num(tokens.input) +
    num(tokens.output) +
    num(tokens.reasoning) +
    num(cache?.read) +
    num(cache?.write)
  )
}

function findLastAssistantMessage(messages: unknown): Obj | undefined {
  const list = asArray(messages)
  for (let i = list.length - 1; i >= 0; i--) {
    const msg = messageObj(list[i])
    if (!msg) continue
    if (msg.role !== "assistant") continue
    const tokens = isObj(msg.tokens) ? msg.tokens : undefined
    if (num(tokens?.output) > 0) return msg
  }
  return undefined
}

function modelContextLimit(providers: unknown, providerID: unknown, modelID: unknown): number | undefined {
  if (typeof providerID !== "string" || typeof modelID !== "string") return undefined
  for (const entry of asArray(providers)) {
    const provider = isObj(entry) ? entry : undefined
    if (!provider || provider.id !== providerID) continue
    const models = isObj(provider.models) ? provider.models : undefined
    const model = models && isObj(models[modelID]) ? (models[modelID] as Obj) : undefined
    const limit = isObj(model?.limit) ? (model!.limit as Obj) : undefined
    const context = limit?.context
    if (typeof context === "number" && Number.isFinite(context) && context > 0) return context
    return undefined
  }
  return undefined
}

export function contextUsage(messages: unknown, session: unknown, providers: unknown): ContextUsage {
  const sessionObj = isObj(session) ? session : undefined
  const rawCost = Number(sessionObj?.cost ?? 0)
  const cost = Number.isFinite(rawCost) ? rawCost : 0

  const msg = findLastAssistantMessage(messages)
  if (!msg) return { tokens: 0, percent: null, cost }

  const tokens = tokenTotal(msg.tokens)
  const limit = modelContextLimit(providers, msg.providerID, msg.modelID)
  const percent = limit ? Math.round((tokens / limit) * 100) : null
  return { tokens, percent, cost }
}

export function formatContextRows(usage: ContextUsage): string[] {
  const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(usage.cost)
  return [
    `${usage.tokens.toLocaleString("en-US")} tokens`,
    `${usage.percent ?? 0}% used`,
    `${usd} spent`,
  ]
}

export function mcpSummary(items: unknown): { active: number; errors: number } {
  let active = 0
  let errors = 0
  for (const entry of asArray(items)) {
    const item = isObj(entry) ? entry : undefined
    if (!item) continue
    const status = str(item.status)
    if (status === "connected") active++
    else if (status === "failed" || status === "needs_auth" || status === "needs_client_registration") errors++
  }
  return { active, errors }
}

export function formatMcpHeader(summary: { active: number; errors: number }): string {
  if (summary.active === 0 && summary.errors === 0) return "MCP"
  const errorPart = summary.errors ? `, ${summary.errors} error${summary.errors === 1 ? "" : "s"}` : ""
  return `MCP (${summary.active} active${errorPart})`
}

function mcpStatusText(item: Obj): string {
  const status = str(item.status)
  switch (status) {
    case "connected":
      return "Connected"
    case "failed": {
      const error = nonEmptyStr(item.error)
      return error ? `error: ${error}` : "error"
    }
    case "disabled":
      return "Disabled"
    case "needs_auth":
      return "Needs auth"
    case "needs_client_registration":
      return "Needs client ID"
    default:
      return status ?? "unknown"
  }
}

export function mcpRows(items: unknown): string[] {
  const rows: string[] = []
  for (const entry of asArray(items)) {
    const item = isObj(entry) ? entry : undefined
    if (!item) continue
    const name = str(item.name)
    if (name === undefined) continue
    rows.push(`• ${name} ${mcpStatusText(item)}`)
  }
  return rows
}

export function lspRows(items: unknown, lspConfigEnabled: unknown): string[] {
  const valid: Obj[] = []
  for (const entry of asArray(items)) {
    const item = isObj(entry) ? entry : undefined
    if (!item) continue
    const id = str(item.id)
    if (id === undefined) continue
    valid.push(item)
  }
  if (valid.length === 0) {
    return [lspConfigEnabled ? "LSPs will activate as files are read" : "LSPs are disabled"]
  }
  return valid.map((item) => {
    const id = str(item.id) ?? ""
    const root = str(item.root)
    const prefix = item.status === "connected" ? "●" : "○"
    return `${prefix} ${id}${root ? ` ${root}` : ""}`
  })
}

export function todoStatusMark(status: unknown): string {
  switch (status) {
    case "completed":
      return "[x]"
    case "in_progress":
      return "[~]"
    case "cancelled":
    case "canceled":
      return "[-]"
    case "pending":
      return "[ ]"
    default:
      return "[?]"
  }
}

export function todoRows(items: unknown): string[] {
  const rows: string[] = []
  for (const entry of asArray(items)) {
    const item = isObj(entry) ? entry : undefined
    if (!item) continue
    const content = str(item.content)
    if (content === undefined) continue
    rows.push(`${todoStatusMark(item.status)} ${content}`)
  }
  return rows
}

export function todoHasOpen(items: unknown): boolean {
  let hasValid = false
  for (const entry of asArray(items)) {
    const item = isObj(entry) ? entry : undefined
    if (!item) continue
    if (str(item.content) === undefined) continue
    hasValid = true
    if (item.status !== "completed") return true
  }
  return hasValid ? false : false
}

export function reviewStepRows(items: unknown): string[] {
  // Same formatting as todoRows; includes all valid todo items (no completed filtering).
  return todoRows(items)
}

export function diffRows(items: unknown): string[] {
  const rows: string[] = []
  for (const entry of asArray(items)) {
    const item = isObj(entry) ? entry : undefined
    if (!item) continue
    const file = str(item.file)
    if (file === undefined) continue
    const additions = typeof item.additions === "number" && Number.isFinite(item.additions) ? item.additions : 0
    const deletions = typeof item.deletions === "number" && Number.isFinite(item.deletions) ? item.deletions : 0
    const add = additions > 0 ? ` +${additions}` : ""
    const del = deletions > 0 ? ` -${deletions}` : ""
    rows.push(`${file}${add}${del}`)
  }
  return rows
}

function firstNonEmptyString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.length > 0) return value
  }
  return undefined
}

export function isPrimaryReviewSession(session: unknown, messages: unknown): boolean {
  const s = isObj(session) ? session : undefined
  if (!s) {
    // No session object: cannot be a primary review session by session.agent,
    // but still need to check messages? Spec says "session object {parentID?, agent?}; return false if parentID truthy (subagent)".
    // If session is malformed, be conservative.
  } else {
    if (s.parentID) return false
    if (s.agent === "review") return true
  }

  // If session was malformed (not an object), we should not treat as primary review.
  if (!s) return false

  const list = asArray(messages)
  for (let i = list.length - 1; i >= 0; i--) {
    const msg = isObj(list[i]) ? (list[i] as Obj) : undefined
    if (!msg) continue
    const info = isObj(msg.info) ? (msg.info as Obj) : undefined
    const marker = firstNonEmptyString(msg.agent, msg.mode, info?.agent, info?.mode)
    if (marker !== undefined) return marker === "review"
  }
  return false
}

export function capSidebarRows(rows: string[], maxRows = 10): string[] {
  if (maxRows <= 0) return []
  if (rows.length <= maxRows) return rows.slice()
  return [...rows.slice(0, maxRows), `+${rows.length - maxRows} more`]
}

export function accordionTitle(label: string, open: boolean): string {
  return `${open ? "▾" : "▸"} ${label}`
}
