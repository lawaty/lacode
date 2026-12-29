import test from "node:test"
import assert from "node:assert/strict"
import { createPrimaryPoolBuilder } from "../../../../src/contexts/model-capacity/application/build-primary-pool.ts"

test("build use case loads policy and reports aggregate parallel capacity", async () => {
  let reads = 0
  const builder = createPrimaryPoolBuilder({
    async read() {
      reads++
      return {
        poolSize: 5,
        goParallelTarget: 8,
        otherParallelTarget: 8,
        providerPolicies: {
          "opencode-go": { quotaScope: "per-model", maxSlots: 3, maxWeight: 4 },
          "provider-a": { quotaScope: "shared", maxSlots: 1, maxWeight: 2 },
          "provider-b": { quotaScope: "shared", maxSlots: 1, maxWeight: 2 },
          opencode: { quotaScope: "shared", maxSlots: 1, maxWeight: 4 },
        },
      }
    },
  })

  const result = await builder.build([
    { model: "opencode-go/a", score: 100 },
    { model: "opencode-go/b", score: 99 },
    { model: "provider-a/a", score: 98 },
    { model: "provider-b/b", score: 97 },
    { model: "opencode/free", score: 90 },
  ])

  assert.equal(reads, 1)
  assert.deepEqual(result.selectedModels, [
    "opencode-go/a",
    "opencode-go/b",
    "provider-a/a",
    "provider-b/b",
    "opencode/free",
  ])
  assert.equal(result.goParallelCapacity, 8)
  assert.equal(result.otherParallelCapacity, 2)
  assert.equal(result.totalParallelCapacity, 11)
})
