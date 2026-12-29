/** @jsxImportSource @opentui/solid */
import type { TuiPlugin } from "@opencode-ai/plugin/tui"
import {
  accordionTitle,
  capSidebarRows,
  contextUsage,
  diffRows,
  formatContextRows,
  formatMcpHeader,
  isPrimaryReviewSession,
  lspRows,
  mcpRows,
  mcpSummary,
  reviewStepRows,
  todoHasOpen,
  todoRows,
} from "../../domain/sidebar-view.ts"
import type { ModelPoolStatusReader } from "../../../model-capacity/application/ports.ts"

export type SidebarSectionMountOptions = { order: number; open: boolean }
type SidebarApi = Parameters<TuiPlugin>[0]

type MutableRenderable = {
  content?: string
  visible?: boolean
  requestRender?: () => void
  onMouseDown?: (event?: { button?: number; isDragging?: boolean }) => void
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function readSession(api: SidebarApi, sessionId: string): unknown {
  try {
    return (api as any).state?.session?.get?.(sessionId)
  } catch {
    return undefined
  }
}

function readMessages(api: SidebarApi, sessionId: string): unknown {
  try {
    return (api as any).state?.session?.messages?.(sessionId) ?? []
  } catch {
    return []
  }
}

function readTodos(api: SidebarApi, sessionId: string): unknown {
  try {
    return (api as any).state?.session?.todo?.(sessionId) ?? []
  } catch {
    return []
  }
}

function readDiff(api: SidebarApi, sessionId: string): unknown {
  try {
    return (api as any).state?.session?.diff?.(sessionId) ?? []
  } catch {
    return []
  }
}

function readMcp(api: SidebarApi): unknown[] {
  try {
    const mcp = (api as any).state?.mcp
    const value = typeof mcp === "function" ? mcp() : mcp
    return asArray(value)
  } catch {
    return []
  }
}

function readLsp(api: SidebarApi): unknown[] {
  try {
    const lsp = (api as any).state?.lsp
    const value = typeof lsp === "function" ? lsp() : lsp
    return asArray(value)
  } catch {
    return []
  }
}

function readProvider(api: SidebarApi): unknown {
  try {
    const p = (api as any).state?.provider
    if (typeof p === "function") return p()
    if (p && typeof p.list === "function") return p.list()
    if (p && Array.isArray(p.all)) return p.all
    return p
  } catch {
    return undefined
  }
}

function readLspConfig(api: SidebarApi): unknown {
  try {
    return (api as any).state?.config?.lsp
  } catch {
    return undefined
  }
}

function bindToggle(
  node: MutableRenderable | undefined,
  onToggle: () => void,
): void {
  if (!node) return
  node.onMouseDown = (event?: { button?: number; isDragging?: boolean }) => {
    if (event && typeof event.button === "number" && event.button !== 0) return
    if (event?.isDragging === true) return
    onToggle()
  }
}

type SectionSpec = {
  id: "context" | "mcp" | "lsp" | "todo" | "files" | "review-steps" | "pool-slots"
  label: string
  maxRows: number
  get: (api: SidebarApi, sessionId: string) => { visible: boolean; header?: string; rows: string[] } | Promise<{ visible: boolean; header?: string; rows: string[] }>
}

function registerAccordionSection(
  api: SidebarApi,
  spec: SectionSpec,
  opts: SidebarSectionMountOptions,
): void {
  api.slots.register({
    order: opts.order,
    slots: {
      sidebar_content(ctx, props) {
        const sessionId = props.session_id
        const muted = ctx.theme.current.textMuted
        let root: MutableRenderable | undefined
        let headerText: MutableRenderable | undefined
        let body: MutableRenderable | undefined
        const rowBoxes: (MutableRenderable | undefined)[] = []
        const rowTexts: (MutableRenderable | undefined)[] = []
        let open = opts.open
        let lastSignature: string | undefined

        let painting = false
        const paint = async () => {
          if (painting) return
          painting = true
          try {
          let visible = false
          let header = spec.label
          let rows: string[] = []
          try {
            const result = await spec.get(api, sessionId)
            visible = result.visible
            header = result.header ?? spec.label
            rows = result.rows
          } catch {
            visible = spec.id === "context" || spec.id === "lsp"
            header = spec.label
            rows = []
          }

          if (root) root.visible = visible
          if (headerText) {
            headerText.content = accordionTitle(header, open)
            headerText.requestRender?.()
          }
          if (body) body.visible = visible && open

          // capSidebarRows(rows, N) returns N+1 items when overflowing (includes "+X more").
          // Keep total rendered rows within spec.maxRows.
          const finalRows = rows.length > spec.maxRows ? capSidebarRows(rows, spec.maxRows - 1) : rows.slice(0, spec.maxRows)
          const signature = `${visible ? "1" : "0"}|${open ? "1" : "0"}|${header}|${finalRows.join("\n")}`
          if (signature === lastSignature) return
          lastSignature = signature

          for (let i = 0; i < spec.maxRows; i++) {
            const rowBox = rowBoxes[i]
            const rowText = rowTexts[i]
            const content = finalRows[i]
            const show = visible && open && typeof content === "string"
            if (rowBox) rowBox.visible = !!show
            if (rowText) {
              rowText.content = show ? (content as string) : ""
              rowText.requestRender?.()
            }
            rowBox?.requestRender?.()
          }
          root?.requestRender?.()
          } finally {
            painting = false
          }
        }

        const toggle = () => {
          open = !open
          lastSignature = undefined
          void paint()
        }

        const timer = setInterval(() => { void paint() }, 2000)
        timer.unref?.()
        api.lifecycle.onDispose(() => clearInterval(timer))

        return (
          <box
            flexDirection="column"
            ref={(node: MutableRenderable | undefined) => {
              root = node
              if (root) root.visible = true
            }}
          >
            <box
              ref={(node: MutableRenderable | undefined) => {
                bindToggle(node, toggle)
              }}
            >
              <text
                fg={muted}
                ref={(node: MutableRenderable | undefined) => {
                  headerText = node
                  if (headerText) {
                    headerText.content = accordionTitle(spec.label, open)
                    headerText.requestRender?.()
                  }
                }}
              >
                {accordionTitle(spec.label, open)}
              </text>
            </box>
            <box
              flexDirection="column"
              ref={(node: MutableRenderable | undefined) => {
                body = node
                if (body) body.visible = open
              }}
            >
              {Array.from({ length: spec.maxRows }, (_, index) => (
                <box
                  ref={(node: MutableRenderable | undefined) => {
                    rowBoxes[index] = node
                    if (node) node.visible = false
                    if (index === spec.maxRows - 1) void paint()
                  }}
                >
                  <text
                    wrapMode="word"
                    width={"100%"}
                    flexShrink={0}
                    ref={(node: MutableRenderable | undefined) => {
                      rowTexts[index] = node
                      if (node) {
                        node.content = ""
                        node.requestRender?.()
                      }
                    }}
                  >
                    {""}
                  </text>
                </box>
              ))}
            </box>
          </box>
        )
      },
    },
  })
}

function contextSection(): SectionSpec {
  return {
    id: "context",
    label: "Context",
    maxRows: 3,
    get(api, sessionId) {
      const rows = formatContextRows(contextUsage(readMessages(api, sessionId), readSession(api, sessionId), readProvider(api)))
      return { visible: true, header: "Context", rows }
    },
  }
}

function mcpSection(): SectionSpec {
  return {
    id: "mcp",
    label: "MCP",
    maxRows: 10,
    get(api) {
      const items = readMcp(api)
      if (items.length === 0) return { visible: false, header: "MCP", rows: [] }
      const rows = capSidebarRows(mcpRows(items), 10)
      return { visible: true, header: formatMcpHeader(mcpSummary(items)), rows }
    },
  }
}

function lspSection(): SectionSpec {
  return {
    id: "lsp",
    label: "LSP",
    maxRows: 10,
    get(api) {
      const items = readLsp(api)
      return { visible: true, header: "LSP", rows: capSidebarRows(lspRows(items, readLspConfig(api)), 10) }
    },
  }
}

function todoSection(): SectionSpec {
  return {
    id: "todo",
    label: "Todo",
    maxRows: 10,
    get(api, sessionId) {
      const items = readTodos(api, sessionId)
      const primaryReview = isPrimaryReviewSession(readSession(api, sessionId), readMessages(api, sessionId))
      if (primaryReview || !todoHasOpen(items)) return { visible: false, header: "Todo", rows: [] }
      return { visible: true, header: "Todo", rows: capSidebarRows(todoRows(items), 10) }
    },
  }
}

function filesSection(): SectionSpec {
  return {
    id: "files",
    label: "Modified files",
    maxRows: 10,
    get(api, sessionId) {
      const rows = diffRows(readDiff(api, sessionId))
      if (rows.length === 0) return { visible: false, header: "Modified files", rows: [] }
      return { visible: true, header: "Modified files", rows: capSidebarRows(rows, 10) }
    },
  }
}

function reviewStepsSectionSpec(): SectionSpec {
  return {
    id: "review-steps",
    label: "Review steps",
    maxRows: 12,
    get(api, sessionId) {
      const visible = isPrimaryReviewSession(readSession(api, sessionId), readMessages(api, sessionId))
      if (!visible) return { visible: false, header: "Review steps", rows: [] }
      const rows = capSidebarRows(reviewStepRows(readTodos(api, sessionId)), 12)
      return { visible: true, header: "Review steps", rows: rows.length > 0 ? rows : ["No review steps yet"] }
    },
  }
}

function formatCooldown(ms: number): string {
  const seconds = Math.max(0, Math.ceil(ms / 1000))
  if (seconds < 60) return seconds + "s"
  const minutes = Math.floor(seconds / 60)
  const remainder = seconds % 60
  return minutes + "m" + (remainder ? " " + remainder + "s" : "")
}

function poolSlotsSectionSpec(reader: ModelPoolStatusReader): SectionSpec {
  return {
    id: "pool-slots",
    label: "Pool slots",
    maxRows: 12,
    async get() {
      try {
        const snapshot = await reader.read()
        if (!snapshot.slots.length) return { visible: false, header: "Pool slots", rows: [] }
        const header = "Pool " + snapshot.activeSessions + "/" + snapshot.maxParallelSessions +
          " · " + snapshot.dispatchableSlots + "/" + snapshot.configuredSlots + " dispatchable"
        const rows = snapshot.slots.map(slot => {
          const marker = slot.state === "available" ? "○" : slot.state === "busy" ? "●" :
            slot.state === "cooling-down" ? "◷" : slot.state === "disabled" ? "×" : "!"
          const capacity = slot.activeSessions + "/" + slot.maxParallelSessions
          const cooldown = slot.cooldownRemainingMs ? " · " + formatCooldown(slot.cooldownRemainingMs) : ""
          const detail = cooldown || (slot.reason ? " · " + slot.reason : "")
          const role = slot.role === "last-resort" ? " paid" : slot.role === "standby" ? " standby" : ""
          return marker + " " + slot.model + "  " + capacity + detail + role
        })
        return { visible: true, header, rows: capSidebarRows(rows, 12) }
      } catch {
        return { visible: false, header: "Pool slots", rows: [] }
      }
    },
  }
}

export function registerBuiltinSidebarSection(
  api: SidebarApi,
  id: "context" | "mcp" | "lsp" | "todo" | "files",
  opts: SidebarSectionMountOptions,
): void {
  const spec =
    id === "context"
      ? contextSection()
      : id === "mcp"
        ? mcpSection()
        : id === "lsp"
          ? lspSection()
          : id === "todo"
            ? todoSection()
            : filesSection()
  registerAccordionSection(api, spec, opts)
}

export function registerReviewStepsSection(api: SidebarApi, opts: SidebarSectionMountOptions): void {
  registerAccordionSection(api, reviewStepsSectionSpec(), opts)
}

export function registerPoolSlotsSection(api: SidebarApi, opts: SidebarSectionMountOptions, reader: ModelPoolStatusReader): void {
  registerAccordionSection(api, poolSlotsSectionSpec(reader), opts)
}
