export type TimelineViewEntry = { ts: number; text: string; id?: string; parent?: string }
export type PrimaryNode = { id?: string; text: string; children: { text: string }[] }
export type VisibleRow = { node?: PrimaryNode; text: string }
export type PaintedSlot = { real: boolean; primaryIndex: number; id?: string; expandable: boolean }
export type ClickAction =
  | { type: "ignore" }
  | { type: "move"; primaryIndex: number }
  | { type: "toggle"; primaryIndex: number; id: string }

export function buildTree(entries: TimelineViewEntry[]): PrimaryNode[] {
  const newestFirst = entries.slice().reverse()
  const byId = new Map<string, PrimaryNode>()
  const nodes = new Map<number, PrimaryNode>()
  newestFirst.forEach((entry, index) => {
    if (entry.parent !== undefined) return
    const node: PrimaryNode = { text: entry.text, children: [] }
    if (entry.id !== undefined) {
      node.id = entry.id
      byId.set(entry.id, node)
    }
    nodes.set(index, node)
  })
  newestFirst.forEach((entry, index) => {
    if (entry.parent === undefined) return
    const parent = byId.get(entry.parent)
    if (parent) {
      parent.children.push({ text: entry.text })
      return
    }
    const node: PrimaryNode = { text: entry.text, children: [] }
    if (entry.id !== undefined) node.id = entry.id
    nodes.set(index, node)
  })
  const result: PrimaryNode[] = []
  for (let i = 0; i < newestFirst.length; i++) {
    const node = nodes.get(i)
    if (node) result.push(node)
  }
  return result
}

export function visibleRows(tree: PrimaryNode[], expanded: Set<string>): VisibleRow[] {
  const visible: VisibleRow[] = []
  for (const node of tree) {
    visible.push({ node, text: node.text })
    if (node.children.length > 0 && node.id !== undefined && expanded.has(node.id)) {
      for (const child of node.children) visible.push({ text: child.text })
    }
  }
  return visible
}

export function clampCursor(cursor: number, primaryCount: number): number {
  return Math.max(0, Math.min(cursor, primaryCount - 1))
}

export function primaryIndexAt(visible: VisibleRow[], visibleIndex: number): number | undefined {
  if (visibleIndex < 0 || visibleIndex >= visible.length) return undefined
  let headerIndex = -1
  if (visible[visibleIndex].node) {
    headerIndex = visibleIndex
  } else {
    for (let i = visibleIndex - 1; i >= 0; i--) {
      if (visible[i].node) {
        headerIndex = i
        break
      }
    }
  }
  if (headerIndex === -1) return undefined
  let primaryIndex = 0
  for (let i = 0; i < headerIndex; i++) {
    if (visible[i].node) primaryIndex++
  }
  return primaryIndex
}

export function cursorRowIndex(visible: VisibleRow[], cursor: number): number {
  let cursorRow = 0
  let seen = 0
  for (let i = 0; i < visible.length; i++) {
    if (!visible[i].node) continue
    if (seen === cursor) {
      cursorRow = i
      break
    }
    seen++
  }
  return cursorRow
}

export function adjustWindowStart(windowStart: number, cursorRow: number, visibleCount: number, windowSize: number): number {
  if (cursorRow < windowStart) windowStart = cursorRow
  if (cursorRow > windowStart + (windowSize - 1)) windowStart = cursorRow - (windowSize - 1)
  const maxStart = Math.max(0, visibleCount - windowSize)
  windowStart = Math.max(0, Math.min(windowStart, maxStart))
  return windowStart
}

export function renderRows(visible: VisibleRow[], expanded: Set<string>, windowStart: number, cursorRow: number, windowSize: number, emptyText: string): string[] {
  const next: string[] = []
  for (let i = 0; i < windowSize; i++) {
    const item = visible[windowStart + i]
    if (!item) {
      next.push(i === 0 && visible.length === 0 ? emptyText : "")
      continue
    }
    if (!item.node) {
      next.push(`    • ${item.text}`)
      continue
    }
    const marker = windowStart + i === cursorRow ? "> " : "  "
    if (item.node.children.length > 0) {
      const isExpanded = item.node.id !== undefined && expanded.has(item.node.id)
      next.push(`${marker}${isExpanded ? "▾" : "▸"} ${item.node.text} (${item.node.children.length})`)
    } else {
      next.push(`${marker}• ${item.node.text}`)
    }
  }
  return next
}

export function paintedSlotsFrom(visible: VisibleRow[], windowStart: number, rowCount: number): PaintedSlot[] {
  const slots: PaintedSlot[] = []
  for (let i = 0; i < rowCount; i++) {
    const vi = windowStart + i
    if (vi < 0 || vi >= visible.length) {
      slots.push({ real: false, primaryIndex: -1, expandable: false })
      continue
    }
    const row = visible[vi]
    const primaryIndex = primaryIndexAt(visible, vi) ?? -1
    const id = row.node?.id
    const expandable = !!(row.node && row.node.id !== undefined && row.node.children.length > 0)
    slots.push({ real: true, primaryIndex, id, expandable })
  }
  return slots
}

export function clickActionFromSlot(slots: PaintedSlot[], slot: number): ClickAction {
  if (slot < 0 || slot >= slots.length) return { type: "ignore" }
  const s = slots[slot]
  if (!s.real) return { type: "ignore" }
  if (s.primaryIndex < 0) return { type: "ignore" }
  if (s.expandable === true && s.id !== undefined) {
    return { type: "toggle", primaryIndex: s.primaryIndex, id: s.id }
  }
  return { type: "move", primaryIndex: s.primaryIndex }
}
