import test from "node:test"
import assert from "node:assert/strict"
import { selectPrimaryPool } from "../../../../src/contexts/model-capacity/domain/pool-selection.ts"

const candidate = (model, score = 80, context = 200_000) => ({ model, score, context })

test("prioritizes multiple independent OpenCode Go models and preserves OpenCode free as the tail", () => {
  const slots = selectPrimaryPool([
    candidate("opencode-go/a", 99),
    candidate("opencode-go/b", 98),
    candidate("opencode-go/c", 97),
    candidate("openai/a", 96),
    candidate("mistral/a", 95),
    candidate("anthropic/a", 94),
    candidate("google/a", 93),
    candidate("opencode/free-a", 92),
  ], { poolSize: 8, goParallelTarget: 8, otherParallelTarget: 8 })

  assert.deepEqual(slots.slice(0, 2).map(slot => slot.model), ["opencode-go/a", "opencode-go/b"])
  assert.deepEqual(slots.slice(-1).map(slot => slot.model), ["opencode/free-a"])
  assert.equal(slots[0].weight, 4)
  assert.equal(slots[1].weight, 4)
  assert.equal(slots.at(-1).weight, 3)
  assert.equal(slots.at(-1).bucket, "bucket:opencode")
  assert.equal(slots[0].bucket, "model:opencode-go/a")
})

test("selects different providers before a second model from an existing provider", () => {
  const slots = selectPrimaryPool([
    candidate("opencode-go/go-a", 100),
    candidate("opencode-go/go-b", 99),
    candidate("provider-a/model-1", 98),
    candidate("provider-a/model-2", 97),
    candidate("provider-b/model-1", 96),
    candidate("provider-c/model-1", 95),
    candidate("provider-d/model-1", 94),
    candidate("opencode/free", 90),
  ], {
    poolSize: 6,
    goParallelTarget: 8,
    otherParallelTarget: 8,
    providerPolicies: {
      "opencode-go": { quotaScope: "per-model", maxSlots: 3, maxWeight: 4 },
      "provider-a": { quotaScope: "per-model", maxSlots: 2, maxWeight: 2 },
      "provider-b": { quotaScope: "shared", maxSlots: 1, maxWeight: 2 },
      "provider-c": { quotaScope: "shared", maxSlots: 1, maxWeight: 2 },
      "provider-d": { quotaScope: "shared", maxSlots: 1, maxWeight: 2 },
      opencode: { quotaScope: "shared", maxSlots: 1, maxWeight: 4 },
    },
  })

  const models = slots.map(slot => slot.model)
  assert.deepEqual(models, [
    "opencode-go/go-a",
    "opencode-go/go-b",
    "provider-a/model-1",
    "provider-b/model-1",
    "provider-c/model-1",
    "opencode/free",
  ])
  assert.equal(new Set(models.map(model => model.split("/")[0])).size, 5)
})

test("does not treat multiple models in a shared provider bucket as independent slots", () => {
  const slots = selectPrimaryPool([
    candidate("opencode-go/go-a", 100),
    candidate("shared/a", 99),
    candidate("shared/b", 98),
    candidate("independent/a", 97),
    candidate("opencode/free", 96),
  ], {
    poolSize: 8,
    providerPolicies: {
      "opencode-go": { quotaScope: "per-model", maxSlots: 3, maxWeight: 4 },
      shared: { quotaScope: "shared", maxSlots: 4, maxWeight: 2 },
      independent: { quotaScope: "per-model", maxSlots: 2, maxWeight: 2 },
      opencode: { quotaScope: "shared", maxSlots: 1, maxWeight: 4 },
    },
  })

  assert.equal(slots.filter(slot => slot.model.startsWith("shared/")).length, 1)
  assert.equal(slots.find(slot => slot.model === "shared/a").bucket, "provider:shared")
})

test("allows multiple models only when provider manifest declares per-model quota windows", () => {
  const slots = selectPrimaryPool([
    candidate("opencode-go/go-a", 100),
    candidate("model-limited/a", 99),
    candidate("model-limited/b", 98),
    candidate("model-limited/c", 97),
    candidate("opencode/free", 90),
  ], {
    poolSize: 6,
    providerPolicies: {
      "opencode-go": { quotaScope: "per-model", maxSlots: 3, maxWeight: 4 },
      "model-limited": { quotaScope: "per-model", maxSlots: 2, weight: 2, maxWeight: 2 },
      opencode: { quotaScope: "shared", maxSlots: 1, maxWeight: 4 },
    },
  })

  assert.equal(slots.filter(slot => slot.model.startsWith("model-limited/")).length, 2)
  assert.deepEqual(slots.filter(slot => slot.model.startsWith("model-limited/")).map(slot => slot.weight), [2, 2])
})

