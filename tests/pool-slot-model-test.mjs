import { test } from "node:test"
import assert from "node:assert/strict"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const HERE = dirname(fileURLToPath(import.meta.url))
const { isPooledSlotModel, claimForChildSession } = await import(join(HERE, "..", "src", "lib", "pool.ts"))

const state = (slots, own = new Map()) => ({ slots, own })

test("[US-51] isPooledSlotModel matches split provider/model", () => {
  const s = state([
    { index: 1, model: "opencode-go/iceman-contributor-free", weight: 1 },
    { index: 2, model: "openrouter/meta/muse-ember-1.1:free", weight: 1 },
  ])
  assert.equal(isPooledSlotModel(s, "opencode-go", "iceman-contributor-free"), true)
  assert.equal(isPooledSlotModel(s, "openrouter", "meta/muse-ember-1.1:free"), true)
  assert.equal(isPooledSlotModel(s, "openrouter", "muse-ember-1.1:free"), false)
  assert.equal(isPooledSlotModel(s, "opencode", "nope"), false)
})

test("[US-51] claimForChildSession finds the claim targeting the child", () => {
  const own = new Map([
    ["parent:call1", { v: "explore", k: 1, m: "opencode-go/iceman", t: 0, g: "child-1" }],
    ["parent:call2", { v: "explore", k: 2, m: "opencode-go/beam", t: 0 }],
  ])
  const s = state([], own)
  assert.equal(claimForChildSession(s, "child-1")?.g, "child-1")
  assert.equal(claimForChildSession(s, "child-2"), undefined)
})
