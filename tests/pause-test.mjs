import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import assert from "node:assert/strict"

import {
  appendPause,
  summarizeMessages,
  writeHandoff,
  extractTaskHandle,
  findPause,
  formatHandoffDocument,
  formatPauseReceipt,
  listPauses,
  markResumed,
  pauseLedgerPath,
} from "../src/lib/pause.ts"

// Redirect the ledger out of the developer's real home dir for the whole suite.
const TMP_DIR = mkdtempSync(join(tmpdir(), "lacode-pause-test-"))
process.env.LACODE_PAUSE_DIR = TMP_DIR

const baseRecord = {
  parentSessionID: "parent-1",
  callID: "call-1",
  cause: "user-esc",
  interruptedAt: 1000,
}

test("pauseLedgerPath points at the override dir", () => {
  assert.equal(pauseLedgerPath(), join(TMP_DIR, "pauses.jsonl"))
})

test("append/list/find/markResumed round-trip", () => {
  appendPause({ ...baseRecord, taskID: "task-a", childSessionID: "ses_abc" })
  appendPause({ ...baseRecord, taskID: "task-b", childSessionID: "ses_def", interruptedAt: 2000 })

  const all = listPauses()
  assert.equal(all.length, 2)
  // newest-first
  assert.equal(all[0].taskID, "task-b")
  assert.equal(all[1].taskID, "task-a")

  const found = findPause("task-a")
  assert.ok(found)
  assert.equal(found.childSessionID, "ses_abc")
  assert.equal(findPause("nope"), undefined)

  assert.equal(markResumed("task-a", 5000), true)
  assert.equal(findPause("task-a")?.resumedAt, 5000)
  // idempotent: already resumed -> nothing changed
  assert.equal(markResumed("task-a", 6000), false)
  assert.equal(findPause("task-a")?.resumedAt, 5000)
  assert.equal(markResumed("missing"), false)
})

test("listPauses skips malformed lines", () => {
  const path = pauseLedgerPath()
  writeFileSync(path, '{"taskID":"t1","cause":"unknown","interruptedAt":1}\nnot json\n{"bad":1}\n{"taskID":"t2","cause":"reaper","interruptedAt":2}\n', "utf8")
  const records = listPauses()
  assert.equal(records.length, 2)
  assert.equal(records[0].taskID, "t2")
  assert.equal(records[1].taskID, "t1")
})

test("listPauses limit caps results", () => {
  const path = pauseLedgerPath()
  writeFileSync(
    path,
    ["t1", "t2", "t3"]
      .map((t, i) => JSON.stringify({ taskID: t, cause: "unknown", interruptedAt: i + 1, parentSessionID: "p", callID: "c" }))
      .join("\n") + "\n",
    "utf8",
  )
  assert.equal(listPauses(2).length, 2)
})

test("markResumed trims ledger to 200, dropping oldest", () => {
  const path = pauseLedgerPath()
  const rows = []
  for (let i = 0; i < 205; i++) {
    rows.push(JSON.stringify({ taskID: `t${i}`, cause: "unknown", interruptedAt: i, parentSessionID: "p", callID: "c" }))
  }
  writeFileSync(path, rows.join("\n") + "\n", "utf8")

  assert.equal(markResumed("t100", 9999), true)
  const kept = listPauses()
  assert.equal(kept.length, 200)
  // oldest (t0..t4) dropped; t5..t204 kept (200 records)
  assert.equal(kept.find((r) => r.taskID === "t0"), undefined)
  assert.equal(kept.find((r) => r.taskID === "t4"), undefined)
  assert.ok(kept.find((r) => r.taskID === "t5"))
  assert.ok(kept.find((r) => r.taskID === "t204"))
  // resumed flag survived the rewrite
  const resumed = kept.find((r) => r.taskID === "t100")
  assert.equal(resumed?.resumedAt, 9999)
})

