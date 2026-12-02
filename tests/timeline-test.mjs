import { test, after } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as tl from "../src/lib/timeline.ts"

const dir = mkdtempSync(join(tmpdir(), "lacode-timeline-"))
const previousTimelineDir = process.env.LACODE_TIMELINE_DIR
process.env.LACODE_TIMELINE_DIR = dir
after(() => rmSync(dir, { recursive: true, force: true }))
after(() => {
  if (previousTimelineDir === undefined) delete process.env.LACODE_TIMELINE_DIR
  else process.env.LACODE_TIMELINE_DIR = previousTimelineDir
})

test("timelineFile validates sessionID", () => {
  assert.throws(() => tl.timelineFile("a/b"))
  assert.ok(tl.timelineFile("abc_1").endsWith("abc_1.jsonl"))
})

test("buildExcerpt cursor found", () => {
  const msgs = [
    { info: { id: "m1", role: "user", time: { created: 1 }, model: { providerID: "p", modelID: "m" } }, parts: [{ type: "text", text: "hello" }] },
    { info: { id: "m2", role: "assistant", time: { created: 2 } }, parts: [{ type: "text", text: "hi there" }, { type: "tool", tool: "read", state: { status: "done", input: { filePath: "/a" } } }] },
    { info: { id: "m3", role: "user", time: { created: 3 } }, parts: [{ type: "text", text: "next q", synthetic: false, ignored: false }] },
  ]
  const r = tl.buildExcerpt(msgs, { messageID: "m1" })
  assert.equal(r.count, 2)
  assert.match(r.text, /\[assistant\] hi there/)
  assert.match(r.text, /\[tool\] read \(done\) \/a/)
  assert.match(r.text, /\[user\] next q/)
  assert.deepEqual(r.next, { messageID: "m3", time: 3 })
  assert.deepEqual(r.model, { providerID: "p", modelID: "m" })
})

test("buildExcerpt cursor not found time fallback", () => {
  const msgs = [
    { info: { id: "a", role: "user", time: { created: 10 } }, parts: [{ type: "text", text: "old" }] },
    { info: { id: "b", role: "user", time: { created: 20 } }, parts: [{ type: "text", text: "new" }] },
  ]
  const r = tl.buildExcerpt(msgs, { messageID: "missing", time: 10 })
  assert.equal(r.count, 1)
  assert.match(r.text, /new/)
  assert.equal(r.next.messageID, "b")
})

test("buildExcerpt budget truncation", () => {
  const big = "x".repeat(10000)
  const msgs = [
    { info: { id: "a", role: "user", time: { created: 1 } }, parts: [{ type: "text", text: big }] },
    { info: { id: "b", role: "user", time: { created: 2 } }, parts: [{ type: "text", text: "second" }] },
  ]
  const r = tl.buildExcerpt(msgs, undefined, 100)
  assert.equal(r.count, 1)
  assert.ok(r.text.length <= 100)
  assert.ok(r.next)
})

test("parseBullets basic", () => {
  assert.deepEqual(tl.parseBullets("- A\n* B\n1. C\nplain prose\n"), ["A", "B", "C"])
})

test("parseBullets long/dup/prose-only", () => {
  const kept = "x".repeat(250)
  const dropped = "x".repeat(400)
  assert.deepEqual(tl.parseBullets(`- A\n- a\n- ${kept}\n- ${dropped}\njust prose\n`), ["A", kept])
  assert.deepEqual(tl.parseBullets("just prose\nno bullets"), [])
})

test("salvageBullets drops preamble and recovers bullets", () => {
  assert.deepEqual(tl.salvageBullets("Here are the entries:\nConfig: silenced warnings\n- Pool: added routing\n"), ["Config: silenced warnings", "Pool: added routing"])
})

test("salvageBullets strips markers without following space", () => {
  assert.deepEqual(tl.salvageBullets("-A\n*B\n1.C\n"), ["A", "B", "C"])
})

test("salvageBullets recovers fenced content", () => {
  assert.deepEqual(tl.salvageBullets("```\n- A\n- B\n```\n"), ["A", "B"])
})

test("salvageBullets case-insensitive dedupe", () => {
  assert.deepEqual(tl.salvageBullets("- A\n- a\n- B\n"), ["A", "B"])
})

test("salvageBullets drops markdown heading", () => {
  assert.deepEqual(tl.salvageBullets("# Title\n- A\n"), ["A"])
})

test("appendEntries/readEntries/dedupe/removeEntries round trip", () => {
  const sid = "sess1"
  assert.equal(tl.appendEntries(sid, ["hello", "world", ""], 1000), 2)
  assert.equal(tl.appendEntries(sid, ["HELLO", "new"], 2000), 1)
  const entries = tl.readEntries(sid)
  assert.equal(entries.length, 3)
  assert.equal(entries[0].text, "hello")
  tl.removeEntries(sid)
  assert.equal(tl.appendEntries(sid, ["one"], 3000, { messageID: "m1", time: 10 }), 1)
  assert.deepEqual(tl.readEntries(sid)[0].through, { messageID: "m1", time: 10 })
  tl.removeEntries(sid)
  assert.deepEqual(tl.readEntries(sid), [])
})

