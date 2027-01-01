import test from "node:test"
import assert from "node:assert/strict"
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { agentPoolHooks } from "../src/plugins/agent-pool.ts"

const HERE = dirname(fileURLToPath(import.meta.url))

const make = async (config = {}) => {
  const { abortThrow, session, noSession = false, parentID, toastThisValues } = config
  const hasAbortResult = "abortResult" in config
  const { abortResult } = config
  const dir = mkdtempSync(join(tmpdir(), "loop-guard-int-"))
  const aborted = []
  const abortCalls = []
  const toasts = []
  const logs = []
  const toastThis = toastThisValues ?? []
  const client = {
    app: { log: async ({ body }) => logs.push(body) },
    tui: {
      showToast: async function (args) {
        toastThis.push(this)
        toasts.push(args)
        return { data: true, response: { ok: true } }
      },
    },
    ...(noSession
      ? {}
      : {
          session: session ?? {
            abort: async (...args) => {
              const call = args[0]
              abortCalls.push(call)
              aborted.push(call?.path?.id ?? call?.sessionID)
              if (abortThrow) throw abortThrow
              if (hasAbortResult) return abortResult
              return { data: true, response: { ok: true }, error: undefined, request: undefined }
            },
            get: async () => ({
              data: parentID ? { parentID } : undefined,
              response: { ok: true },
            }),
            messages: async () => ({ data: [] }),
          },
        }),
  }
  const hooks = await agentPoolHooks(
    { client, serverUrl: new URL("http://127.0.0.1:1"), directory: HERE },
    {
      id: "loop-guard-integration-test",
      dir,
      reapMs: 60_000,
      probeMs: 0,
      watchMs: 0,
      expiryMs: 0,
      models: { slots: [{ model: "unit/a", weight: 1 }] },
    },
  )
  const cleanup = async () => {
    await hooks.dispose?.()
    rmSync(dir, { recursive: true, force: true })
  }
  return { hooks, aborted, abortCalls, toasts, toastThis, logs, cleanup }
}

const toolPartEvent = (sessionID, callID, tool, input, status = "running") => ({
  event: {
    type: "message.part.updated",
    properties: {
      part: {
        id: `part-${callID}`,
        sessionID,
        callID,
        type: "tool",
        tool,
        state: { status, input },
      },
    },
  },
})

test("event-hook path trips on 20 identical running tool parts (non-pooled session)", async () => {
  const { hooks, aborted, toasts, cleanup } = await make()
  try {
    for (let i = 0; i < 20; i++) {
      await hooks.event(toolPartEvent("ses-event", `call-${i}`, "bash", { command: "npm test" }))
    }
    assert.deepEqual(aborted, ["ses-event"])
    assert.ok(toasts.some((t) => t?.body?.variant === "error"), `expected error toast, got ${JSON.stringify(toasts)}`)
    assert.ok(
      toasts.some((t) => t?.body?.title === "Loop guard stopped a looping session"),
      `expected loop-guard toast title, got ${JSON.stringify(toasts)}`,
    )
  } finally {
    await cleanup()
  }
})

test("in-process tool.execute.before trips on 20 identical non-task calls (no event delivery)", async () => {
  const { hooks, aborted, toasts, cleanup } = await make()
  try {
    for (let i = 0; i < 20; i++) {
      await hooks["tool.execute.before"](
        { tool: "bash", sessionID: "ses-before", callID: `b-${i}` },
        { args: { command: "npm test", workdir: "/tmp" } },
      )
    }
    assert.deepEqual(aborted, ["ses-before"])
    assert.ok(toasts.some((t) => t?.body?.variant === "error"), `expected error toast, got ${JSON.stringify(toasts)}`)
  } finally {
    await cleanup()
  }
})