test("appendPause trims ledger to 200 when exceeding keep limit", () => {
  const path = pauseLedgerPath()
  // Seed exactly 200 records.
  const rows = []
  for (let i = 0; i < 200; i++) {
    rows.push(JSON.stringify({ taskID: `seed-${i}`, cause: "unknown", interruptedAt: i, parentSessionID: "p", callID: "c" }))
  }
  writeFileSync(path, rows.join("\n") + "\n", "utf8")

  // Append 5 more; ledger should be trimmed to 200 newest.
  for (let i = 200; i < 205; i++) {
    appendPause({ taskID: `seed-${i}`, cause: "user-esc", interruptedAt: i, parentSessionID: "p", callID: "c" })
  }

  const kept = listPauses()
  assert.equal(kept.length, 200)
  // Oldest (seed-0..seed-4) should be gone; newest should remain.
  assert.equal(kept.find((r) => r.taskID === "seed-0"), undefined)
  assert.equal(kept.find((r) => r.taskID === "seed-4"), undefined)
  assert.ok(kept.find((r) => r.taskID === "seed-5"))
  assert.ok(kept.find((r) => r.taskID === "seed-204"))
  // Most recent is the last appended.
  assert.equal(kept[0].taskID, "seed-204")
})

test("listPauses on missing ledger returns []", () => {
  const saved = process.env.LACODE_PAUSE_DIR
  process.env.LACODE_PAUSE_DIR = mkdtempSync(join(tmpdir(), "lacode-pause-missing-"))
  assert.deepEqual(listPauses(), [])
  assert.equal(findPause("x"), undefined)
  assert.equal(markResumed("x"), false)
  process.env.LACODE_PAUSE_DIR = saved
})

test("extractTaskHandle: metadata sessionId", () => {
  const out = extractTaskHandle({ state: { metadata: { sessionId: "ses_meta" } } })
  assert.deepEqual(out, { childSessionID: "ses_meta" })
})

test("extractTaskHandle: output parses task id and ses", () => {
  const out = extractTaskHandle({
    state: { output: '<task id="task-1">hello</task> ses_xyz123' },
  })
  assert.deepEqual(out, { taskID: "task-1", childSessionID: "ses_xyz123" })
})

test("extractTaskHandle: output parses task id only", () => {
  const out = extractTaskHandle({ state: { output: 'task id="only-task"' } })
  assert.deepEqual(out, { taskID: "only-task" })
})

test("extractTaskHandle: output parses ses only", () => {
  const out = extractTaskHandle({ state: { output: "see ses_abc999 here" } })
  assert.deepEqual(out, { childSessionID: "ses_abc999" })
})

test("extractTaskHandle: input.task_id", () => {
  const out = extractTaskHandle({ state: { input: { task_id: "from-input" } } })
  assert.deepEqual(out, { taskID: "from-input" })
})

test("extractTaskHandle: metadata.taskId", () => {
  const out = extractTaskHandle({ state: { metadata: { taskId: "from-meta" } } })
  assert.deepEqual(out, { taskID: "from-meta" })
})

test("extractTaskHandle: input.sessionId when output is a string", () => {
  const out = extractTaskHandle({ state: { output: "text", input: { sessionId: "ses-input" } } })
  assert.deepEqual(out, { childSessionID: "ses-input" })
})

test("extractTaskHandle: fallback child session id", () => {
  const out = extractTaskHandle({}, "ses_fallback")
  assert.deepEqual(out, { childSessionID: "ses_fallback" })
})

test("extractTaskHandle: empty/garbage input returns {}", () => {
  assert.deepEqual(extractTaskHandle(undefined), {})
  assert.deepEqual(extractTaskHandle(null), {})
  assert.deepEqual(extractTaskHandle("garbage"), {})
  assert.deepEqual(extractTaskHandle({ state: "not an object" }), {})
  assert.deepEqual(extractTaskHandle({ state: { output: 42 } }), {})
  assert.deepEqual(extractTaskHandle({ state: { metadata: {} } }), {})
})

test("formatPauseReceipt: full record", () => {
  const receipt = formatPauseReceipt({
    taskID: "task-1",
    childSessionID: "ses_abc",
    parentSessionID: "p",
    callID: "c",
    cause: "user-esc",
    interruptedAt: 1,
  })
  assert.ok(receipt.includes("Interrupted (user-esc). Context preserved — child session ses_abc, task task-1."))
  assert.ok(receipt.includes("You own the next step"))
  assert.ok(receipt.includes('task_id="task-1"'))
  assert.ok(receipt.includes("resume this child"))
  assert.ok(!receipt.includes("Do not discard this state or restart from scratch."))
  assert.ok(!receipt.includes("undefined") && !receipt.includes("null"))
})