test("buildExcerpt tool result", () => {
  const msgs = [
    { info: { id: "t1", role: "assistant", time: { created: 1 } }, parts: [{ type: "tool", tool: "bash", state: { status: "completed", input: { command: "npm test" }, output: "ok 588 tests" } }] },
  ]
  const r = tl.buildExcerpt(msgs)
  assert.match(r.text, /bash/)
  assert.match(r.text, /npm test/)
  assert.match(r.text, /ok 588 tests/)
})

test("appendEntries truncates to 320", () => {
  const sid = "sess_trunc"
  const long = "y".repeat(400)
  assert.equal(tl.appendEntries(sid, [long], 1000), 1)
  const entries = tl.readEntries(sid)
  assert.equal(entries.length, 1)
  assert.equal(entries[0].text.length, 320)
  tl.removeEntries(sid)
})

test("isInternalTitle", () => {
  assert.equal(tl.isInternalTitle("context (auto) foo"), true)
  assert.equal(tl.isInternalTitle("timeline (auto)"), true)
  assert.equal(tl.isInternalTitle("pool probe"), true)
  assert.equal(tl.isInternalTitle("normal"), false)
  assert.equal(tl.isInternalTitle(undefined), false)
})

test("appendEntriesAt/readEntriesAt round trip", () => {
  const file = join(dir, "at-roundtrip.jsonl")
  assert.equal(tl.appendEntriesAt(file, ["hello", "world", ""], 1000), 2)
  assert.equal(tl.appendEntriesAt(file, ["HELLO", "new"], 2000), 1)
  const entries = tl.readEntriesAt(file)
  assert.equal(entries.length, 3)
  assert.equal(entries[0].text, "hello")
  assert.equal(tl.appendEntriesAt(file, ["one"], 3000, { messageID: "m1", time: 10 }), 1)
  const last = tl.readEntriesAt(file)
  assert.deepEqual(last[last.length - 1].through, { messageID: "m1", time: 10 })
  assert.deepEqual(tl.readEntriesAt(join(dir, "missing.jsonl")), [])
  assert.deepEqual(tl.readEntriesAt(file, 0), [])
})

test("appendTimelineEntries preserves id and parent on read", () => {
  const sid = "sess_obj_fields"
  assert.equal(tl.appendTimelineEntries(sid, [
    { text: "with id", id: "e1" },
    { text: "with parent", parent: "p1" },
  ], 1000), 2)
  const entries = tl.readEntries(sid)
  assert.equal(entries.length, 2)
  assert.equal(entries[0].id, "e1")
  assert.equal(entries[0].parent, undefined)
  assert.equal(entries[1].parent, "p1")
  assert.equal(entries[1].id, undefined)
  tl.removeEntries(sid)
})

test("appendTimelineEntriesAt dedups by (parent, text)", () => {
  const file = join(dir, "obj-dedup.jsonl")
  assert.equal(tl.appendTimelineEntriesAt(file, [
    { text: "same", parent: "A" },
    { text: "same", parent: "B" },
  ], 1000), 2)
  assert.equal(tl.appendTimelineEntriesAt(file, [
    { text: "SAME", parent: "A" },
  ], 2000), 0)
  const entries = tl.readEntriesAt(file)
  assert.equal(entries.length, 2)
  assert.deepEqual(entries.map((e) => e.parent), ["A", "B"])
})

test("appendTimelineEntriesAt keeps a legacy entry and a same-label primary in one batch", () => {
  const file = join(dir, "obj-legacy-primary-dedup.jsonl")
  assert.equal(tl.appendTimelineEntriesAt(file, [
    { text: "money precision" },
    { text: "money precision", id: "p1" },
  ], 1000), 2)
  assert.deepEqual(tl.readEntriesAt(file), [
    { ts: 1000, text: "money precision" },
    { ts: 1000, text: "money precision", id: "p1" },
  ])
})

test("appendTimelineEntries stamps through on every entry in a batch", () => {
  const sid = "sess_obj_through"
  const through = { messageID: "m1", time: 10 }
  assert.equal(tl.appendTimelineEntries(sid, [
    { text: "one" },
    { text: "two" },
    { text: "three" },
  ], 1000, through), 3)
  const entries = tl.readEntries(sid)
  assert.equal(entries.length, 3)
  for (const e of entries) assert.deepEqual(e.through, through)
  tl.removeEntries(sid)
})

test("appendEntries writes real newlines between entries", () => {
  const file = join(dir, "newlines.jsonl")
  assert.equal(tl.appendEntriesAt(file, ["first entry", "second entry"], 1000), 2)
  const raw = readFileSync(file, "utf8")
  assert.equal(raw.split("\n").filter(Boolean).length, 2)
  assert.ok(raw.includes("}\n{"), "expected a real newline between JSON objects")
  assert.ok(!raw.includes("}\\n{"), "must not contain a literal backslash-n")
})

