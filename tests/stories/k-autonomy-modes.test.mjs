import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { ROOT, bootLaCode, cleanupAll, scratch, stubInput } from "./_harness.mjs"

test.after(cleanupAll)

const DIR = scratch("lacode-modes-story-")
const CONFIG = join(DIR, "opencode", "opencode.jsonc")
const LACODE = "file:///home/lawaty/Projects/lacode/dist/index.js"
process.env.XDG_CONFIG_HOME = DIR
process.env.LACODE_SOUND = "0"
process.env.LACODE_NO_SELFUPDATE = "1"
const HELPER = join(scratch("lacode-notify-helper-"), "oc-notify")
writeFileSync(HELPER, "#!/usr/bin/env bash\nexit 0\n", { mode: 0o755 })
process.env.OC_NOTIFY_HELPER = HELPER

const writeConfig = (text) => {
  mkdirSync(dirname(CONFIG), { recursive: true })
  writeFileSync(CONFIG, text)
}
const baseConfig = (options = { yolo: false }) =>
  `{\n  "plugin": [\n    ["${LACODE}", ${JSON.stringify(options)}]\n  ]\n}\n`
const reset = () => writeConfig(baseConfig())

const { readModes, toggleMode, writeModes } = await import("../../src/lib/modes.ts")
const { modesHooks } = await import("../../src/plugins/modes.ts")
const { applyYoloPermissions } = await import("../../src/lib/yolo-permissions.ts")
const { readModeOptions } = await import("../../src/lib/opencode-config.ts")
const { buildAgentSet } = await import("../../src/agents.ts")

const stop = async (hooks) => {
  try {
    await hooks.dispose?.()
  } catch {}
}
const source = (path) => readFileSync(join(ROOT, path), "utf8")
const docs = () => `${source("README.md")}\n${source("docs/CONFIGURATION.md")}`
const emit = (hooks, type, properties) => hooks.event({ event: { type, properties } })

const boot = async (options = {}) => {
  if (typeof options.yolo === "boolean") {
    writeModes({ yolo: options.yolo === true })
  }
  const stub = stubInput()
  const replies = { permissions: [], questions: [] }
  stub.client.question = {
    reply: async (args) => {
      replies.questions.push(args)
      return true
    },
  }
  stub.client.postSessionIdPermissionsPermissionId = async (args) => {
    replies.permissions.push(args)
    return { response: { status: 200 } }
  }
  const hooks = await bootLaCode(stub, options)
  return { stub, hooks, replies }
}

const direct = async (modes) => {
  reset()
  writeModes({ yolo: false, ...modes })
  const logs = []
  const replies = { permissions: [], questions: [] }
  const client = {
    app: { log: async (entry) => { logs.push(entry) } },
    postSessionIdPermissionsPermissionId: async (args) => { replies.permissions.push(args) },
    question: { reply: async (args) => { replies.questions.push(args) } },
  }
  const hooks = await modesHooks({ client }, {})
  return { hooks, logs, replies }
}

const hasAsk = (value) => {
  if (value === "ask") return true
  if (!value || typeof value !== "object") return false
  return Object.values(value).some(hasAsk)
}

// ---------------------------------------------------------------------------
// US-37 — YOLO
// ---------------------------------------------------------------------------

test("[US-37] filesystem and bash asks become allow, a non-YOLO kind (task) stays ask, and deny is left alone", async () => {
  reset()
  const { hooks } = await boot({ yolo: true })

  for (const kind of ["read", "edit", "external_directory", "bash"]) {
    const out = { status: "ask" }
    await hooks["permission.ask"]({ type: kind }, out)
    assert.equal(out.status, "allow", kind)
  }
  for (const kind of ["task", "webfetch", "websearch", "question"]) {
    const out = { status: "ask" }
    await hooks["permission.ask"]({ type: kind }, out)
    assert.equal(out.status, "ask", kind)
  }
  const deny = { status: "deny" }
  await hooks["permission.ask"]({ type: "edit" }, deny)
  assert.equal(deny.status, "deny")

  await stop(hooks)
})