test("edit-interleaved loop still trips (successful edits do not reset novelty window)", async () => {
  const { hooks, aborted, toasts, cleanup } = await make()
  try {
    // Alternate identical edit and identical non-edit calls; successful edit results
    // should not prevent the novelty trip.
    for (let i = 0; i < 12; i++) {
      await hooks["tool.execute.before"](
        { tool: "edit", sessionID: "ses-mixed", callID: `e-${i}` },
        { args: { filePath: "/tmp/a.txt", oldString: "a", newString: "b" } },
      )
      await hooks["tool.execute.after"](
        { tool: "edit", sessionID: "ses-mixed", callID: `e-${i}` },
        {},
      )
      await hooks["tool.execute.before"](
        { tool: "bash", sessionID: "ses-mixed", callID: `n-${i}` },
        { args: { command: "npm test" } },
      )
    }
    assert.deepEqual(aborted, ["ses-mixed"])
    assert.ok(toasts.some((t) => t?.body?.variant === "error"), `expected error toast, got ${JSON.stringify(toasts)}`)
    const tripToast = toasts.find((t) => t?.body?.title === "Loop guard stopped a looping session")
    assert.ok(tripToast, "expected loop trip toast")
    assert.match(String(tripToast.body.message), /repeating action pattern/)
  } finally {
    await cleanup()
  }
})

test("abort failure is surfaced via error toast (no silent swallow)", async () => {
  const { hooks, aborted, toasts, cleanup } = await make({
    abortResult: { data: false, response: { ok: true }, error: undefined, request: undefined },
  })
  try {
    for (let i = 0; i < 20; i++) {
      await hooks["tool.execute.before"](
        { tool: "bash", sessionID: "ses-abort-fail", callID: `af-${i}` },
        { args: { command: "npm test" } },
      )
    }
    assert.deepEqual(aborted, ["ses-abort-fail"])
    assert.ok(
      toasts.some((t) => t?.body?.variant === "error" && String(t.body.title).includes("could not abort looping session")),
      `expected abort-failure error toast, got ${JSON.stringify(toasts)}`,
    )
    // Never claim the session was stopped when the abort failed.
    assert.equal(
      toasts.filter((t) => t?.body?.title === "Loop guard stopped a looping session").length,
      0,
      `expected no loop trip toast when abort fails, got ${JSON.stringify(toasts)}`,
    )
  } finally {
    await cleanup()
  }
})

test("missing session API surfaces a clear toast instead of a TypeError", async () => {
  const { hooks, toasts, cleanup } = await make({ noSession: true })
  try {
    for (let i = 0; i < 20; i++) {
      await hooks["tool.execute.before"](
        { tool: "bash", sessionID: "s-no-session", callID: `ns-${i}` },
        { args: { command: "npm test" } },
      )
    }
    const abortToast = toasts.find(
      (t) => t?.body?.variant === "error" && t?.body?.title === "Loop guard could not abort looping session",
    )
    assert.ok(abortToast, `expected abort-failure error toast, got ${JSON.stringify(toasts)}`)
    assert.match(String(abortToast.body.message), /session\.abort is unavailable/)
    assert.doesNotMatch(String(abortToast.body.message), /reading 'abort'/)
  } finally {
    await cleanup()
  }
})

test("abort call carries both v1 path/query and v2 flat sessionID/directory shapes", async () => {
  const { hooks, abortCalls, toasts, cleanup } = await make({
    abortResult: { response: { ok: true }, data: true },
  })
  try {
    for (let i = 0; i < 20; i++) {
      await hooks["tool.execute.before"](
        { tool: "bash", sessionID: "ses-shapes", callID: `sh-${i}` },
        { args: { command: "npm test" } },
      )
    }
    assert.equal(abortCalls.length, 1, `expected one abort call, got ${abortCalls.length}`)
    assert.equal(abortCalls[0]?.path?.id, "ses-shapes")
    assert.equal(abortCalls[0]?.sessionID, "ses-shapes")
    assert.ok(
      toasts.some((t) => t?.body?.variant === "error" && t?.body?.title === "Loop guard stopped a looping session"),
      `expected loop trip toast, got ${JSON.stringify(toasts)}`,
    )
  } finally {
    await cleanup()
  }
})

