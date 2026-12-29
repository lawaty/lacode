import test from "node:test"
import assert from "node:assert/strict"
import { decideSessionNotification, isInternalSessionTitle, isRecognizedSessionFailure } from "../../../../src/contexts/session-experience/domain/session-notification-policy.ts"

test("completion notification is concise and suppresses internal sessions", () => {
  assert.deepEqual(decideSessionNotification({ kind: "done", sessionTitle: "Implement dispatch" }), {
    title: "Task finished", message: "Implement dispatch", urgency: "low", sound: "done",
  })
  assert.equal(isInternalSessionTitle("Cartographer (auto)"), true)
  assert.equal(decideSessionNotification({ kind: "done", sessionTitle: "Pool probe 123" }), undefined)
})

test("questions and permissions notify, except safe YOLO permissions", () => {
  assert.equal(decideSessionNotification({ kind: "question", detail: "Choose a direction" })?.urgency, "normal")
  assert.equal(decideSessionNotification({ kind: "permission", permission: "bash", yoloEnabled: true }), undefined)
  assert.equal(decideSessionNotification({ kind: "permission", permission: "task", yoloEnabled: true })?.title, "Permission needed")
})

test("recognized quota and abort failures do not create noisy error notifications", () => {
  assert.equal(isRecognizedSessionFailure("rate_limit_exceeded"), true)
  assert.equal(isRecognizedSessionFailure("The request was aborted"), true)
  assert.equal(decideSessionNotification({ kind: "error", detail: "429 quota exceeded" }), undefined)
  assert.equal(decideSessionNotification({ kind: "error", detail: "SyntaxError: unexpected token" })?.urgency, "critical")
})

test("assigns outcome-specific sounds and respects the sound opt-out", () => {
  assert.equal(decideSessionNotification({ kind: "done" })?.sound, "done")
  assert.equal(decideSessionNotification({ kind: "question" })?.sound, "question")
  assert.equal(decideSessionNotification({ kind: "permission" })?.sound, "permission")
  assert.equal(decideSessionNotification({ kind: "error", detail: "unexpected" })?.sound, "error")
  assert.equal(decideSessionNotification({ kind: "done", soundEnabled: false })?.sound, "none")
})