test("[US-37] YOLO off leaves an ask for the user", async () => {
  reset()
  const { hooks } = await boot({ yolo: false })

  const ask = { status: "ask" }
  await hooks["permission.ask"]({ type: "read" }, ask)
  assert.equal(ask.status, "ask")

  await stop(hooks)
})

test("[US-37] a live toggle changes the next decision without a restart", async () => {
  reset()
  const { hooks } = await boot({ yolo: false })

  const before = { status: "ask" }
  await hooks["permission.ask"]({ type: "read" }, before)
  assert.equal(before.status, "ask")

  toggleMode("yolo")
  const after = { status: "ask" }
  await hooks["permission.ask"]({ type: "read" }, after)
  assert.equal(after.status, "allow")
  const decision = { status: "ask" }
  await hooks["permission.ask"]({ type: "task" }, decision)
  assert.equal(decision.status, "ask")

  toggleMode("yolo")
  const again = { status: "ask" }
  await hooks["permission.ask"]({ type: "read" }, again)
  assert.equal(again.status, "ask")

  await stop(hooks)
})

test("[US-37] the live config is the source of truth and a TUI toggle wins", async () => {
  reset()
  const first = await boot({ yolo: true })
  assert.deepEqual(readModes(), { yolo: true })
  await stop(first.hooks)

  toggleMode("yolo")
  assert.deepEqual(readModes(), { yolo: false })

  const second = await boot({})
  assert.deepEqual(readModes(), { yolo: false })
  await stop(second.hooks)
})

test("[US-37] toggling edits the lacode plugin options in the global config", () => {
  reset()
  toggleMode("yolo")
  const config = JSON.parse(readFileSync(CONFIG, "utf8"))
  assert.deepEqual(config.plugin[0], [LACODE, { yolo: true }])
})

test("[US-37] applyYoloPermissions upgrades filesystem and bash keys and leaves top-level scalar ask unchanged", () => {
  const cfg = {
    permission: "ask",
    agent: {
      build: {
        permission: {
          read: "ask",
          edit: { "*": "ask", "secret.txt": "deny" },
          bash: "ask",
          question: "ask",
        },
      },
    },
  }
  const changed = applyYoloPermissions(cfg)
  assert.equal(changed, true)
  assert.equal(cfg.permission, "ask")
  assert.equal(cfg.agent.build.permission.read, "allow")
  assert.deepEqual(cfg.agent.build.permission.edit, { "*": "allow", "secret.txt": "deny" })
  assert.equal(cfg.agent.build.permission.bash, "allow")
  assert.equal(cfg.agent.build.permission.question, "ask")
})

test("[US-37] a permission event is answered once only for filesystem and bash kinds while YOLO is on, and malformed events are ignored", async () => {
  reset()
  const { hooks, replies } = await boot({ yolo: true })

  await emit(hooks, "permission.asked", {
    id: "p1",
    sessionID: "s1",
    permission: "read",
    patterns: ["*"],
    metadata: {},
  })
  assert.deepEqual(replies.permissions, [
    { path: { id: "s1", permissionID: "p1" }, body: { response: "once" } },
  ])

  await emit(hooks, "permission.asked", {
    id: "p2",
    sessionID: "s1",
    permission: "bash",
    patterns: ["*"],
    metadata: {},
  })
  assert.equal(replies.permissions.length, 2)

  await emit(hooks, "permission.asked", {
    id: "p-task",
    sessionID: "s1",
    permission: "task",
    patterns: ["*"],
    metadata: {},
  })
  assert.equal(replies.permissions.length, 2)

  await emit(hooks, "permission.asked", { sessionID: "s1", permission: "read" })
  await emit(hooks, "permission.asked", { id: "p3", permission: "read" })
  assert.equal(replies.permissions.length, 2)

  await stop(hooks)
})