test("buildExcerpt skips reprocess command turn", () => {
  const msgs = [
    { info: { id: "u1", role: "user", time: { created: 1 } }, parts: [{ type: "text", text: "timeline_reprocess please" }] },
    { info: { id: "a1", role: "assistant", time: { created: 2 } }, parts: [{ type: "tool", tool: "timeline_reprocess", state: { status: "done", input: {} } }] },
    { info: { id: "u2", role: "user", time: { created: 3 } }, parts: [{ type: "text", text: "normal question" }] },
    { info: { id: "a2", role: "assistant", time: { created: 4 } }, parts: [{ type: "text", text: "normal answer" }] },
  ]
  const r = tl.buildExcerpt(msgs)
  assert.doesNotMatch(r.text, /timeline_reprocess/)
  assert.match(r.text, /normal question/)
  assert.match(r.text, /normal answer/)
})
test("parseBullets strips markdown noise", () => {
  assert.deepEqual(tl.parseBullets("- **Pool:** added `bucket` routing\n"), ["Pool: added bucket routing"])
})

test("timelineStateFile validates sessionID and path", () => {
  assert.throws(() => tl.timelineStateFile("a/b"))
  assert.ok(tl.timelineStateFile("abc_1").endsWith("abc_1.state.json"))
})

test("timeline state write/read round trip preserves fields and version", () => {
  const sid = "state_roundtrip"
  const state = {
    version: 99,
    cursor: { messageID: "m9", time: 123 },
    failures: 4,
    pending: true,
    nextAttemptAt: 456,
    updatedAt: 789,
  }
  tl.writeTimelineState(sid, state)
  assert.deepEqual(tl.readTimelineState(sid), {
    version: tl.TIMELINE_STATE_VERSION,
    cursor: { messageID: "m9", time: 123 },
    failures: 4,
    pending: true,
    nextAttemptAt: 456,
    updatedAt: 789,
  })
  tl.removeTimelineState(sid)
})

test("timeline state missing and malformed JSON return undefined", () => {
  assert.equal(tl.readTimelineState("state_missing"), undefined)
  const bad = "state_malformed"
  writeFileSync(tl.timelineStateFile(bad), "{not json")
  assert.equal(tl.readTimelineState(bad), undefined)
  tl.removeTimelineState(bad)
})

test("timeline state normalizes invalid values", () => {
  const sid = "state_normalize"
  tl.writeTimelineState(sid, {
    version: 0,
    cursor: { messageID: "", time: Infinity },
    failures: -3,
    pending: "yes",
    nextAttemptAt: 0,
    updatedAt: NaN,
  })
  const first = tl.readTimelineState(sid)
  assert.ok(first)
  assert.equal(first.version, tl.TIMELINE_STATE_VERSION)
  assert.equal(first.cursor, undefined)
  assert.equal(first.failures, 0)
  assert.equal(first.pending, false)
  assert.equal(first.nextAttemptAt, undefined)
  assert.equal(typeof first.updatedAt, "number")
  assert.ok(Number.isFinite(first.updatedAt))

  tl.writeTimelineState(sid, {
    version: 1,
    failures: NaN,
    pending: false,
    nextAttemptAt: -5,
    updatedAt: 1,
  })
  const second = tl.readTimelineState(sid)
  assert.equal(second.failures, 0)
  assert.equal(second.nextAttemptAt, undefined)
  tl.removeTimelineState(sid)
})

test("removeTimelineState deletes the file", () => {
  const sid = "state_remove"
  tl.writeTimelineState(sid, { version: 1, failures: 0, pending: false, updatedAt: 1 })
  assert.ok(tl.readTimelineState(sid))
  tl.removeTimelineState(sid)
  assert.equal(tl.readTimelineState(sid), undefined)
})

test("listTimelineStates finds only valid state files", () => {
  const sidA = "state_list_a"
  const sidB = "state_list_b"
  const bad = "state_list_bad"
  tl.writeTimelineState(sidA, { version: 1, failures: 1, pending: true, updatedAt: 1 })
  tl.writeTimelineState(sidB, { version: 1, failures: 0, pending: false, updatedAt: 2, cursor: { messageID: "m" } })
  tl.appendEntries("state_list_timeline", ["not state"], 1)
  writeFileSync(join(dir, bad + ".state.json"), "{broken")
  writeFileSync(join(dir, "bad name.state.json"), JSON.stringify({ version: 1, failures: 0, pending: false, updatedAt: 1 }))

  const listed = tl.listTimelineStates().filter((x) => x.sessionID.startsWith("state_list_"))
  const ids = listed.map((x) => x.sessionID).sort()
  assert.deepEqual(ids, [sidA, sidB])
  assert.equal(listed.find((x) => x.sessionID === sidA).state.pending, true)

  tl.removeTimelineState(sidA)
  tl.removeTimelineState(sidB)
  tl.removeEntries("state_list_timeline")
  rmSync(join(dir, bad + ".state.json"), { force: true })
  rmSync(join(dir, "bad name.state.json"), { force: true })
})

test("writeTimelineState leaves no temp file behind on success", () => {
  const sid = "state_tmp"
  tl.writeTimelineState(sid, { version: 1, failures: 0, pending: false, updatedAt: 1 })
  const temps = readdirSync(dir).filter((n) => n.includes(sid) && n.includes(".tmp"))
  assert.deepEqual(temps, [])
  tl.removeTimelineState(sid)
})

