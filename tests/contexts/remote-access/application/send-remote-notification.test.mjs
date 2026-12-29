import test from "node:test"
import assert from "node:assert/strict"
import { sendRemoteNotification } from "../../../../src/contexts/remote-access/application/send-remote-notification.ts"

test("sends structured notification data through the remote transport", async () => {
  let sent
  const result = await sendRemoteNotification({
    endpoint: { user: "desktop", host: "workstation", port: 10022, identityFile: "/key", connectTimeoutMs: 500 },
    transport: { execute: async (_endpoint, command) => {
      sent = command
      return { ok: true, timedOut: false, stdout: Buffer.alloc(0), stderr: "" }
    } },
    notification: { title: "Worker done", message: "Task complete", urgency: "normal" },
  })
  assert.deepEqual(result, { delivered: true })
  assert.deepEqual(sent, { type: "notification", notification: { title: "Worker done", message: "Task complete", urgency: "normal" } })
})

test("waits for and returns a validated permission action", async () => {
  let options
  const result = await sendRemoteNotification({
    endpoint: { user: "desktop", host: "workstation", port: 10022, identityFile: "/key", connectTimeoutMs: 500 },
    transport: { execute: async (_endpoint, _command, callOptions) => {
      options = callOptions
      return { ok: true, timedOut: false, stdout: Buffer.from("always\\n"), stderr: "" }
    } },
    notification: { title: "Permission needed", message: "bash", urgency: "normal", requestIDs: ["p1"], sessionID: "s1" },
  })
  assert.equal(options.timeoutMs, 10 * 60_000 + 30_000)
  assert.deepEqual(result, { delivered: true, action: "always" })
})
