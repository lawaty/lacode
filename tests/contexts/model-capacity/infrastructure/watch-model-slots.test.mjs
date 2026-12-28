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
