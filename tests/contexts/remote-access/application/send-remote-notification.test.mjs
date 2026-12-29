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
  assert.equal(result, true)
  assert.deepEqual(sent, { type: "notification", notification: { title: "Worker done", message: "Task complete", urgency: "normal" } })
})
