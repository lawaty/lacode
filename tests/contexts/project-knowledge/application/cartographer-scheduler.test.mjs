import test from "node:test"
import assert from "node:assert/strict"
import { MAP_SPECS } from "../../../../src/contexts/project-knowledge/domain/map-contract.ts"
import { createCartographerScheduler } from "../../../../src/contexts/project-knowledge/application/create-cartographer-scheduler.ts"

function repository() {
  const maps = new Map()
  for (const spec of MAP_SPECS) {
    maps.set(spec.file, "# " + spec.file + "\n" + Array.from({ length: 3 }, (_, index) =>
      "- [binding] " + spec.file + " rule " + index + " remains an operative repository constraint. — See `src.ts` (verified 2026-12-20)",
    ).join("\n") + "\n")
  }
  maps.set("vocab.md", "# Vocabulary\n")
  return {
    readMap: async file => maps.get(file),
    writeMap: async (file, text) => maps.set(file, text),
    resolveSource: async () => ({ exists: true, modifiedAt: 0, text: "source code" }),
    ensureVocabulary: async () => false,
  }
}

test("Cartographer scheduling captures a snapshot and advances it only after a valid completion", async () => {
  const repo = repository()
  const snapshot = { "src.ts": "10:1" }
  const marked = []
  const dispatched = []
  const scheduler = createCartographerScheduler({
    repository: repo,
    changes: {
      capture: async () => snapshot,
      changedFiles: async (_limit, captured) => captured === snapshot ? ["src.ts"] : [],
      markSnapshot: async (value, files) => marked.push({ value, files }),
    },
    dispatcher: {
      dispatch: async input => { dispatched.push(input); return { kind: "dispatched", taskId: "child" } },
    },
    workers: { hasActiveCartographer: async () => false },
  })
  const scheduled = await scheduler.schedule("parent")
  assert.equal(scheduled.kind, "dispatched")
  assert.equal(dispatched[0].mode, "update")
  assert.equal(marked.length, 0)
  const completed = await scheduler.complete("child", "idle")
  assert.equal(completed.audit.ok, true)
  assert.equal(marked.length, 1)
  assert.equal(marked[0].value, snapshot)
  assert.deepEqual(marked[0].files, ["src.ts"])
})

test("Cartographer does not dispatch concurrent map writers", async () => {
  const scheduler = createCartographerScheduler({
    repository: repository(),
    changes: { capture: async () => ({}), changedFiles: async () => ["src.ts"], markSnapshot: async () => {} },
    dispatcher: { dispatch: async () => ({ kind: "dispatched", taskId: "child" }) },
    workers: { hasActiveCartographer: async () => true },
  })
  const result = await scheduler.schedule("parent")
  assert.equal(result.kind, "skipped")
})

test("manual Cartographer review forces a run and carries its focus", async () => {
  const dispatched = []
  const scheduler = createCartographerScheduler({
    repository: repository(),
    changes: { capture: async () => ({}), changedFiles: async () => [], markSnapshot: async () => {} },
    dispatcher: { dispatch: async input => { dispatched.push(input); return { kind: "dispatched", taskId: "manual-child" } } },
    workers: { hasActiveCartographer: async () => false },
    enabled: false,
  })
  const result = await scheduler.manual("parent", "review", "quota and dispatch boundaries")
  assert.equal(result.kind, "dispatched")
  assert.equal(dispatched[0].mode, "review")
  assert.equal(dispatched[0].focus, "quota and dispatch boundaries")
})

test("failed or stopped Cartographer runs release the scheduler slot without acknowledging changes", async () => {
  let marked = 0
  const scheduler = createCartographerScheduler({
    repository: repository(),
    changes: {
      capture: async () => ({ "src.ts": "changed" }),
      changedFiles: async () => ["src.ts"],
      markSnapshot: async () => { marked++ },
    },
    dispatcher: { dispatch: async () => ({ kind: "dispatched", taskId: "failed-child" }) },
    workers: { hasActiveCartographer: async () => false },
  })
  await scheduler.schedule("parent")
  const completed = await scheduler.complete("failed-child", "failed")
  assert.equal(completed.audit.ok, true)
  assert.equal(marked, 0)
  const retry = await scheduler.schedule("parent")
  assert.equal(retry.kind, "dispatched")
})

test("audit failures release the scheduler lease without acknowledging the snapshot", async () => {
  const repo = repository()
  const readMap = repo.readMap
  let failAudit = false
  repo.readMap = async file => {
    if (failAudit) throw new Error("temporary audit read failure")
    return readMap(file)
  }
  const dispatched = []
  const scheduler = createCartographerScheduler({
    repository: repo,
    changes: {
      capture: async () => ({ "src.ts": "changed" }),
      changedFiles: async () => ["src.ts"],
      markSnapshot: async () => { throw new Error("must not acknowledge failed audit") },
    },
    dispatcher: { dispatch: async () => { dispatched.push(true); return { kind: "dispatched", taskId: "child" } } },
    workers: { hasActiveCartographer: async () => false },
  })
  await scheduler.schedule("parent")
  failAudit = true
  await assert.rejects(() => scheduler.complete("child", "failed"), /temporary audit read failure/)
  failAudit = false
  const retry = await scheduler.schedule("parent")
  assert.equal(retry.kind, "dispatched")
  assert.equal(dispatched.length, 2)
})