test("formatPauseReceipt: missing taskID (effective id is childSessionID)", () => {
  const receipt = formatPauseReceipt({
    childSessionID: "ses_abc",
    parentSessionID: "p",
    callID: "c",
    cause: "reaper",
    interruptedAt: 1,
  })
  assert.ok(receipt.includes("Interrupted (reaper). Context preserved — child session ses_abc, task ses_abc."))
  assert.ok(receipt.includes('task_id="ses_abc"'))
  assert.ok(receipt.includes("resume this child"))
  assert.ok(!receipt.includes("undefined") && !receipt.includes("null"))
})

test("formatPauseReceipt: missing childSessionID", () => {
  const receipt = formatPauseReceipt({
    taskID: "task-1",
    parentSessionID: "p",
    callID: "c",
    cause: "user-keybinding",
    interruptedAt: 1,
  })
  assert.ok(receipt.includes("Interrupted (user-keybinding). Context preserved — task task-1."))
  assert.ok(receipt.includes('task_id="task-1"'))
  assert.ok(!receipt.includes("child session"))
  assert.ok(receipt.includes("You own the next step"))
  assert.ok(!receipt.includes("Do not discard this state"))
  assert.ok(!receipt.includes("undefined") && !receipt.includes("null"))
})

test("formatPauseReceipt: missing both", () => {
  const receipt = formatPauseReceipt({
    parentSessionID: "p",
    callID: "c",
    cause: "unknown",
    interruptedAt: 1,
  })
  assert.ok(receipt.includes("Interrupted (unknown). Context preserved."))
  assert.ok(!receipt.includes("child session"))
  assert.ok(!receipt.includes("task "))
  assert.ok(!receipt.includes("task_id"))
  assert.ok(receipt.includes("You own the next step."))
  assert.ok(!receipt.includes("Do not discard this state"))
  assert.ok(!receipt.includes("undefined") && !receipt.includes("null"))
})

test("formatPauseReceipt: handoffPath present", () => {
  const receipt = formatPauseReceipt({
    taskID: "task-1",
    parentSessionID: "p",
    callID: "c",
    cause: "user-esc",
    interruptedAt: 1,
    handoffPath: "/tmp/x/handoffs/ses_abc.md",
  })
  assert.ok(receipt.includes('task_id="task-1"'))
  assert.ok(receipt.includes("(a) start a FRESH sub-agent from the handoff at /tmp/x/handoffs/ses_abc.md"))
  assert.ok(receipt.includes("(b) resume this child"))
  assert.ok(receipt.indexOf("(a) start a FRESH") < receipt.indexOf("(b) resume this child"))
  assert.ok(receipt.includes("Prefer the fresh spawn"))
  assert.ok(!receipt.includes("Do not discard"))
  assert.ok(!receipt.includes("undefined") && !receipt.includes("null"))
})

test("formatPauseReceipt: agent and objective present", () => {
  const receipt = formatPauseReceipt({
    taskID: "task-9",
    childSessionID: "ses_child",
    parentSessionID: "p",
    callID: "c",
    agent: "implement",
    prompt: "  Fix the pause receipt wording in pause.ts and update tests.  ",
    cause: "user-esc",
    interruptedAt: 1,
  })
  assert.ok(receipt.startsWith("Interrupted (user-esc) — sub-agent implement. Child session ses_child, task task-9."))
  assert.ok(receipt.includes("Objective: Fix the pause receipt wording in pause.ts and update tests."))
  assert.ok(receipt.includes('task_id="task-9"'))
  assert.ok(!receipt.includes("undefined") && !receipt.includes("null"))
})

test("formatPauseReceipt: objective is truncated to ~240 chars", () => {
  const prompt = "A".repeat(300)
  const receipt = formatPauseReceipt({
    taskID: "task-1",
    parentSessionID: "p",
    callID: "c",
    cause: "user-esc",
    interruptedAt: 1,
    prompt,
  })
  const line = receipt.split("\n").find((l) => l.startsWith("Objective: "))
  assert.ok(line)
  // "Objective: " prefix + 240 chars + ellipsis
  assert.ok(line.length <= "Objective: ".length + 241)
  assert.ok(line.endsWith("…"))
})

test("formatPauseReceipt: handoffSummary inline, strips heading, truncates", () => {
  const summary = "## Recent sub-agent activity\n- user: do thing\n- tool bash [completed] ls"
  const receipt = formatPauseReceipt({
    taskID: "task-1",
    childSessionID: "ses_abc",
    parentSessionID: "p",
    callID: "c",
    cause: "user-keybinding",
    interruptedAt: 1,
    handoffSummary: summary,
  })
  assert.ok(receipt.includes("Where it stopped:"))
  assert.ok(receipt.includes("- user: do thing"))
  assert.ok(receipt.includes("- tool bash [completed] ls"))
  // heading stripped
  assert.ok(!receipt.includes("## Recent sub-agent activity"))
  assert.ok(!receipt.includes("undefined") && !receipt.includes("null"))
})

