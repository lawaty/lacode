// TUI pause handler: root/subagent scoping, active descendant discovery, and
// resilience to orphaned child sessions whose parent task part is no longer running.
import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { runPauseSubagent } from "../../../../../src/contexts/session-experience/infrastructure/tui/pause.ts"

const makeApi = ({ route = "root", sessions = {}, statuses = {}, children = {}, messages = {}, abortErrors = {} }) => {
  const aborts = []
  const toasts = []
  const active = statuses && typeof statuses === "object" ? statuses : {}
  const api = {
    route: { current: { name: "session", params: { sessionID: route } } },
    client: {
      session: {
        get: async ({ sessionID }) => {
          const session = sessions[sessionID]
          return session ? { data: session } : { error: { message: "not found" } }
        },
        messages: async ({ sessionID }) => {
          if (messages instanceof Error) throw messages
          return { data: messages[sessionID] ?? [] }
        },
        children: async ({ sessionID }) => ({ data: (children[sessionID] ?? []).map((id) => sessions[id] ?? { id }) }),
        status: async () => {
          if (statuses instanceof Error) throw statuses
          return { data: active }
        },
        abort: async ({ sessionID }) => {
          aborts.push(sessionID)
          const err = abortErrors[sessionID]
          if (err) return { error: err }
          return { data: true }
        },
      },
    },
    ui: { toast: (toast) => toasts.push(toast) },
  }
  return { api, aborts, toasts }
}

const treeSessions = {
  root: { id: "root", title: "Root", time: { created: 1, updated: 10 } },
  expert: { id: "expert", parentID: "root", title: "Expert", time: { created: 2, updated: 20 } },
  explore: { id: "explore", parentID: "expert", title: "Explore", time: { created: 3, updated: 30 } },
}

test("root view pauses an active child and its descendants even without a running task part", async () => {
  const t = makeApi({
    route: "root",
    sessions: treeSessions,
    statuses: { root: { type: "busy" }, expert: { type: "busy" }, explore: { type: "busy" } },
    children: { root: ["expert"], expert: ["explore"] },
  })
  await runPauseSubagent(t.api, "alt+p")
  assert.deepEqual(t.aborts, ["explore", "expert"], "descendants must be aborted before the direct child, never the viewed root")
  assert.ok(!t.aborts.includes("root"), "the viewed root session must never be aborted")
  assert.match(t.toasts.at(-1)?.message ?? "", /Paused sub-agent/, "a successful pause must be reported")
})

test("root view still follows a running task part and aborts its active descendant", async () => {
  const t = makeApi({
    route: "root",
    sessions: treeSessions,
    statuses: { root: { type: "busy" }, expert: { type: "busy" }, explore: { type: "busy" } },
    children: { expert: ["explore"] },
    messages: {
      root: [
        {
          info: { time: { created: 2 } },
          parts: [
            {
              type: "tool",
              tool: "task",
              state: {
                status: "running",
                input: { description: "Expert review" },
                metadata: { sessionId: "expert" },
                time: { start: 2 },
              },
            },
          ],
        },
      ],
    },
  })
  await runPauseSubagent(t.api, "alt+p")
  assert.deepEqual(t.aborts, ["explore", "expert"])
  assert.match(t.toasts.at(-1)?.message ?? "", /Expert review/)
})

test("subagent view aborts the viewed sub-agent and active descendants but never its parent", async () => {
  const t = makeApi({
    route: "expert",
    sessions: treeSessions,
    statuses: { root: { type: "busy" }, expert: { type: "busy" }, explore: { type: "busy" } },
    children: { expert: ["explore"] },
  })
  await runPauseSubagent(t.api, "alt+p")
  assert.deepEqual(t.aborts, ["explore", "expert"])
  assert.ok(!t.aborts.includes("root"), "the parent session must never be aborted")
  assert.match(t.toasts.at(-1)?.message ?? "", /Paused sub-agent "Expert"/)
})

test("message-task fallback still works when the active status query fails", async () => {
  const running = (child) => ({
    info: { time: { created: 1 } },
    parts: [
      {
        type: "tool",
        tool: "task",
        state: { status: "running", input: {}, metadata: { sessionId: child }, time: { start: 1 } },
      },
    ],
  })
  const t = makeApi({
    route: "root",
    sessions: treeSessions,
    statuses: new Error("status unavailable"),
    messages: { root: [running("expert")], expert: [running("explore")], explore: [] },
  })
  await runPauseSubagent(t.api, "alt+p")
  assert.deepEqual(t.aborts, ["explore", "expert"])
})

test("root view with no active work warns and aborts nothing", async () => {
  const t = makeApi({ route: "root", sessions: treeSessions, statuses: { root: { type: "idle" } } })
  await runPauseSubagent(t.api, "alt+p")
  assert.deepEqual(t.aborts, [])
  assert.match(t.toasts.at(-1)?.message ?? "", /No active sub-agent/)
})

test("pause is registered in an unmoded global TUI keymap layer", () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..")
  const src = readFileSync(join(root, "src", "tui", "index.ts"), "utf8")
  assert.ok(src.includes("const pauseCommand: VoiceCommand = {"), "the pause command must be split from base-mode voice bindings")
  assert.ok(
    src.includes("api.keymap.registerLayer({ commands: [pauseCommand], bindings: pauseBindings } as any)"),
    "pause must be registered without a mode so it works without prompt input",
  )
})

test("subagent view surfaces descendant abort failure instead of clean success", async () => {
  const t = makeApi({
    route: "expert",
    sessions: treeSessions,
    statuses: { root: { type: "busy" }, expert: { type: "busy" }, explore: { type: "busy" } },
    children: { expert: ["explore"] },
    abortErrors: { explore: new Error("descendant boom") },
  })
  await runPauseSubagent(t.api, "alt+p")
  assert.deepEqual(t.aborts, ["explore", "expert"])
  const last = t.toasts.at(-1)
  assert.notEqual(last?.variant, "success")
  assert.match(last?.title ?? "", /abort incomplete/)
  assert.match(last?.message ?? "", /descendant boom/)
  assert.match(last?.message ?? "", /context preserved/)
})

test("target/root abort failure is surfaced as error", async () => {
  const t = makeApi({
    route: "expert",
    sessions: treeSessions,
    statuses: { root: { type: "busy" }, expert: { type: "busy" }, explore: { type: "busy" } },
    children: { expert: ["explore"] },
    abortErrors: { expert: new Error("root boom") },
  })
  await runPauseSubagent(t.api, "alt+p")
  assert.deepEqual(t.aborts, ["explore", "expert"])
  const last = t.toasts.at(-1)
  assert.equal(last?.variant, "warning")
  assert.match(last?.message ?? "", /root boom/)
})
