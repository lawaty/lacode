/** @jsxImportSource @opentui/solid */
import type { TuiPlugin, TuiPluginModule } from "@opencode-ai/plugin/tui"
import { REVIEW_FILES_MAX_ROWS, reviewFilesRows, rowsSignature, type ReviewFileItem } from "../../domain/review-files-view.ts"

let registered = false

export const reportDebug = (..._args: unknown[]) => {}

type SidebarSectionMountOptions = { order: number; open: boolean }

/** One row per file under review, plus one overflow row. */
const ROW_COUNT = REVIEW_FILES_MAX_ROWS + 1

type ReviewFileLine = { content: string; requestRender?: () => void; visible?: boolean; onMouseDown?: (event?: { button?: number; isDragging?: boolean }) => void }

export function registerReviewFilesSection(api: Parameters<TuiPlugin>[0], opts: SidebarSectionMountOptions): void {
  // built-in sidebar panels are context 100, MCP 200, LSP 300, todo 400, files 500, so 140 places files under review right after context and above the timeline at 150
  api.slots.register({
    order: opts.order,
    slots: {
      // The rows are static and their text is written through the renderable's
      // `content` setter. Solid signals are deliberately NOT used here: the
      // plugin's `solid-js` is a different instance from the TUI renderer's, so
      // signal updates never reach the screen. Plain renderables always do.
      sidebar_content(ctx, props) {
        const rows: (ReviewFileLine | undefined)[] = []
        const rowBoxes: (ReviewFileLine | undefined)[] = []
        let root: ReviewFileLine | undefined
        let header: ReviewFileLine | undefined
        let body: ReviewFileLine | undefined
        let open = opts.open
        const muted = ctx.theme.current.textMuted
        const sessionId = props.session_id
        let lastSignature: string | undefined

        const paint = () => {
          try {
            let items: ReadonlyArray<ReviewFileItem> = []
            if (typeof (api as any).state?.session?.diff === "function") {
              try {
                const result = (api as any).state.session.diff(sessionId) as ReadonlyArray<ReviewFileItem>
                if (Array.isArray(result)) items = result
              } catch (error) {
                // A state fetch must never throw out of the interval callback;
                // degrade to "no files" the way timeline's readEntries does.
                reportDebug("tui.review-files", "session.diff failed; degrading to empty sidebar", { error })
              }
            }
            const safe = items
              .filter((item): item is ReviewFileItem => !!item && typeof (item as any).file === "string" && Number.isFinite(Number((item as any).additions)) && Number.isFinite(Number((item as any).deletions)))
              .map((item) => ({
                file: String(item.file),
                additions: Number(item.additions),
                deletions: Number(item.deletions),
                status: (item as any).status,
              }))
            const signature = rowsSignature(safe) + "|" + (open ? "1" : "0")
            if (signature === lastSignature) return
            lastSignature = signature
            const next = reviewFilesRows(safe)
            const visible = safe.length > 0
            if (root) root.visible = visible
            if (header) {
              header.content = `${open ? "▾" : "▸"} Files under review`
              header.requestRender?.()
            }
            if (body) {
              body.visible = visible && open
              body.requestRender?.()
            }
            for (let i = 0; i < ROW_COUNT; i++) {
              const row = rows[i]
              const rowBox = rowBoxes[i]
              const content = next[i] ?? ""
              const show = visible && open && content.length > 0
              if (rowBox) rowBox.visible = show
              if (!row) continue
              row.content = show ? content : ""
              row.requestRender?.()
            }
          } catch (error) {
            reportDebug("tui.review-files", "paint failed; degrading to empty sidebar", { error })
            if (root) root.visible = false
          }
        }

        const timer = setInterval(paint, 1000)
        timer.unref?.()
        api.lifecycle.onDispose(() => clearInterval(timer))

        return (
          <box
            flexDirection="column"
            ref={(node: ReviewFileLine | undefined) => {
              root = node
              if (root) root.visible = false
            }}
          >
            <box
              ref={(node: ReviewFileLine | undefined) => {
                if (!node) return
                node.onMouseDown = (e?: { button?: number; isDragging?: boolean }) => {
                  if (e && typeof e.button === "number" && e.button !== 0) return
                  if (e?.isDragging === true) return
                  open = !open
                  lastSignature = undefined
                  paint()
                }
              }}
            >
              <text
                fg={muted}
                ref={(node: ReviewFileLine | undefined) => {
                  header = node
                  if (header) header.content = `${open ? "▾" : "▸"} Files under review`
                }}
              >
                {`${open ? "▾" : "▸"} Files under review`}
              </text>
            </box>
            <box
              flexDirection="column"
              ref={(node: ReviewFileLine | undefined) => {
                body = node
                if (body) body.visible = open
              }}
            >
              {Array.from({ length: ROW_COUNT }, (_, index) => (
                <box
                  ref={(node: ReviewFileLine | undefined) => {
                    rowBoxes[index] = node
                    if (node) node.visible = false
                  }}
                >
                  <text
                    wrapMode="word"
                    width={"100%"}
                    flexShrink={0}
                    ref={(node: ReviewFileLine | undefined) => {
                      rows[index] = node
                      // The last row mounts after every earlier one, so paint once
                      // the whole column exists rather than showing a blank frame.
                      if (index === ROW_COUNT - 1) paint()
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

const tui: TuiPlugin = async (api) => {
  if (registered) return
  registered = true
  registerReviewFilesSection(api as any, { order: 140, open: true })
}

const plugin: TuiPluginModule & { id: string } = {
  id: "lacode.review-files",
  tui,
}

export default plugin
