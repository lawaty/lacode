import { strict as assert } from "node:assert"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { after, test } from "node:test"

const DIR = mkdtempSync(join(tmpdir(), "lacode-modes-"))
const CONFIG = join(DIR, "opencode", "opencode.jsonc")
const LACODE = "file:///home/lawaty/Projects/lacode/dist/index.js"
process.env.XDG_CONFIG_HOME = DIR

const writeConfig = (text) => {
  mkdirSync(dirname(CONFIG), { recursive: true })
  writeFileSync(CONFIG, text)
}
const baseConfig = (options = { yolo: false }, name = LACODE) =>
  `{\n  "plugin": [\n    ["${name}", ${JSON.stringify(options)}]\n  ]\n}\n`
const reset = () => writeConfig(baseConfig())

const { readModes, toggleMode, writeModes } = await import("../../../../../src/contexts/permission-policy/infrastructure/opencode/modes.ts")
const { modesHooks } = await import("../src/plugins/modes.ts")

const fakeClient = () => {
  const calls = { permissions: [], questions: [], logs: [] }
  return {
    calls,
    client: {
      app: { log: async (entry) => { calls.logs.push(entry) } },
      postSessionIdPermissionsPermissionId: async (args) => { calls.permissions.push(args) },
      question: { reply: async (args) => { calls.questions.push(args) } },
      tui: { showToast: async () => {} },
    },
  }
}

after(() => rmSync(DIR, { recursive: true, force: true }))

test("modes store defaults to off, writes atomically, and toggles", () => {
  reset()
  assert.deepEqual(readModes(), { yolo: false })
  writeModes({ yolo: true })
  assert.deepEqual(readModes(), { yolo: true })
  assert.deepEqual(toggleMode("yolo"), { yolo: false })
  assert.deepEqual(JSON.parse(readFileSync(CONFIG, "utf8")).plugin[0], [LACODE, { yolo: false }])
  writeModes({ yolo: true })
  assert.deepEqual(JSON.parse(readFileSync(CONFIG, "utf8")).plugin[0], [LACODE, { yolo: true }])
  assert.equal(readdirSync(dirname(CONFIG)).some((name) => name.endsWith(".tmp")), false)
})

test("invalid live state falls back to the configured defaults", () => {
  reset()
  writeConfig("{ nope")
  assert.deepEqual(readModes({ yolo: true }), { yolo: true })
  assert.throws(() => toggleMode("yolo", { yolo: true }), /Failed to parse/)
})

test("YOLO turns an ask into allow and never overrides deny", async () => {
  reset()
  writeModes({ yolo: true })
  const { client } = fakeClient()
  const hooks = await modesHooks({ client }, {})

  const ask = { status: "ask" }
  await hooks["permission.ask"]({ type: "read" }, ask)
  assert.equal(ask.status, "allow")

  const bash = { status: "ask" }
  await hooks["permission.ask"]({ type: "bash" }, bash)
  assert.equal(bash.status, "allow")

  const task = { status: "ask" }
  await hooks["permission.ask"]({ type: "task" }, task)
  assert.equal(task.status, "ask")

  const deny = { status: "deny" }
  await hooks["permission.ask"]({ type: "read" }, deny)
  assert.equal(deny.status, "deny")

  writeModes({ yolo: false })
  const off = { status: "ask" }
  await hooks["permission.ask"]({ type: "read" }, off)
  assert.equal(off.status, "ask")
})

test("YOLO replies once to a permission request that still reaches the event bus", async () => {
  reset()
  writeModes({ yolo: true })
  const { client, calls } = fakeClient()
  const hooks = await modesHooks({ client }, {})

  await hooks.event({
    event: {
      type: "permission.asked",
      properties: { id: "p1", sessionID: "s1", permission: "read", patterns: ["*"], metadata: {} },
    },
  })

  assert.deepEqual(calls.permissions, [
    { path: { id: "s1", permissionID: "p1" }, body: { response: "once" } },
  ])

  await hooks.event({
    event: {
      type: "permission.asked",
      properties: { id: "p2", sessionID: "s1", permission: "bash", patterns: ["*"], metadata: {} },
    },
  })

  assert.equal(calls.permissions.length, 2)

  await hooks.event({
    event: {
      type: "permission.asked",
      properties: { id: "p3", sessionID: "s1", permission: "task", patterns: ["*"], metadata: {} },
    },
  })

  assert.equal(calls.permissions.length, 2)
})

test("plugin options apply only when the live config omits a key", () => {
  reset()
  writeConfig(`{\n  "plugin": [\n    ["${LACODE}", { "yolo": true }]\n  ]\n}\n`)
  assert.deepEqual(readModes({ yolo: false }), { yolo: true })
})

test("readModes fills a missing key from defaults and ignores unknown or non-boolean values", () => {
  reset()
  writeConfig(`{\n  "plugin": [\n    ["${LACODE}", { "yolo": true, "extra": "ignored" }]\n  ]\n}\n`)
  assert.deepEqual(readModes({}), { yolo: true })

  writeConfig(`{\n  "plugin": [\n    ["${LACODE}", { "yolo": "yes" }]\n  ]\n}\n`)
  assert.deepEqual(readModes({ yolo: true }), { yolo: true })
})

test("toggleMode only yolo", () => {
  reset()
  writeConfig(`{\n  "plugin": [\n    ["${LACODE}", { "yolo": true }]\n  ]\n}\n`)
  assert.deepEqual(toggleMode("yolo", { yolo: false }), { yolo: false })

  reset()
  writeConfig(`{\n  "plugin": [\n    ["${LACODE}", { "yolo": false }]\n  ]\n}\n`)
  assert.deepEqual(toggleMode("yolo", { yolo: false }), { yolo: true })
})

test("writeModes requires the lacode plugin entry", () => {
  writeConfig(`{ "plugin": ["other-plugin"] }\n`)
  assert.throws(() => writeModes({ yolo: true }), /lacode plugin entry not found/)
})

test("writeModes preserves JSONC comments and converts a string entry to a tuple", () => {
  writeConfig(`{\n  // keep this\n  "plugin": ["${LACODE}"]\n}\n`)
  writeModes({ yolo: true })
  const text = readFileSync(CONFIG, "utf8")
  assert.match(text, /\/\/ keep this/)
  assert.deepEqual(JSON.parse(text.replace(/\n\s*\/\/ keep this/, "")).plugin[0], [LACODE, { yolo: true }])
})

test("a malformed permission event is ignored without throwing", async () => {
  reset()
  writeModes({ yolo: true })
  const { client, calls } = fakeClient()
  const hooks = await modesHooks({ client }, {})

  await assert.doesNotReject(() => hooks.event({ event: { type: "permission.asked" } }))
  await assert.doesNotReject(() => hooks.event({ event: { type: "permission.asked", properties: {} } }))
  assert.equal(calls.permissions.length, 0)
})