test("formatPauseReceipt: handoffSummary truncation at ~800 chars", () => {
  const summary = "## Recent sub-agent activity\n" + "x".repeat(900)
  const receipt = formatPauseReceipt({
    taskID: "task-1",
    parentSessionID: "p",
    callID: "c",
    cause: "reaper",
    interruptedAt: 1,
    handoffSummary: summary,
  })
  assert.ok(receipt.includes("Where it stopped:"))
  assert.ok(receipt.includes("… (truncated)"))
  // should not contain the full 900-char payload
  assert.ok(!receipt.includes("x".repeat(900)))
  // the summary portion should be bounded (800 chars + suffix + label overhead)
  const whereIdx = receipt.indexOf("Where it stopped:\n")
  const after = receipt.slice(whereIdx + "Where it stopped:\n".length)
  const summaryBlock = after.split("\n\nYou own the next step")[0]
  assert.ok(summaryBlock.length <= 800 + "… (truncated)".length)
})

test("formatPauseReceipt: both resume options when effective id and handoffPath exist", () => {
  const receipt = formatPauseReceipt({
    taskID: "task-1",
    childSessionID: "ses_abc",
    parentSessionID: "p",
    callID: "c",
    cause: "user-esc",
    interruptedAt: 1,
    handoffPath: "/tmp/handoff.md",
    handoffSummary: "- assistant: inspected files",
  })
  assert.ok(receipt.includes("(a) start a FRESH sub-agent from the handoff at /tmp/handoff.md"))
  assert.ok(receipt.includes("(b) resume this child by calling the task tool with task_id=\"task-1\""))
  assert.ok(receipt.includes("Where it stopped:"))
  assert.ok(receipt.includes("wait for the user's direction"))
  assert.ok(!receipt.includes("undefined") && !receipt.includes("null"))
})

test("[US-58] formatPauseReceipt: cooling slot suppresses the resume option", () => {
  const receipt = formatPauseReceipt({
    taskID: "task-1",
    parentSessionID: "p",
    callID: "c",
    cause: "rate-limit",
    interruptedAt: 1,
    handoffPath: "/tmp/handoff.md",
    slotCooling: true,
  })
  assert.ok(receipt.includes("(a) start a FRESH sub-agent from the handoff at /tmp/handoff.md"))
  assert.ok(receipt.includes("Prefer the fresh spawn"))
  assert.ok(!receipt.includes("resume this child"), `a cooling slot must not offer resuming the same child, got ${receipt}`)
  assert.ok(!receipt.includes("(b)"), `no resume option while the slot is cooling, got ${receipt}`)
})

