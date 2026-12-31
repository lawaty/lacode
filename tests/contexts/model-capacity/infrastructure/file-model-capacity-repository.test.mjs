import test from "node:test"
import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { FileModelCapacityRepository } from "../../../../src/contexts/model-capacity/infrastructure/file-model-capacity-repository.ts"
import { parseSlots } from "../../../../src/contexts/model-capacity/domain/slot.ts"

test("capacity state persists globally across repository instances", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lacode-capacity-"))
  try {
    const first = new FileModelCapacityRepository(directory)
    await first.transact(state => {
      state.slots = parseSlots({ slots: [{ model: "provider/a", bucket: "shared" }] }).slots
      state.claims.push({
        id: "claim-1", slotIndex: 1, model: "provider/a", quotaBucket: "shared",
        ownerSession: "parent", workerSession: "child", acquiredAt: 1, heartbeatAt: 1,
        processId: "test", lastResort: false,
      })
    })
    const reopened = new FileModelCapacityRepository(directory)
    const state = await reopened.load()
    assert.equal(state.slots[0].model, "provider/a")
    assert.equal(state.claims[0].workerSession, "child")
    assert.equal(state.version, 3)
    assert.ok(state.operational)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test("concurrent capacity transactions do not overwrite one another", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lacode-capacity-lock-"))
  try {
    const repository = new FileModelCapacityRepository(directory)
    await Promise.all(Array.from({ length: 12 }, (_, index) =>
      repository.transact(state => { state.paidSpend.cents += index + 1 }),
    ))
    assert.equal((await repository.load()).paidSpend.cents, 78)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test("migrates version-one spend windows into rolling usage events and initializes telemetry", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lacode-capacity-migration-"))
  try {
    const stateDirectory = join(directory, "state", "lacode")
    await mkdir(stateDirectory, { recursive: true })
    await writeFile(join(stateDirectory, "model-capacity.json"), JSON.stringify({
      version: 1, slots: [], claims: [],
      quota: { cooldowns: {}, strikes: {}, quarantined: [] },
      paidSpend: { windowStart: 100, cents: 25 },
    }))
    const repository = new FileModelCapacityRepository(join(directory, "state"))
    const state = await repository.load()
    assert.equal(state.version, 3)
    assert.deepEqual(state.paidSpendEvents, [{ at: 100, cents: 25 }])
    assert.deepEqual(state.operational.models, {})
    assert.deepEqual(state.quota.quarantinedSlots, [])
  } finally { await rm(directory, { recursive: true, force: true }) }
})
