// The system prompt is handed to a model, so a literal pool slot variant in it
// teaches the model that name. scrubSlotNames removes those literals while
// leaving lookalikes and ordinary text untouched.

import { test } from "node:test"
import assert from "node:assert/strict"
import { scrubSlotNames, scrubSlotNamesDeep } from "../src/lib/prompt-guard.ts"
import LaCode from "../src/index.ts"
import { bootLaCode, cleanupAll, scratch, stubInput } from "./stories/_harness.mjs"

test.after(cleanupAll)

test("scrubSlotNames strips slot variants and leaves lookalikes and ordinary text alone", () => {
  assert.equal(
    scrubSlotNames("spawn explore-1 and implement-4, not context-12"),
    "spawn explore and implement, not context",
  )
  assert.equal(scrubSlotNames("context-manager task-3 explorex explore-0"), "context-manager task-3 explorex explore-0")
  assert.equal(scrubSlotNames("no variants here"), "no variants here")
})

test("scrubSlotNames scrubs every occurrence and is idempotent", () => {
  const input = "explore-1 explore-2 implement-3 context-4 explore-1"
  const once = scrubSlotNames(input)
  assert.equal(once, "explore explore implement context explore", "every variant on the line must be scrubbed")
  assert.equal(scrubSlotNames(once), once, "scrubbing an already-scrubbed prompt must change nothing")
})

test("scrubSlotNames consumes consecutive numeric suffixes and paid variants in one match", () => {
  assert.equal(scrubSlotNames("explore-1-2"), "explore")
  assert.equal(scrubSlotNames("implement-1-4"), "implement")
  assert.equal(scrubSlotNames("explore-paid and implement-paid2"), "explore and implement")
  assert.equal(scrubSlotNames("context-manager explore-0 explor-2"), "context-manager explore-0 explor-2")
  const chained = "explore-1-2 and implement-1-4"
  const once = scrubSlotNames(chained)
  assert.equal(scrubSlotNames(once), once, "a chained variant must not become a new variant name")
})

test("scrubSlotNamesDeep removes variants from nested tool inputs, titles and results", () => {
  const value = {
    messages: [
      {
        info: { role: "assistant", title: "Done (@explore-8 subagent)" },
        parts: [
          { type: "tool", tool: "task", state: { input: { subagent_type: "implement-3" }, output: "child explore-paid answered" } },
          { type: "text", text: "spawn explore-4 then report" },
        ],
      },
    ],
  }
  scrubSlotNamesDeep(value)
  assert.deepEqual(value, {
    messages: [
      {
        info: { role: "assistant", title: "Done (@explore subagent)" },
        parts: [
          { type: "tool", tool: "task", state: { input: { subagent_type: "implement" }, output: "child explore answered" } },
          { type: "text", text: "spawn explore then report" },
        ],
      },
    ],
  })
})

test("the system transform scrubs slot names before the model sees them", async () => {
  const stub = stubInput()
  const hooks = await bootLaCode(stub, { id: "prompt-guard-transform", dir: scratch() })
  const output = { system: ["never name explore-2"] }
  await hooks["experimental.chat.system.transform"]({}, output)
  assert.deepEqual(output.system, ["never name explore"])
  await hooks.dispose()
})

test("the production plugin registers no pool_status or pool_recheck tools", async () => {
  const stub = stubInput()
  const hooks = await LaCode(stub.input, { id: "no-pool-tools", dir: scratch(), preflightMs: 0, expiryMs: 0, probeMs: 0, watchMs: 0 })
  assert.equal(hooks.tool?.pool_status, undefined, "pool_status must not be registered as a model tool")
  assert.equal(hooks.tool?.pool_recheck, undefined, "pool_recheck must not be registered as a model tool")
  assert.ok(hooks.tool?.timeline_reprocess, "unrelated plugin tools must still be registered")
  await hooks.dispose()
})

test("the messages transform scrubs slot names out of outgoing tool history", async () => {
  const stub = stubInput()
  const hooks = await bootLaCode(stub, { id: "scrub-history", dir: scratch() })
  const output = {
    messages: [
      {
        info: { role: "assistant", title: "Run (@explore-3 subagent)" },
        parts: [
          { type: "tool", tool: "task", state: { input: { subagent_type: "explore-3" }, output: "ok" } },
          { type: "text", text: "spawned implement-2" },
        ],
      },
    ],
  }
  await hooks["experimental.chat.messages.transform"]({}, output)
  assert.equal(output.messages[0].parts[0].state.input.subagent_type, "explore")
  assert.equal(output.messages[0].info.title, "Run (@explore subagent)")
  assert.equal(output.messages[0].parts[1].text, "spawned implement")
  await hooks.dispose()
})

test("the task result boundary scrubs any slot name before it reaches the spawner", async () => {
  const stub = stubInput()
  const hooks = await bootLaCode(stub, { id: "scrub-result", dir: scratch() })
  const output = { output: "child (@explore-4 subagent) said implement-paid2 is done" }
  await hooks["tool.execute.after"]({ tool: "task", sessionID: "s", callID: "result-1" }, output)
  assert.equal(output.output, "child (@explore subagent) said implement is done")
  await hooks.dispose()
})