test("child loop aborts only the child session when parentID exists", async () => {
  const { hooks, aborted, toasts, cleanup } = await make({
    parentID: "ses-parent",
    abortResult: { response: { ok: true }, data: true },
  })
  try {
    for (let i = 0; i < 20; i++) {
      await hooks["tool.execute.before"](
        { tool: "bash", sessionID: "ses-child", callID: `child-${i}` },
        { args: { command: "npm test" } },
      )
    }
    assert.deepEqual(aborted, ["ses-child"])
    assert.ok(
      toasts.some((t) => t?.body?.title === "Loop guard stopped a looping session"),
      `expected loop trip toast, got ${JSON.stringify(toasts)}`,
    )
    assert.equal(
      toasts.some((t) => String(t?.body?.title ?? "").includes("parent session")),
      false,
      `expected no parent-abort toast, got ${JSON.stringify(toasts)}`,
    )
  } finally {
    await cleanup()
  }
})

test("showToast is invoked as a method on the tui receiver", async () => {
  const { hooks, toasts, toastThis, cleanup } = await make({
    abortResult: { response: { ok: true }, data: true },
  })
  try {
    for (let i = 0; i < 20; i++) {
      await hooks["tool.execute.before"](
        { tool: "bash", sessionID: "ses-toast-this", callID: `tt-${i}` },
        { args: { command: "npm test" } },
      )
    }
    assert.ok(toasts.length > 0, "expected at least one toast call")
    assert.equal(toastThis.length, toasts.length)
    assert.ok(
      toastThis.every((receiver) => receiver && typeof receiver.showToast === "function"),
      "expected showToast to be called with tui as receiver",
    )
  } finally {
    await cleanup()
  }
})

test("abort returning undefined is reported as a failure without throwing", async () => {
  const { hooks, toasts, cleanup } = await make({ abortResult: undefined })
  try {
    for (let i = 0; i < 20; i++) {
      await hooks["tool.execute.before"](
        { tool: "bash", sessionID: "ses-undef", callID: `ud-${i}` },
        { args: { command: "npm test" } },
      )
    }
    assert.ok(
      toasts.some((t) => t?.body?.variant === "error" && t?.body?.title === "Loop guard could not abort looping session"),
      `expected abort-failure error toast, got ${JSON.stringify(toasts)}`,
    )
    assert.equal(
      toasts.filter((t) => t?.body?.title === "Loop guard stopped a looping session").length,
      0,
      `expected no loop trip toast, got ${JSON.stringify(toasts)}`,
    )
  } finally {
    await cleanup()
  }
})

test("default notifier suppresses real desktop notifications under the test runner", async () => {
  const dir = mkdtempSync(join(tmpdir(), "loop-guard-notify-"))
  const marker = join(dir, "notified-marker")
  const helper = join(dir, "fake-notify.sh")
  writeFileSync(helper, `#!/bin/sh\necho notified > "${marker}"\n`)
  chmodSync(helper, 0o755)
  const prevHelper = process.env.OC_NOTIFY_HELPER
  const prevTestContext = process.env.NODE_TEST_CONTEXT
  process.env.OC_NOTIFY_HELPER = helper
  process.env.NODE_TEST_CONTEXT = "1"
  const logs = []
  const client = {
    app: { log: async ({ body }) => logs.push(body) },
  }
  const poolDir = mkdtempSync(join(tmpdir(), "loop-guard-notify-pool-"))
  const hooks = await agentPoolHooks(
    { client, serverUrl: new URL("http://127.0.0.1:1"), directory: HERE },
    {
      id: "loop-guard-notify-suppression-test",
      dir: poolDir,
      reapMs: 60_000,
      probeMs: 0,
      watchMs: 0,
      expiryMs: 0,
      models: { slots: [{ model: "unit/a", weight: 1 }] },
    },
  )
  try {
    for (let i = 0; i < 20; i++) {
      await hooks["tool.execute.before"](
        { tool: "bash", sessionID: "ses-suppress", callID: `sp-${i}` },
        { args: { command: "npm test" } },
      )
    }
    await new Promise((resolve) => setTimeout(resolve, 200))
    assert.equal(existsSync(marker), false, "real desktop notification helper was spawned under the test runner")
  } finally {
    await hooks.dispose?.()
    if (prevHelper === undefined) delete process.env.OC_NOTIFY_HELPER
    else process.env.OC_NOTIFY_HELPER = prevHelper
    if (prevTestContext === undefined) delete process.env.NODE_TEST_CONTEXT
    else process.env.NODE_TEST_CONTEXT = prevTestContext
    rmSync(poolDir, { recursive: true, force: true })
    rmSync(dir, { recursive: true, force: true })
  }
})