test("formatPauseReceipt: cooling slot without handoff waits before spawning fresh", () => {
  const receipt = formatPauseReceipt({
    taskID: "task-1",
    parentSessionID: "p",
    callID: "c",
    cause: "rate-limit",
    interruptedAt: 1,
    slotCooling: true,
  })
  assert.match(receipt, /wait for the interrupted slot's cooldown, then start a fresh sub-agent/)
  assert.match(receipt, /do not resume task_id="task-1"/)
  assert.ok(!receipt.includes("(a) resume this child"))
})

test("formatPauseReceipt: missing handoffSummary and no ids", () => {
  const receipt = formatPauseReceipt({
    parentSessionID: "p",
    callID: "c",
    cause: "unknown",
    interruptedAt: 1,
    agent: "explore",
  })
  assert.ok(receipt.includes("Interrupted (unknown) — sub-agent explore."))
  assert.ok(!receipt.includes("Where it stopped:"))
  assert.ok(!receipt.includes("task_id="))
  assert.ok(!receipt.includes("(a)"))
  assert.ok(!receipt.includes("(b)"))
  assert.ok(receipt.includes("You own the next step."))
  assert.ok(!receipt.includes("Do not discard this state"))
  assert.ok(!receipt.includes("undefined") && !receipt.includes("null"))
})

test("[US-58] formatHandoffDocument: carries objective, stop point, and activity", () => {
  const doc = formatHandoffDocument(
    {
      prompt: "Fix the router loop and add tests.",
      handoffSummary: "## Recent sub-agent activity\n- user: inspect pool\n- tool bash [completed] ls",
    },
    "## Recent sub-agent activity\n- assistant: more detail",
  )
  assert.ok(doc.includes("## Objective\n\nFix the router loop and add tests."))
  assert.ok(doc.includes("## Where it stopped\n\n- user: inspect pool"))
  assert.ok(doc.includes("## Recent sub-agent activity\n- assistant: more detail"))
  assert.ok(doc.indexOf("## Objective") < doc.indexOf("## Where it stopped"))
  assert.ok(doc.indexOf("## Where it stopped") < doc.indexOf("## Recent sub-agent activity"))
})

test("summarizeMessages: text and tool parts", () => {
  const out = summarizeMessages([
    { info: { role: "user" }, parts: [{ type: "text", text: "hello" }] },
    {
      info: { role: "assistant" },
      parts: [
        { type: "text", text: "hi there" },
        { type: "tool", tool: "bash", state: { status: "completed", input: { command: "ls -la" } } },
      ],
    },
  ])
  assert.ok(out.includes("## Recent sub-agent activity"))
  assert.ok(out.includes("- user: hello"))
  assert.ok(out.includes("- assistant: hi there"))
  assert.ok(out.includes("- tool bash [completed] ls -la"))
  assert.ok(!out.includes("reasoning"))
})

test("summarizeMessages: ordering keeps most recent maxMessages", () => {
  const msgs = []
  for (let i = 0; i < 5; i++) msgs.push({ info: { role: "user" }, parts: [{ type: "text", text: `m${i}` }] })
  const out = summarizeMessages(msgs, { maxMessages: 2 })
  assert.ok(out.includes("- user: m3"))
  assert.ok(out.includes("- user: m4"))
  assert.ok(!out.includes("- user: m0"))
})

test("summarizeMessages: truncation of long text and maxChars", () => {
  const long = "x".repeat(2000)
  const out = summarizeMessages([{ info: { role: "user" }, parts: [{ type: "text", text: long }] }], { maxChars: 50 })
  assert.ok(out.includes("… (truncated)"))
  assert.ok(out.length <= 60)
})

test("summarizeMessages: long transcript keeps head and tail within maxChars", () => {
  const msgs = []
  for (let i = 0; i < 40; i++) {
    msgs.push({
      info: { role: i % 2 === 0 ? "user" : "assistant" },
      parts: [{ type: "text", text: `message-${i} ${"payload-".repeat(20)} end-${i}` }],
    })
  }
  const out = summarizeMessages(msgs, { maxMessages: 40, maxChars: 500 })
  assert.ok(out.includes("## Recent sub-agent activity"))
  assert.ok(out.includes("message-0"))
  assert.ok(out.includes("end-39"))
  assert.ok(out.includes("… (truncated)"))
  assert.ok(out.length <= 500)
})

test("summarizeMessages: tiny maxChars degrades gracefully", () => {
  const out = summarizeMessages(
    [{ info: { role: "user" }, parts: [{ type: "text", text: "hello world" }] }],
    { maxChars: 10 },
  )
  assert.ok(out.length <= 10)
  assert.equal(typeof out, "string")

  const out2 = summarizeMessages(
    [{ info: { role: "user" }, parts: [{ type: "text", text: "hello world" }] }],
    { maxChars: 0 },
  )
  assert.equal(out2, "")
})

test("summarizeMessages: malformed input returns placeholder without throwing", () => {
  assert.equal(summarizeMessages([null, 42, "str", {}, { info: "nope" }]), "(no transcript activity captured)")
  assert.equal(summarizeMessages(undefined), "(no transcript activity captured)")
  assert.equal(summarizeMessages([]), "(no transcript activity captured)")
})

test("writeHandoff: writes file in override dir, returns path", () => {
  const path = writeHandoff("ses_abc", "hello handoff")
  assert.ok(path)
  assert.ok(path.startsWith(TMP_DIR))
  assert.ok(path.endsWith(join("handoffs", "ses_abc.md")))
  assert.equal(readFileSync(path, "utf8"), "hello handoff")
})

test("writeHandoff: rejects empty/invalid ids safely", () => {
  assert.equal(writeHandoff("", "x"), undefined)
  assert.equal(writeHandoff("../evil", "x"), undefined)
  assert.equal(writeHandoff("bad id", "x"), undefined)
  assert.equal(writeHandoff(undefined, "x"), undefined)
})
