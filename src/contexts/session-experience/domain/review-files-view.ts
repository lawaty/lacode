export type ReviewFileItem = { file: string; additions: number; deletions: number }

export const REVIEW_FILES_MAX_ROWS = 10

function truncatePath(path: string, budget: number): string {
  if (path.length <= budget) return path
  if (budget <= 1) return "…"
  const segments = path.split("/")
  const filename = segments[segments.length - 1]
  if (filename.length + 1 > budget) {
    return `…${filename.slice(-(budget - 1))}`
  }
  let tail = filename
  for (let i = segments.length - 2; i >= 0; i--) {
    const candidate = `${segments[i]}/${tail}`
    if (candidate.length + 1 > budget) break
    tail = candidate
  }
  return `…${tail}`
}

export function formatReviewFileRow(item: ReviewFileItem, maxWidth?: number): string {
  const suffix = `${item.additions > 0 ? ` +${item.additions}` : ""}${item.deletions > 0 ? ` -${item.deletions}` : ""}`
  if (maxWidth === undefined) return `${item.file}${suffix}`
  const budget = maxWidth - suffix.length
  if (budget <= 0) return suffix.trim()
  return `${truncatePath(item.file, budget)}${suffix}`
}

/** Returns plain untruncated rows (the TUI slot currently relies on wrapping, not truncation). */
export function reviewFilesRows(items: ReadonlyArray<ReviewFileItem>): string[] {
  if (items.length === 0) return []
  const rows = items.slice(0, REVIEW_FILES_MAX_ROWS).map((item) => formatReviewFileRow(item))
  if (items.length > REVIEW_FILES_MAX_ROWS) {
    rows.push(`+${items.length - REVIEW_FILES_MAX_ROWS} more files`)
  }
  return rows
}

export function rowsSignature(items: ReadonlyArray<ReviewFileItem>): string {
  return items.map((item) => `${item.file}:${item.additions}:${item.deletions}`).join("\n")
}