test("isSideTool classification", () => {
  assert.equal(tl.isSideTool("timeline_reprocess"), true)
  assert.equal(tl.isSideTool("pool_status"), true)
  assert.equal(tl.isSideTool("pool_recheck"), true)
  assert.equal(tl.isSideTool("task", { subagent_type: "context" }), true)
  assert.equal(tl.isSideTool("task", { subagent_type: "explore" }), false)
  assert.equal(tl.isSideTool("task"), false)
  assert.equal(tl.isSideTool("task", { description: "x" }), false)
  assert.equal(tl.isSideTool("bash", { command: "ls" }), false)
  assert.equal(tl.isSideTool("read", { filePath: "/a" }), false)
})

test("isSideMaintenanceTask marks an outside lacode project path", () => {
  const input = { prompt: "Work in Repo: /home/lawaty/Projects/lacode and fix the timeline" }
  assert.equal(tl.isSideMaintenanceTask(input, "/home/lawaty/Projects/fahemmacro/brain", false), true)
})

test("isSideMaintenanceTask marks config dirs and side tooling names", () => {
  assert.equal(tl.isSideMaintenanceTask({ prompt: "edit ~/.config/opencode/opencode.jsonc" }, "/home/lawaty/Projects/fahemmacro/brain", false), true)
  assert.equal(tl.isSideMaintenanceTask({ prompt: "check ~/.local/share/opencode/agent-pool" }, "/home/lawaty/Projects/fahemmacro/brain", false), true)
  assert.equal(tl.isSideMaintenanceTask({ description: "run timeline_reprocess now" }, "/home/lawaty/Projects/fahemmacro/brain", false), true)
  assert.equal(tl.isSideMaintenanceTask({ prompt: "pool_status please" }, "/home/lawaty/Projects/fahemmacro/brain", false), true)
  assert.equal(tl.isSideMaintenanceTask({ prompt: "pool_recheck" }, "/home/lawaty/Projects/fahemmacro/brain", false), true)
  assert.equal(tl.isSideMaintenanceTask({ prompt: "ask the cartographer" }, "/home/lawaty/Projects/fahemmacro/brain", false), true)
})

test("isSideMaintenanceTask is false when the project owns tooling", () => {
  const input = { prompt: "Work in Repo: /home/lawaty/Projects/lacode and fix the timeline" }
  assert.equal(tl.isSideMaintenanceTask(input, "/home/lawaty/Projects/fahemmacro/brain", true), false)
})

test("isSideMaintenanceTask ignores normal relative project paths", () => {
  assert.equal(
    tl.isSideMaintenanceTask({ prompt: "edit src/lib/foo.ts, write tmp/out.txt, read .opencode/context/conventions.md" }, "/home/lawaty/Projects/fahemmacro/brain", false),
    false,
  )
})

test("isSideMaintenanceTask ignores an absolute path under the root", () => {
  assert.equal(
    tl.isSideMaintenanceTask({ prompt: "read /home/lawaty/Projects/fahemmacro/brain/src/lib/timeline.ts" }, "/home/lawaty/Projects/fahemmacro/brain", false),
    false,
  )
})

test("isSideMaintenanceTask ignores an outside path not under /Projects/", () => {
  assert.equal(
    tl.isSideMaintenanceTask({ prompt: "run /usr/lib/foo/bar" }, "/home/lawaty/Projects/fahemmacro/brain", false),
    false,
  )
  assert.equal(
    tl.isSideMaintenanceTask({ prompt: "run /home/lawaty/Downloads/tool" }, "/home/lawaty/Projects/fahemmacro/brain", false),
    false,
  )
})

test("buildExcerpt omits a tool part with side true", () => {
  const msgs = [
    {
      info: { id: "a1", role: "assistant", time: { created: 1 } },
      parts: [
        { type: "tool", tool: "task", side: true, state: { status: "completed", input: { description: "lacode side work" }, output: "side done" } },
        { type: "tool", tool: "bash", state: { status: "completed", input: { command: "ls" }, output: "files" } },
      ],
    },
  ]
  const r = tl.buildExcerpt(msgs)
  assert.doesNotMatch(r.text, /lacode side work/)
  assert.doesNotMatch(r.text, /side done/)
  assert.match(r.text, /\[tool\] bash \(completed\) ls -> files/)
})

test("buildExcerpt omits an assistant text part marked side while keeping a normal assistant text part", () => {
  const msgs = [
    {
      info: { id: "a1", role: "assistant", time: { created: 1 } },
      parts: [
        { type: "text", text: "pool_recheck maintenance note", side: true },
        { type: "text", text: "normal answer" },
      ],
    },
  ]
  const r = tl.buildExcerpt(msgs)
  assert.doesNotMatch(r.text, /pool_recheck maintenance note/)
  assert.match(r.text, /\[assistant\] normal answer/)
})

