import test from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { watchModelSlots } from "../../../../src/contexts/model-capacity/infrastructure/watch-model-slots.ts"

test("reloads model pool changes without restarting the plugin", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lacode-pool-watch-"))
  let close = () => {}
  try {
    let resolveApplied
    const applied = new Promise(resolve => { resolveApplied = resolve })
    const watcher = watchModelSlots({
      configDirectory: directory,
      debounceMs: 10,
      apply: async source => resolveApplied(source),
    })
    close = watcher.close
    await new Promise(resolve => setTimeout(resolve, 25))
    await writeFile(join(directory, "pool.txt"), "provider/updated 2")
    const source = await Promise.race([
      applied,
      new Promise((_, reject) => setTimeout(() => reject(new Error("pool reload timed out")), 2000)),
    ])
    assert.equal(source.slots[0].model, "provider/updated")
  } finally {
    close()
    await rm(directory, { recursive: true, force: true })
  }
})

test("a newer invalid pool file cancels an older deferred configuration", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lacode-pool-watch-invalid-"))
  const applied = []
  let close = () => {}
  try {
    const watcher = watchModelSlots({
      configDirectory: directory,
      debounceMs: 10,
      apply: async source => {
        applied.push(source.slots[0]?.model)
        throw new Error("capacity claim is active")
      },
    })
    close = watcher.close
    await new Promise(resolve => setTimeout(resolve, 25))
    const file = join(directory, "pool.txt")
    await writeFile(file, "provider/old")
    await new Promise(resolve => setTimeout(resolve, 60))
    await writeFile(file, "# invalid empty pool")
    await new Promise(resolve => setTimeout(resolve, 60))
    await new Promise(resolve => setTimeout(resolve, 1600))
    assert.deepEqual(applied, ["provider/old"])
  } finally {
    close()
    await rm(directory, { recursive: true, force: true })
  }
})
