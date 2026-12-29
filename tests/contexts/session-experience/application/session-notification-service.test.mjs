import test from "node:test"
import assert from "node:assert/strict"
import { createSessionNotificationService } from "../../../../src/contexts/session-experience/application/create-session-notification-service.ts"

test("applies sound preferences and normalizes legacy boolean delivery results", async () => {
  let sent
  const service = createSessionNotificationService({
    delivery: { send: async notification => { sent = notification; return true } },
    soundEnabled: () => false,
  })
  assert.deepEqual(await service.notify({ kind: "done" }), { delivered: true })
  assert.equal(sent.sound, "none")
})

test("bounds concurrent notification helpers", async () => {
  let release
  const service = createSessionNotificationService({
    delivery: { send: () => new Promise(resolve => { release = resolve }) },
    maxInFlightDeliveries: 1,
  })
  const first = service.notify({ kind: "done" })
  await Promise.resolve()
  assert.deepEqual(await service.notify({ kind: "question" }), { delivered: false })
  release(true)
  assert.deepEqual(await first, { delivered: true })
})
