import test from "node:test"
import assert from "node:assert/strict"
import { decodeRemoteNotificationCommand, encodeRemoteNotificationCommand } from "../../../../src/contexts/remote-access/domain/remote-notification.ts"

test("encodes notification fields as opaque base64url data and round-trips safely", () => {
  const notification = { title: "Build complete", message: "All tests passed", urgency: "normal" }
  const command = encodeRemoteNotificationCommand({ type: "notification", notification })
  assert.match(command, /^notify:[A-Za-z0-9_-]+$/)
  assert.deepEqual(decodeRemoteNotificationCommand(command), notification)
})

test("rejects malformed or empty remote notification payloads", () => {
  assert.equal(decodeRemoteNotificationCommand("notify:;rm -rf"), undefined)
  assert.throws(() => encodeRemoteNotificationCommand({ type: "notification", notification: { title: "", message: "x", urgency: "normal" } }))
})

test("round-trips bounded action and sound metadata for permission notifications", () => {
  const notification = {
    title: "Permission needed",
    message: "bash: npm test",
    urgency: "normal",
    requestIDs: ["permission-1", "permission-2"],
    sessionID: "session-1",
    sound: "permission",
  }
  const command = encodeRemoteNotificationCommand({ type: "notification", notification })
  assert.deepEqual(decodeRemoteNotificationCommand(command), notification)
})