test("taskChildSessionId from metadata and output fallback", () => {
  assert.equal(
    tl.taskChildSessionId({ type: "tool", tool: "task", state: { metadata: { sessionId: "ses_abc123" }, output: '<task id="other">' } }),
    "ses_abc123",
  )
  assert.equal(
    tl.taskChildSessionId({ type: "tool", tool: "task", state: { output: '<task id="task-1_2.3" state="completed">\nhello' } }),
    "task-1_2.3",
  )
  assert.equal(
    tl.taskChildSessionId({ type: "tool", tool: "task", state: { output: "child ses_XYZ789 done" } }),
    "ses_XYZ789",
  )
  assert.equal(tl.taskChildSessionId({ type: "tool", tool: "task", state: { output: "no id here" } }), undefined)
  assert.equal(tl.taskChildSessionId({ type: "tool", tool: "task", state: {} }), undefined)
  assert.equal(
    tl.taskChildSessionId({ type: "tool", tool: "task", state: { metadata: { sessionId: "" }, output: '<task id="fallback1">' } }),
    "fallback1",
  )
})

test("buildExcerpt omits side tools", () => {
  const msgs = [
    {
      info: { id: "a1", role: "assistant", time: { created: 1 } },
      parts: [
        { type: "tool", tool: "pool_status", state: { status: "completed", input: {}, output: "pool ok" } },
        { type: "tool", tool: "pool_recheck", state: { status: "completed", input: {}, output: "rechecked" } },
        {
          type: "tool",
          tool: "task",
          state: { status: "completed", input: { subagent_type: "context", description: "cartographer" }, output: "map done" },
        },
        { type: "tool", tool: "bash", state: { status: "completed", input: { command: "ls" }, output: "files" } },
      ],
    },
  ]
  const r = tl.buildExcerpt(msgs)
  assert.doesNotMatch(r.text, /pool_status/)
  assert.doesNotMatch(r.text, /pool_recheck/)
  assert.doesNotMatch(r.text, /cartographer/)
  assert.doesNotMatch(r.text, /map done/)
  assert.match(r.text, /\[tool\] bash \(completed\) ls -> files/)
})

test("buildExcerpt renders childTitle and childOutcome for a task part", () => {
  const msgs = [
    {
      info: { id: "a1", role: "assistant", time: { created: 1 } },
      parts: [
        {
          type: "tool",
          tool: "task",
          childTitle: "Investigate timeline filtering",
          childOutcome: "Found the summarizer path",
          state: {
            status: "completed",
            input: { description: "Investigate timeline filtering", subagent_type: "explore" },
            output: '<task id="ses_child1" state="completed">\nfirst line',
          },
        },
      ],
    },
  ]
  const r = tl.buildExcerpt(msgs)
  assert.match(r.text, /\[tool\] task \(completed\) -> Investigate timeline filtering: Found the summarizer path/)
  assert.doesNotMatch(r.text, /<task id=/)
  assert.equal(r.text.split("Investigate timeline filtering").length - 1, 1)
})

test("buildExcerpt keeps input when childTitle does not repeat description", () => {
  const msgs = [
    {
      info: { id: "a1", role: "assistant", time: { created: 1 } },
      parts: [
        {
          type: "tool",
          tool: "task",
          childTitle: "Child summary",
          state: {
            status: "completed",
            input: { description: "Explore code", subagent_type: "explore" },
            output: '<task id="ses_child2" state="completed">\nfirst line',
          },
        },
      ],
    },
  ]
  const r = tl.buildExcerpt(msgs)
  assert.match(r.text, /\[tool\] task \(completed\) Explore code -> Child summary/)
  assert.doesNotMatch(r.text, /<task id=/)
})

test("normalizeTimelineLabel canonicalizes case, whitespace, and trailing punctuation", () => {
  assert.equal(tl.normalizeTimelineLabel("  Money   PRECISION:  "), "money precision")
  assert.equal(tl.normalizeTimelineLabel("Pricing view.;:"), "pricing view")
})

test("nextPrimaryId accepts entry and open-primary shapes", () => {
  assert.equal(tl.nextPrimaryId([]), "p1")
  assert.equal(tl.nextPrimaryId([{ ts: 1, text: "old", id: "p3" }, { id: "p12" }, {}]), "p13")
  assert.equal(tl.nextPrimaryId([{ id: "p3", label: "old", lastActive: 1 }]), "p4")
})

test("openPrimariesFrom ignores legacy entries and applies detail activity", () => {
  const entries = [
    { ts: 1, text: "money", id: "p1" },
    { ts: 2, text: "legacy" },
    { ts: 3, text: "pricing", id: "p2" },
    { ts: 10, text: "money detail", parent: "p1" },
    { ts: 4, text: "pricing detail", parent: "p2" },
    { ts: 20, text: "unknown detail", parent: "missing" },
  ]
  assert.deepEqual(tl.openPrimariesFrom(entries), [
    { id: "p1", label: "money", lastActive: 10 },
    { id: "p2", label: "pricing", lastActive: 4 },
  ])
})