test("dedup: repeated message.part.updated events with same callID do not trip", async () => {
  const { hooks, aborted, toasts, cleanup } = await make()
  try {
    for (let i = 0; i < 25; i++) {
      await hooks.event(toolPartEvent("ses-dedup", "same-call", "bash", { command: "npm test" }))
    }
    assert.deepEqual(aborted, [])
    assert.equal(
      toasts.filter((t) => t?.body?.title === "Loop guard stopped a looping session").length,
      0,
      `expected no loop trip toast, got ${JSON.stringify(toasts)}`,
    )
  } finally {
    await cleanup()
  }
})

test("undefined-input event part does not consume callID or trip; real args via tool.execute.before are counted", async () => {
  const { hooks, aborted, toasts, cleanup } = await make()
  try {
    for (let i = 0; i < 20; i++) {
      await hooks.event(toolPartEvent("ses-undef", `call-${i}`, "bash", undefined))
      await hooks["tool.execute.before"](
        { tool: "bash", sessionID: "ses-undef", callID: `call-${i}` },
        { args: { command: `echo unique-${i}` } },
      )
    }
    assert.deepEqual(aborted, [])
    assert.equal(
      toasts.filter((t) => t?.body?.title === "Loop guard stopped a looping session").length,
      0,
      `expected no loop trip toast, got ${JSON.stringify(toasts)}`,
    )
  } finally {
    await cleanup()
  }
})

test("undefined-input event part still catches real repeating loop through tool.execute.before", async () => {
  const { hooks, aborted, toasts, cleanup } = await make()
  try {
    for (let i = 0; i < 20; i++) {
      await hooks.event(toolPartEvent("ses-real-loop", `call-${i}`, "bash", undefined))
      await hooks["tool.execute.before"](
        { tool: "bash", sessionID: "ses-real-loop", callID: `call-${i}` },
        { args: { command: "npm test" } },
      )
    }
    assert.deepEqual(aborted, ["ses-real-loop"])
    const tripToast = toasts.find((t) => t?.body?.title === "Loop guard stopped a looping session")
    assert.ok(tripToast, `expected loop trip toast, got ${JSON.stringify(toasts)}`)
    assert.match(String(tripToast.body.message), /ses-real-loop|repeating action pattern/)
  } finally {
    await cleanup()
  }
})

test("3 tool names with varied args across 20 tool.execute.before calls do not trip", async () => {
  const { hooks, aborted, toasts, cleanup } = await make()
  try {
    const tools = ["bash", "read", "glob"]
    for (let i = 0; i < 20; i++) {
      const tool = tools[i % tools.length]
      const args = tool === "bash"
        ? { command: `echo ${i}` }
        : tool === "read"
          ? { filePath: `/tmp/file-${i}` }
          : { pattern: `*-${i}*` }
      await hooks["tool.execute.before"](
        { tool, sessionID: "ses-varied", callID: `v-${i}` },
        { args },
      )
    }
    assert.deepEqual(aborted, [])
    assert.equal(
      toasts.filter((t) => t?.body?.title === "Loop guard stopped a looping session").length,
      0,
      `expected no loop trip toast, got ${JSON.stringify(toasts)}`,
    )
  } finally {
    await cleanup()
  }
})