test("[US-37] a failed auto-approval is logged instead of escaping the event handler", async () => {
  reset()
  writeModes({ yolo: true })
  const logs = []
  const client = {
    app: { log: async (entry) => { logs.push(entry) } },
    postSessionIdPermissionsPermissionId: async () => {
      throw new Error("already answered")
    },
  }
  const hooks = await modesHooks({ client }, {})

  await assert.doesNotReject(() =>
    emit(hooks, "permission.asked", { id: "p", sessionID: "s", permission: "read" }),
  )
  assert.match(JSON.stringify(logs), /could not auto-approve permission p/)
})

test("[US-37] the TUI registers /yolo and drains pending permissions; docs name it", () => {
  const tui = source("src/tui/index.ts")
  assert.match(tui, /name:\s*"lacode\.mode\.yolo"/)
  assert.match(tui, /slashName:\s*"yolo"/)
  assert.match(tui, /slashName:\s*"modes"/)
  assert.doesNotMatch(tui, /slashName:\s*"ykb"/)
  assert.match(tui, /runToggleMode\("yolo"\)/)
  assert.match(tui, /drainPendingMode/)
  assert.match(tui, /isYoloPermission/)

  const text = docs()
  assert.match(text, /\/yolo/)
  assert.match(text, /\/modes/)
  assert.match(text, /filesystem/i)
})

// ---------------------------------------------------------------------------
// US-38 — YKB agent
// ---------------------------------------------------------------------------

test("[US-38] the ykb agent is a visible non-pooled primary build variant", () => {
  const set = buildAgentSet()
  const ykb = set.ykb
  assert.ok(ykb, "ykb agent exists")
  assert.equal(ykb.mode, "primary")
  assert.notEqual(ykb.hidden, true)
  assert.equal(typeof ykb.description, "string")
  assert.equal(typeof ykb.prompt, "string")
  assert.ok(ykb.permission && typeof ykb.permission === "object")
  assert.notEqual(ykb.temperature, undefined)
})

test("[US-38] the ykb agent cannot ask questions and may spawn only the pooled bases", () => {
  const ykb = buildAgentSet().ykb
  assert.ok(ykb)
  assert.equal(ykb.permission.question, "deny")
  assert.equal(hasAsk(ykb.permission.question), false)
  assert.equal(ykb.permission.task["*"], "deny")
  assert.equal(ykb.permission.task.explore, undefined, "explore* allows the bare base; no separate ask entry is needed")
  assert.equal(ykb.permission.task.basic, undefined)
  assert.equal(ykb.permission.task.expert, undefined)
})

test("[US-38] the ykb prompt tells it to decide and continue unattended", () => {
  const ykb = buildAgentSet().ykb
  assert.ok(ykb)
  assert.match(ykb.prompt, /never ask/i)
  assert.match(ykb.prompt, /judge|proceed/i)
  assert.match(ykb.prompt, /Autonomous operation/i)
  assert.match(ykb.prompt, /unattended/i)
  assert.match(ykb.description, /unattended/i)
})

test("[US-38] the global ykb mode and /ykb command are gone", () => {
  const modes = readModes()
  assert.equal(Object.prototype.hasOwnProperty.call(modes, "ykb"), false)

  const options = readModeOptions()
  assert.equal(Object.prototype.hasOwnProperty.call(options, "ykb"), false)

  const modesPlugin = source("src/plugins/modes.ts")
  assert.doesNotMatch(modesPlugin, /question\.asked/)
  assert.doesNotMatch(modesPlugin, /YKB_INSTRUCTION/)
  assert.doesNotMatch(modesPlugin, /recommendedAnswer/)

  const tui = source("src/tui/index.ts")
  assert.doesNotMatch(tui, /slashName:\s*"ykb"/)

  const readme = source("README.md")
  const configDoc = source("docs/CONFIGURATION.md")
  assert.doesNotMatch(readme, /\| `\/ykb` \|/)
  assert.doesNotMatch(configDoc, /\| `\/ykb` \|/)
})