test("cleanBulletLine preserves parseBullets cleaning and length rules", () => {
  assert.equal(tl.cleanBulletLine(" - **Pool:** added `bucket` routing "), "Pool: added bucket routing")
  assert.equal(tl.cleanBulletLine("1. \u001b[31mRed\u001b[0m"), "Red")
  assert.equal(tl.cleanBulletLine("- ** **"), null)
  assert.equal(tl.cleanBulletLine("-A"), null)
  assert.equal(tl.cleanBulletLine("```\n- fenced"), null)
  const kept = "x".repeat(318)
  assert.equal(tl.cleanBulletLine("- " + kept), kept)
  assert.equal(tl.cleanBulletLine("- " + kept + "x"), null)
})

test("parseTimelineOutput happy path", () => {
  const result = tl.parseTimelineOutput(
    "PRIMARY money precision\n- Unified all money precision.\nPRIMARY pricing view\n- Reworked the pricing view.",
    6,
    [],
  )
  assert.deepEqual(result, {
    entries: [
      { text: "money precision", id: "p1" },
      { text: "Unified all money precision.", parent: "p1" },
      { text: "pricing view", id: "p2" },
      { text: "Reworked the pricing view.", parent: "p2" },
    ],
    salvaged: false,
    sawPrimary: true,
  })
})

test("parseTimelineOutput repeat label attaches without a new primary", () => {
  const result = tl.parseTimelineOutput(
    "PRIMARY money precision\n- New detail.",
    6,
    [{ id: "p1", label: "Money precision", lastActive: 5 }],
  )
  assert.deepEqual(result, {
    entries: [{ text: "New detail.", parent: "p1" }],
    salvaged: false,
    sawPrimary: true,
  })
})

test("parseTimelineOutput matches normalized labels", () => {
  const result = tl.parseTimelineOutput(
    "PRIMARY money precision\n- One.\nPRIMARY   MONEY \t PRECISION:\n- Two.\nPRIMARY Money Precision.;\n- Three.",
    6,
    [{ id: "p1", label: "Money precision", lastActive: 5 }],
  )
  assert.deepEqual(result, {
    entries: [
      { text: "One.", parent: "p1" },
      { text: "Two.", parent: "p1" },
      { text: "Three.", parent: "p1" },
    ],
    salvaged: false,
    sawPrimary: true,
  })
})

test("parseTimelineOutput seeds new ids from open primaries", () => {
  const result = tl.parseTimelineOutput(
    "PRIMARY fresh\n- New detail.",
    6,
    [{ id: "p3", label: "old", lastActive: 1 }],
  )
  assert.deepEqual(result, {
    entries: [
      { text: "fresh", id: "p4" },
      { text: "New detail.", parent: "p4" },
    ],
    salvaged: false,
    sawPrimary: true,
  })
})

test("parseTimelineOutput attaches an orphan to the most recently active primary", () => {
  const result = tl.parseTimelineOutput(
    "- Orphan.\nPRIMARY older\n- Known.",
    6,
    [
      { id: "p1", label: "older", lastActive: 5 },
      { id: "p2", label: "newer", lastActive: 9 },
    ],
  )
  assert.deepEqual(result, {
    entries: [
      { text: "Orphan.", parent: "p2" },
      { text: "Known.", parent: "p1" },
    ],
    salvaged: false,
    sawPrimary: true,
  })
})

test("parseTimelineOutput promotes the first orphan when no primary is open", () => {
  const result = tl.parseTimelineOutput(
    "- First orphan.\n- Second orphan.\nPRIMARY explicit\n- Explicit detail.",
    6,
    [],
  )
  assert.deepEqual(result, {
    entries: [
      { text: "First orphan.", id: "p1" },
      { text: "Second orphan.", parent: "p1" },
      { text: "explicit", id: "p2" },
      { text: "Explicit detail.", parent: "p2" },
    ],
    salvaged: false,
    sawPrimary: true,
  })
})

test("parseTimelineOutput drops a primary with no details", () => {
  const result = tl.parseTimelineOutput("PRIMARY lonely\nPRIMARY money precision\n- x", 6, [])
  assert.equal(result.salvaged, false)
  assert.equal(result.entries.some((entry) => entry.text === "lonely"), false)
  assert.deepEqual(result.entries.map((entry) => entry.text), ["money precision", "x"])
  assert.equal(result.entries[1].parent, result.entries[0].id)
})

test("parseTimelineOutput salvages bullets as legacy entries", () => {
  const result = tl.parseTimelineOutput("- **First.**\n* Second\nplain prose", 6, [])
  assert.deepEqual(result, {
    entries: [{ text: "First." }, { text: "Second" }],
    salvaged: true,
    sawPrimary: false,
  })
  for (const entry of result.entries) {
    assert.equal("id" in entry, false)
    assert.equal("parent" in entry, false)
  }
  assert.deepEqual(tl.parseTimelineOutput("plain prose", 6, []), { entries: [], salvaged: false, sawPrimary: false })
})

test("parseTimelineOutput caps total details", () => {
  const result = tl.parseTimelineOutput("PRIMARY money\n- one\n- two\n- three", 2, [])
  assert.deepEqual(result, {
    entries: [
      { text: "money", id: "p1" },
      { text: "one", parent: "p1" },
      { text: "two", parent: "p1" },
    ],
    salvaged: false,
    sawPrimary: true,
  })
})