test("excludes invalid, low-score, low-context, and explicitly excluded candidates", () => {
  const slots = selectPrimaryPool([
    candidate("opencode-go/good", 90, 200_000),
    candidate("provider/low-score", 20, 200_000),
    candidate("provider/low-context", 90, 20_000),
    candidate("provider/excluded", 90, 200_000),
    { model: "invalid", score: 100 },
    candidate("opencode/free", 80, 200_000),
  ], {
    poolSize: 8,
    minimumScore: 60,
    minimumContext: 100_000,
    excludedModels: new Set(["provider/excluded"]),
  })

  assert.deepEqual(slots.map(slot => slot.model), ["opencode-go/good", "opencode/free"])
})


test("respects provider aggregate parallel ceilings while selecting independent models", () => {
  const slots = selectPrimaryPool([
    candidate("opencode-go/a", 100),
    candidate("opencode-go/b", 99),
    candidate("opencode-go/c", 98),
    candidate("opencode/free", 90),
  ], {
    poolSize: 8,
    goParallelTarget: 12,
    providerPolicies: {
      "opencode-go": { quotaScope: "per-model", maxSlots: 3, maxWeight: 4, maxParallel: 6 },
      opencode: { quotaScope: "shared", maxSlots: 1, maxWeight: 4 },
    },
  })
  assert.deepEqual(slots.filter(slot => slot.model.startsWith("opencode-go/")).map(slot => slot.weight), [4]
    .concat(slots.filter(slot => slot.model.startsWith("opencode-go/")).length > 1 ? [2] : []))
})


test("does not allocate two aliases that share one explicit upstream bucket", () => {
  const slots = selectPrimaryPool([
    { ...candidate("opencode-go/a", 100), bucket: "shared-upstream" },
    { ...candidate("alias/a", 99), bucket: "shared-upstream" },
    { ...candidate("independent/a", 98), bucket: "independent" },
    candidate("opencode/free", 90),
  ], { poolSize: 8 })
  assert.deepEqual(slots.map(slot => slot.model), ["opencode-go/a", "independent/a", "opencode/free"])
})


test("uses a bounded exploration bonus for models without their own execution history", () => {
  const candidates = [
    { ...candidate("provider/known", 80), explorationConfidence: 1 },
    { ...candidate("provider/unseen", 78), explorationConfidence: 0 },
  ]
  const exploring = selectPrimaryPool(candidates, {
    poolSize: 1,
    explorationBonus: 3,
    providerPolicies: { provider: { quotaScope: "shared" } },
  })
  const conservative = selectPrimaryPool(candidates, {
    poolSize: 1,
    explorationBonus: 1,
    providerPolicies: { provider: { quotaScope: "shared" } },
  })
  assert.equal(exploring[0].model, "provider/unseen")
  assert.equal(conservative[0].model, "provider/known")
})




test("requires known context metadata when the pool policy sets a minimum", () => {
  const slots = selectPrimaryPool([
    { model: "provider/unknown-context", score: 100 },
    candidate("provider/known-context", 80, 128_000),
    candidate("opencode/free", 70, 128_000),
  ], { poolSize: 4, minimumContext: 100_000 })
  assert.deepEqual(slots.map(slot => slot.model), ["provider/known-context", "opencode/free"])
})


test("uses a provider's preferred weight when no separate maximum is declared", () => {
  const slots = selectPrimaryPool([candidate("mistral/model", 80)], {
    poolSize: 2,
    providerPolicies: { mistral: { quotaScope: "shared", maxSlots: 1, weight: 2 } },
  })
  assert.equal(slots[0].weight, 2)
})


test("allows multiple OpenCode free tail slots only when their quota domains are declared independent", () => {
  const slots = selectPrimaryPool([
    candidate("opencode-go/a", 100),
    candidate("opencode/free-a", 90),
    candidate("opencode/free-b", 89),
  ], {
    poolSize: 4,
    providerPolicies: {
      "opencode-go": { quotaScope: "per-model", maxSlots: 3, maxWeight: 4 },
      opencode: { quotaScope: "per-model", maxSlots: 2, weight: 4 },
    },
  })
  assert.deepEqual(slots.map(slot => slot.model), [
    "opencode-go/a", "opencode/free-a", "opencode/free-b",
  ])
  assert.deepEqual(slots.slice(1).map(slot => slot.weight), [4, 4])
})
