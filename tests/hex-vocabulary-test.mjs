// These checks drive the vocabulary sync entirely through injected deps: a
// fake `run` stands in for the hex CLI and an in-memory state stands in for the
// ownership file. No process is spawned and no filesystem is touched.
import { test } from "node:test"
import assert from "node:assert/strict"

import { createHexCliDeps, syncHexVocabulary } from "../src/lib/hex-vocabulary.ts"

function fakeDeps(opts = {}) {
  const {
    current = [],
    previous = null,
    listOk = true,
    listMalformed = false,
    commandResults = {},
  } = opts
  const calls = []
  const logs = []
  let state = previous
  let writes = 0

  const deps = {
    run: async (args) => {
      calls.push([...args])
      if (args[1] === "list") {
        if (!listOk) return { ok: false, stdout: "" }
        if (listMalformed) return { ok: true, stdout: "this is not json" }
        return { ok: true, stdout: JSON.stringify({ entries: current.map((term) => ({ term })) }) }
      }
      const key = `${args[1]}:${args[2]}`
      if (Object.prototype.hasOwnProperty.call(commandResults, key)) return commandResults[key]
      return { ok: true, stdout: "" }
    },
    readState: async () => state,
    writeState: async (next) => {
      writes++
      state = next
    },
    log: (message) => logs.push(message),
  }

  return { deps, calls, logs: () => logs, state: () => state, writes: () => writes }
}

test("adds new terms, removes stale owned terms and keeps desired ones", async () => {
  const f = fakeDeps({
    current: ["keep", "stale", "manual"],
    previous: { version: 1, terms: ["keep", "stale"] },
  })

  const result = await syncHexVocabulary(["keep", "new"], f.deps)

  assert.deepEqual(result, { added: ["new"], removed: ["stale"], kept: ["keep"], skipped: false })
  assert.deepEqual(f.calls, [
    ["vocabulary", "list", "--json"],
    ["vocabulary", "remove", "stale", "--json"],
    ["vocabulary", "add", "new", "--json"],
  ])
  assert.deepEqual(f.state(), { version: 1, terms: ["keep", "new"] })
})

test("skips and writes no state when the list command fails", async () => {
  const f = fakeDeps({ listOk: false, previous: { version: 1, terms: ["old"] } })

  const result = await syncHexVocabulary(["new"], f.deps)

  assert.deepEqual(result, { added: [], removed: [], kept: [], skipped: true })
  assert.equal(f.writes(), 0)
  assert.equal(f.calls.length, 1)
  assert.ok(f.logs().length > 0)
})

test("skips and writes no state when the list output cannot be parsed", async () => {
  const f = fakeDeps({ listMalformed: true, previous: { version: 1, terms: ["old"] } })

  const result = await syncHexVocabulary(["new"], f.deps)

  assert.equal(result.skipped, true)
  assert.deepEqual(result.added, [])
  assert.deepEqual(result.removed, [])
  assert.equal(f.writes(), 0)
})

test("never removes a manual term that lacode did not add", async () => {
  const f = fakeDeps({
    current: ["manual", "owned"],
    previous: { version: 1, terms: ["owned"] },
  })

  const result = await syncHexVocabulary([], f.deps)

  assert.deepEqual(result.removed, ["owned"])
  assert.ok(!result.removed.includes("manual"))
  assert.ok(!f.calls.some((call) => call[1] === "remove" && call[2] === "manual"))
})

test("never removes an owned term that is still desired", async () => {
  const f = fakeDeps({
    current: ["keep"],
    previous: { version: 1, terms: ["keep"] },
  })

  const result = await syncHexVocabulary(["keep"], f.deps)

  assert.deepEqual(result, { added: [], removed: [], kept: ["keep"], skipped: false })
  assert.ok(!f.calls.some((call) => call[1] === "remove"))
  assert.deepEqual(f.state(), { version: 1, terms: ["keep"] })
})

test("an empty desired list cleans every previously owned term", async () => {
  const f = fakeDeps({
    current: ["a", "b", "manual"],
    previous: { version: 1, terms: ["a", "b"] },
  })

  const result = await syncHexVocabulary([], f.deps)

  assert.deepEqual(result.removed, ["a", "b"])
  assert.deepEqual(result.added, [])
  assert.deepEqual(f.state(), { version: 1, terms: [] })
})

test("matches terms case-insensitively", async () => {
  const f = fakeDeps({
    current: ["Foo", "BAR"],
    previous: { version: 1, terms: ["foo"] },
  })

  const result = await syncHexVocabulary(["foo", "bar", "BAZ"], f.deps)

  assert.deepEqual(result.kept, ["foo", "bar"])
  assert.deepEqual(result.added, ["BAZ"])
  assert.deepEqual(result.removed, [])
  assert.ok(!f.calls.some((call) => call[1] === "remove"))
})

test("deduplicates persisted terms case-insensitively", async () => {
  const f = fakeDeps({
    current: [],
    previous: { version: 1, terms: ["Foo"] },
  })

  await syncHexVocabulary(["foo", "FOO"], f.deps)

  assert.deepEqual(f.state().terms, ["Foo"])
})

test("a failing add or remove is not recorded and does not throw", async () => {
  const f = fakeDeps({
    current: ["stale"],
    previous: { version: 1, terms: ["stale"] },
    commandResults: {
      "remove:stale": { ok: false, stdout: "" },
      "add:new": { ok: false, stdout: "" },
    },
  })

  const result = await syncHexVocabulary(["new"], f.deps)

  assert.deepEqual(result, { added: [], removed: [], kept: [], skipped: false })
  assert.deepEqual(f.state(), { version: 1, terms: [] })
})

test("a throwing command degrades without throwing out", async () => {
  const f = fakeDeps({ current: ["stale"], previous: { version: 1, terms: ["stale"] } })
  f.deps.run = async (args) => {
    if (args[1] === "remove") throw new Error("boom")
    return { ok: true, stdout: JSON.stringify({ entries: [{ term: "stale" }] }) }
  }

  const result = await syncHexVocabulary([], f.deps)

  assert.equal(result.skipped, false)
  assert.deepEqual(result.removed, [])
})

test("createHexCliDeps maps runCommand results and tolerates a throwing command", async () => {
  const deps = createHexCliDeps({
    runCommand: async (cmd, args) => {
      assert.equal(cmd, "hex")
      return { ok: args[1] === "list", stdout: "payload" }
    },
  })

  const ok = await deps.run(["vocabulary", "list", "--json"])
  assert.equal(ok.ok, true)
  assert.equal(ok.stdout, "payload")
  assert.equal((await deps.run(["vocabulary", "add", "x"])).ok, false)

  const throwing = createHexCliDeps({ runCommand: async () => { throw new Error("ENOENT") } })
  assert.equal((await throwing.run(["vocabulary", "list", "--json"])).ok, false)
})