test("parseTimelineOutput dedups details by parent and lowercased text", () => {
  const result = tl.parseTimelineOutput(
    "PRIMARY money\n- Same.\n- SAME.\nPRIMARY pricing\n- Same.",
    6,
    [],
  )
  assert.deepEqual(result, {
    entries: [
      { text: "money", id: "p1" },
      { text: "Same.", parent: "p1" },
      { text: "pricing", id: "p2" },
      { text: "Same.", parent: "p2" },
    ],
    salvaged: false,
    sawPrimary: true,
  })
})

test("parseTimelineOutput appends each primary before its first detail", () => {
  const result = tl.parseTimelineOutput(
    "PRIMARY money precision\n- Unified all money precision.\nPRIMARY pricing view\n- Reworked the pricing view.",
    6,
    [],
  )
  for (const id of ["p1", "p2"]) {
    const primaryIndex = result.entries.findIndex((entry) => entry.id === id)
    const detailIndex = result.entries.findIndex((entry) => entry.parent === id)
    assert.ok(primaryIndex >= 0)
    assert.ok(detailIndex > primaryIndex)
  }
})

test("readEntriesAt skips blank lines between valid entries", () => {
  const file = join(dir, "resilience-blank.jsonl")
  writeFileSync(file, '{"ts":1,"text":"a"}\n\n{"ts":2,"text":"b"}\n')
  assert.deepEqual(tl.readEntriesAt(file), [
    { ts: 1, text: "a" },
    { ts: 2, text: "b" },
  ])
})

test("readEntriesAt skips whitespace-only lines", () => {
  const file = join(dir, "resilience-whitespace.jsonl")
  writeFileSync(file, '{"ts":1,"text":"a"}\n \t \n{"ts":2,"text":"b"}\n')
  assert.deepEqual(tl.readEntriesAt(file), [
    { ts: 1, text: "a" },
    { ts: 2, text: "b" },
  ])
})

test("readEntriesAt skips malformed JSON lines", () => {
  const file = join(dir, "resilience-malformed.jsonl")
  writeFileSync(file, '{"ts":1,"text":"a"}\n{bad\n{"ts":2,"text":"b"}\n')
  assert.deepEqual(tl.readEntriesAt(file), [
    { ts: 1, text: "a" },
    { ts: 2, text: "b" },
  ])
})

test("readEntriesAt skips non-object JSON lines", () => {
  const file = join(dir, "resilience-nonobject.jsonl")
  writeFileSync(file, '{"ts":1,"text":"a"}\nnull\n42\n{"ts":2,"text":"b"}\n')
  assert.deepEqual(tl.readEntriesAt(file), [
    { ts: 1, text: "a" },
    { ts: 2, text: "b" },
  ])
})

test("readEntriesAt skips lines missing text", () => {
  const file = join(dir, "resilience-missing-text.jsonl")
  writeFileSync(file, '{"ts":1,"text":"a"}\n{"ts":1}\n{"ts":2,"text":"b"}\n')
  assert.deepEqual(tl.readEntriesAt(file), [
    { ts: 1, text: "a" },
    { ts: 2, text: "b" },
  ])
})

test("readEntriesAt skips lines where text is not a string", () => {
  const file = join(dir, "resilience-text-type.jsonl")
  writeFileSync(file, '{"ts":1,"text":"a"}\n{"ts":1,"text":42}\n{"ts":2,"text":"b"}\n')
  assert.deepEqual(tl.readEntriesAt(file), [
    { ts: 1, text: "a" },
    { ts: 2, text: "b" },
  ])
})

test("readEntriesAt skips lines missing ts", () => {
  const file = join(dir, "resilience-missing-ts.jsonl")
  writeFileSync(file, '{"ts":1,"text":"a"}\n{"text":"x"}\n{"ts":2,"text":"b"}\n')
  assert.deepEqual(tl.readEntriesAt(file), [
    { ts: 1, text: "a" },
    { ts: 2, text: "b" },
  ])
})

test("readEntriesAt parses final line without trailing newline", () => {
  const file = join(dir, "resilience-no-final-nl.jsonl")
  writeFileSync(file, '{"ts":1,"text":"a"}\n{"ts":2,"text":"b"}')
  assert.deepEqual(tl.readEntriesAt(file), [
    { ts: 1, text: "a" },
    { ts: 2, text: "b" },
  ])
})

test("appendTimelineEntriesAt truncates object text to 320 chars", () => {
  const file = join(dir, "obj-trunc-320.jsonl")
  const long = "x".repeat(400)
  assert.equal(tl.appendTimelineEntriesAt(file, [{ text: long }], 1000), 1)
  const entries = tl.readEntriesAt(file)
  assert.equal(entries.length, 1)
  assert.equal(entries[0].text.length, 320)
  assert.equal(entries[0].text, "x".repeat(320))
})

