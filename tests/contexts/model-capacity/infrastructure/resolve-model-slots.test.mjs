import test from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { resolveModelSlots } from "../../../../src/contexts/model-capacity/infrastructure/resolve-model-slots.ts"

test("resolves inline models before user files", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lacode-pool-config-"))
  try {
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, "pool.json"), JSON.stringify({ slots: [{ model: "file/model" }] }))
    const result = await resolveModelSlots({
      configDirectory: directory,
      models: { slots: [{ model: "inline/model" }], paidReserve: 9 },
    })
    assert.equal(result.slots[0].model, "inline/model")
    assert.equal(result.paidReserve, 9)
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test("pool.txt wins over pool.json and invalid text falls through to JSON", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lacode-pool-order-"))
  try {
    await writeFile(join(directory, "pool.txt"), "text/model 2")
    await writeFile(join(directory, "pool.json"), JSON.stringify({ slots: [{ model: "json/model" }] }))
    const first = await resolveModelSlots({ configDirectory: directory })
    assert.equal(first.slots[0].model, "text/model")

    await writeFile(join(directory, "pool.txt"), "invalid model-without-provider")
    const second = await resolveModelSlots({ configDirectory: directory })
    assert.equal(second.slots[0].model, "json/model")
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test("explicit modelsFile short-circuits the user config chain", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lacode-pool-explicit-"))
  try {
    const explicit = join(directory, "custom.txt")
    await writeFile(explicit, "explicit/model")
    await writeFile(join(directory, "pool.json"), JSON.stringify({ slots: [{ model: "json/model" }] }))
    const result = await resolveModelSlots({ configDirectory: directory, modelsFile: explicit })
    assert.equal(result.slots[0].model, "explicit/model")
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test("missing configuration reports a disabled pool rather than inventing model IDs", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lacode-pool-empty-"))
  try {
    const result = await resolveModelSlots({ configDirectory: directory })
    assert.equal(result.slots.length, 0)
    assert.match(result.problems.join(" "), /model dispatch remains disabled/)
  } finally { await rm(directory, { recursive: true, force: true }) }
})
