import test from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { FileNotificationClaimStore } from "../../../../src/contexts/session-experience/infrastructure/file-notification-claim-store.ts"

test("one-shot claims deduplicate concurrent notification events and can be released", async () => {
  const root = await mkdtemp(join(tmpdir(), "lacode-notify-"))
  try {
    const store = new FileNotificationClaimStore(root)
    assert.equal(await store.claimOnce("question:s1:q1"), true)
    assert.equal(await store.claimOnce("question:s1:q1"), false)
    await store.releaseOnce("question:s1:q1")
    assert.equal(await store.claimOnce("question:s1:q1"), true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("completion claims persist until the session starts another turn", async () => {
  const root = await mkdtemp(join(tmpdir(), "lacode-notify-"))
  try {
    const store = new FileNotificationClaimStore(root)
    assert.equal(await store.claimCompletion("s1"), true)
    await store.completeCompletion("s1")
    assert.equal(await store.claimCompletion("s1"), false)
    await store.releaseCompletion("s1")
    assert.equal(await store.claimCompletion("s1"), true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("expired one-shot claims can be acquired again", async () => {
  const root = await mkdtemp(join(tmpdir(), "lacode-notify-"))
  try {
    const store = new FileNotificationClaimStore(root)
    assert.equal(await store.claimOnce("permission:s1:p1", 1), true)
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(await store.claimOnce("permission:s1:p1", 1), true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