test("appendTimelineEntriesAt dedups identical entries within one batch", () => {
  const file = join(dir, "obj-batch-dedup.jsonl")
  assert.equal(tl.appendTimelineEntriesAt(file, [
    { text: "same", parent: "p1" },
    { text: "same", parent: "p1" },
  ], 1000), 1)
  const entries = tl.readEntriesAt(file)
  assert.deepEqual(entries, [{ ts: 1000, text: "same", parent: "p1" }])
})

test("appendTimelineEntriesAt keeps same text with different id/parent keys in one batch", () => {
  const file = join(dir, "obj-key-distinct.jsonl")
  assert.equal(tl.appendTimelineEntriesAt(file, [
    { text: "same", id: "p1" },
    { text: "same", parent: "p2" },
  ], 1000), 2)
  assert.deepEqual(tl.readEntriesAt(file), [
    { ts: 1000, text: "same", id: "p1" },
    { ts: 1000, text: "same", parent: "p2" },
  ])
})

test("normalizeTimelineLabel handles tabs, newlines, unicode, and empty input", () => {
  assert.equal(tl.normalizeTimelineLabel("a\tb"), "a b")
  assert.equal(tl.normalizeTimelineLabel("a\nb"), "a b")
  assert.equal(tl.normalizeTimelineLabel("  Café  "), "café")
  assert.equal(tl.normalizeTimelineLabel(""), "")
  assert.equal(tl.normalizeTimelineLabel("   "), "")
})

test("parseTimelineOutput ignores fenced code block markers but parses bullet inside fence", () => {
  const result = tl.parseTimelineOutput("```\n- inside\n```", 6, [])
  assert.deepEqual(result, { entries: [{ text: "inside" }], salvaged: true, sawPrimary: false })
})

test("parseTimelineOutput accepts numbered list markers 1. and 2)", () => {
  const result = tl.parseTimelineOutput("PRIMARY p\n1. one\n2) two", 6, [])
  assert.deepEqual(result, {
    entries: [
      { text: "p", id: "p1" },
      { text: "one", parent: "p1" },
      { text: "two", parent: "p1" },
    ],
    salvaged: false,
    sawPrimary: true,
  })
})

test("parseTimelineOutput accepts * and • bullet forms", () => {
  const result = tl.parseTimelineOutput("PRIMARY p\n* a\n• b", 6, [])
  assert.deepEqual(result, {
    entries: [
      { text: "p", id: "p1" },
      { text: "a", parent: "p1" },
      { text: "b", parent: "p1" },
    ],
    salvaged: false,
    sawPrimary: true,
  })
})

test("parseTimelineOutput treats PRIMARY with no label as non-primary and salvages bullets", () => {
  const result = tl.parseTimelineOutput("PRIMARY\n- x", 6, [])
  assert.deepEqual(result, { entries: [{ text: "x" }], salvaged: true, sawPrimary: true })
})

test("parseTimelineOutput accepts a label over 6 words verbatim", () => {
  const result = tl.parseTimelineOutput("PRIMARY a b c d e f g\n- x", 6, [])
  assert.deepEqual(result, {
    entries: [
      { text: "a b c d e f g", id: "p1" },
      { text: "x", parent: "p1" },
    ],
    salvaged: false,
    sawPrimary: true,
  })
})

test("parseTimelineOutput drops a detail over 320 chars", () => {
  const long = "x".repeat(321)
  const result = tl.parseTimelineOutput(`PRIMARY p\n- ${long}`, 6, [])
  assert.deepEqual(result, { entries: [], salvaged: false, sawPrimary: true })
})

test("parseTimelineOutput salvages multiple orphan bullets when no primary is open", () => {
  const result = tl.parseTimelineOutput("- a\n- b", 6, [])
  assert.deepEqual(result, { entries: [{ text: "a" }, { text: "b" }], salvaged: true, sawPrimary: false })
})

test("parseTimelineOutput returns empty unsalvaged result for empty input", () => {
  assert.deepEqual(tl.parseTimelineOutput("", 6, []), { entries: [], salvaged: false, sawPrimary: false })
})

test("parseTimelineOutput trims trailing spaces from PRIMARY label", () => {
  const result = tl.parseTimelineOutput("PRIMARY money   \n- x", 6, [])
  assert.deepEqual(result, {
    entries: [
      { text: "money", id: "p1" },
      { text: "x", parent: "p1" },
    ],
    salvaged: false,
    sawPrimary: true,
  })
})

test("parseTimelineOutput primary-only cases", () => {
  assert.deepEqual(tl.parseTimelineOutput("PRIMARY money precision", 6, []), { entries: [], salvaged: false, sawPrimary: true })
  assert.deepEqual(tl.parseTimelineOutput("PRIMARY", 6, []), { entries: [], salvaged: false, sawPrimary: true })
  assert.deepEqual(tl.parseTimelineOutput("PRIMARY money precision\\nPRIMARY money precision", 6, []), { entries: [], salvaged: false, sawPrimary: true })
})

test("nextPrimaryId ignores malformed ids and handles duplicates", () => {
  assert.equal(tl.nextPrimaryId([
    { id: "p" },
    { id: "p0" },
    { id: "p-1" },
    { id: "abc" },
    { id: "p2" },
    { id: "p2" },
  ]), "p3")
})
