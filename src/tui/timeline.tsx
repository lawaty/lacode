/** @jsxImportSource @opentui/solid */
import type { TuiPlugin, TuiPluginModule } from "@opencode-ai/plugin/tui"
import { closeSync, openSync, readSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { adjustWindowStart, buildTree, clampCursor, clickActionFromSlot, cursorRowIndex, paintedSlotsFrom, renderRows, visibleRows, type PaintedSlot } from "../lib/timeline-view.ts"

let registered = false

/** The panel shows the most recent entries, newest first. */
const ENTRY_LINES = 14

type TimelineLine = { content: string; requestRender?: () => void }
type TimelineEntry = { ts: number; text: string; id?: string; parent?: string }
type TimelineCache = { path: string | null; size: number; mtimeMs: number; ino: number; entries: TimelineEntry[]; rendered: string[] }

type UiState = { cursor: number; expanded: Set<string>; expandedLoaded: boolean; windowStart: number }
const uiStates = new Map<string, UiState>()
let active: { sessionId: string; state: UiState; paint: () => void; cache: TimelineCache } | undefined

/** Read and parse one session's timeline file. Missing/malformed is "no entries". */
function readEntries(id: string | undefined, cache: TimelineCache): TimelineEntry[] {
  if (typeof id !== "string" || !/^[A-Za-z0-9_.-]+$/.test(id)) return []
  const rawDir = process.env.LACODE_TIMELINE_DIR
  const dir = rawDir ? resolve(rawDir) : join(homedir(), ".local/share/opencode/lacode/timeline")
  const path = join(dir, id + ".jsonl")
  try {
    const stat = statSync(path)
    if (cache.path === path && cache.size === stat.size && cache.mtimeMs === stat.mtimeMs && cache.ino === stat.ino) {
      return cache.entries
    }
    const maxRead = 64 * 1024
    const start = Math.max(0, stat.size - maxRead)
    const length = stat.size - start
    const fd = openSync(path, "r")
    try {
      const buf = Buffer.alloc(length)
      let total = 0
      while (total < length) {
        const n = readSync(fd, buf, total, length - total, start + total)
        if (n <= 0) break
        total += n
      }
      if (total < length) {
        return []
      }
      let raw = buf.toString("utf8")
      if (start > 0) {
        const firstNl = raw.indexOf("\n")
        raw = firstNl === -1 ? "" : raw.slice(firstNl + 1)
      }
      const parsed: TimelineEntry[] = []
      for (const line of raw.split("\n")) {
        const trimmed = line.trim()
        if (!trimmed) continue
        try {
          const obj = JSON.parse(trimmed) as { ts?: unknown; text?: unknown; id?: unknown; parent?: unknown }
          if (obj && typeof obj.ts === "number" && typeof obj.text === "string") {
            const entry: TimelineEntry = { ts: obj.ts, text: obj.text }
            if (typeof obj.id === "string") entry.id = obj.id
            if (typeof obj.parent === "string") entry.parent = obj.parent
            parsed.push(entry)
          }
        } catch {
          // skip malformed lines
        }
      }
      cache.path = path
      cache.size = stat.size
      cache.mtimeMs = stat.mtimeMs
      cache.ino = stat.ino
      cache.entries = parsed
      return parsed
    } finally {
      closeSync(fd)
    }
  } catch {
    return []
  }
}

const tui: TuiPlugin = async (api) => {
  if (registered) return
  registered = true
  // built-in sidebar panels are context 100, MCP 200, LSP 300, todo 400, files 500, so 150 places the timeline right after context and above MCP
  api.slots.register({
    order: 150,
    slots: {
      // The rows are static and their text is written through the renderable's
      // `content` setter. Solid signals are deliberately NOT used here: the
      // plugin's `solid-js` is a different instance from the TUI renderer's, so
      // signal updates never reach the screen. Plain renderables always do.
      sidebar_content(ctx, props) {
        const rows: (TimelineLine | undefined)[] = []
        const muted = ctx.theme.current.textMuted
        const cache: TimelineCache = { path: null, size: -1, mtimeMs: -1, ino: -1, entries: [], rendered: [] }
        const sessionId = props.session_id
        const state: UiState = uiStates.get(sessionId) ?? {
          cursor: 0,
          windowStart: 0,
          expanded: api.kv.ready ? new Set(api.kv.get<string[]>("lacode.timeline.expanded." + sessionId, [])) : new Set(),
          expandedLoaded: api.kv.ready,
        }
        if (!uiStates.has(sessionId)) uiStates.set(sessionId, state)
        let paintedSlots: PaintedSlot[] = []

        const ensureExpandedLoaded = () => {
          if (!state.expandedLoaded && api.kv.ready) {
            state.expanded = new Set(api.kv.get<string[]>("lacode.timeline.expanded." + sessionId, []))
            state.expandedLoaded = true
          }
        }

        const paint = () => {
          ensureExpandedLoaded()
          const tree = buildTree(readEntries(sessionId, cache))
          state.cursor = clampCursor(state.cursor, tree.length)
          const visible = visibleRows(tree, state.expanded)
          const cursorRow = cursorRowIndex(visible, state.cursor)
          state.windowStart = adjustWindowStart(state.windowStart, cursorRow, visible.length, ENTRY_LINES)
          paintedSlots = paintedSlotsFrom(visible, state.windowStart, ENTRY_LINES)
          const next = renderRows(visible, state.expanded, state.windowStart, cursorRow, ENTRY_LINES, "No timeline yet")

          if (
            cache.rendered.length === ENTRY_LINES &&
            next.every((value, i) => value === cache.rendered[i])
          ) {
            return
          }
          for (let i = 0; i < ENTRY_LINES; i++) {
            const row = rows[i]
            if (!row) continue
            row.content = next[i]
            row.requestRender?.()
          }
          cache.rendered = next
        }

        let lastDown: { slot: number; x?: number; y?: number } | undefined

        const onRowDown = (slot: number, event?: { button?: number; x?: number; y?: number }) => {
          try {
            if (event && typeof event.button === "number" && event.button !== 0) return
            lastDown = { slot }
            if (typeof event?.x === "number") lastDown.x = event.x
            if (typeof event?.y === "number") lastDown.y = event.y
          } catch {
            // Untyped host event surface: a malformed event must never break the UI.
          }
        }

        const onRowUp = (slot: number, event?: { button?: number; isDragging?: boolean; x?: number; y?: number }) => {
          try {
            if (event?.isDragging === true) return
            if (event && typeof event.button === "number" && event.button !== 0) return
            const down = lastDown
            lastDown = undefined
            if (!down || down.slot !== slot) return
            if (typeof down.x === "number" && typeof event?.x === "number" && Math.abs(down.x - event.x) > 3) return
            if (typeof down.y === "number" && typeof event?.y === "number" && Math.abs(down.y - event.y) > 3) return
            const action = clickActionFromSlot(paintedSlots, slot)
            if (action.type === "ignore") return
            state.cursor = action.primaryIndex
            if (action.type === "toggle") {
              ensureExpandedLoaded()
              if (state.expanded.has(action.id)) state.expanded.delete(action.id)
              else state.expanded.add(action.id)
              if (api.kv.ready) api.kv.set("lacode.timeline.expanded." + sessionId, Array.from(state.expanded))
            }
            paint()
          } catch {
            // Untyped host event surface: a malformed event must never break the UI.
          }
        }

        const timer = setInterval(paint, 1000)
        timer.unref?.()
        api.lifecycle.onDispose(() => {
          clearInterval(timer)
          if (active?.sessionId === sessionId) active = undefined
        })

        active = { sessionId, state, paint, cache }

        return (
          <box flexDirection="column">
            <text fg={muted}>Timeline</text>
            {Array.from({ length: ENTRY_LINES }, (_, index) => (
              <box
                width={"100%"}
                ref={(node: any) => {
                  if (!node) return
                  node.onMouseDown = (e: any) => onRowDown(index, e)
                  node.onMouseUp = (e: any) => onRowUp(index, e)
                }}
              >
                <text
                  wrapMode="word"
                  width={"100%"}
                  flexShrink={0}
                  fg={index === 0 ? muted : undefined}
                  ref={(node: TimelineLine | undefined) => {
                    rows[index] = node
                    // The last row mounts after every earlier one, so paint once
                    // the whole column exists rather than showing a blank frame.
                    if (index === ENTRY_LINES - 1) paint()
                  }}
                >
                  {""}
                </text>
              </box>
            ))}
          </box>
        )
      },
    },
  })

  const moveCursor = (delta: number) => {
    if (!active) return
    const tree = buildTree(readEntries(active.sessionId, active.cache))
    active.state.cursor = Math.max(0, Math.min(active.state.cursor + delta, tree.length - 1))
    active.paint()
  }

  const toggleCursor = () => {
    if (!active) return
    const st = active.state
    if (!st.expandedLoaded && api.kv.ready) {
      st.expanded = new Set(api.kv.get<string[]>("lacode.timeline.expanded." + active.sessionId, []))
      st.expandedLoaded = true
    }
    const tree = buildTree(readEntries(active.sessionId, active.cache))
    const node = tree[st.cursor]
    if (!node || node.id === undefined || node.children.length === 0) return
    if (st.expanded.has(node.id)) st.expanded.delete(node.id)
    else st.expanded.add(node.id)
    if (api.kv.ready) api.kv.set("lacode.timeline.expanded." + active.sessionId, Array.from(st.expanded))
    active.paint()
  }

  const commands = [
    { name: "lacode.timeline.next",   title: "Timeline: next primary",     category: "Timeline", namespace: "palette", run: async () => moveCursor(1) },
    { name: "lacode.timeline.prev",   title: "Timeline: previous primary", category: "Timeline", namespace: "palette", run: async () => moveCursor(-1) },
    { name: "lacode.timeline.toggle", title: "Timeline: toggle primary",   category: "Timeline", namespace: "palette", run: async () => toggleCursor() },
  ]
  const bindings = [
    { key: "<leader>j", cmd: "lacode.timeline.next",   desc: "Timeline: next primary" },
    { key: "<leader>k", cmd: "lacode.timeline.prev",   desc: "Timeline: previous primary" },
    { key: "<leader>t", cmd: "lacode.timeline.toggle", desc: "Timeline: toggle primary" },
  ]
  api.keymap.registerLayer({ mode: "base", commands, bindings } as any)
}

const plugin: TuiPluginModule & { id: string } = {
  id: "lacode.timeline",
  tui,
}

export default plugin
