import test from "node:test"
import assert from "node:assert/strict"
import { applyYoloPermissionPolicy, shouldAutoApproveYolo } from "../../../../src/contexts/permission-policy/domain/yolo-policy.ts"

test("upgrades only YOLO permissions and preserves explicit deny and decision prompts", () => {
  const config = {
    permission: { read: "ask", bash: "ask", task: "ask", webfetch: "ask", write: "deny" },
    agent: { worker: { permission: { edit: "ask", question: "ask" } } },
  }
  assert.equal(applyYoloPermissionPolicy(config), true)
  assert.deepEqual(config.permission, {
    read: "allow", bash: "allow", external_directory: "allow", task: "ask", webfetch: "ask", write: "deny",
  })
  assert.deepEqual(config.agent.worker.permission, { edit: "allow", question: "ask" })
})

test("does not mutate disabled agents or scalar global permission", () => {
  const config = { permission: "ask", agent: { disabled: { disable: true, permission: { read: "ask" } } } }
  assert.equal(applyYoloPermissionPolicy(config), false)
  assert.equal(config.permission, "ask")
  assert.equal(config.agent.disabled.permission.read, "ask")
})

test("runtime approval requires enabled YOLO mode and never approves deny or decision permissions", () => {
  assert.equal(shouldAutoApproveYolo({ enabled: true, permission: "bash", status: "ask" }), true)
  assert.equal(shouldAutoApproveYolo({ enabled: false, permission: "bash", status: "ask" }), false)
  assert.equal(shouldAutoApproveYolo({ enabled: true, permission: "task", status: "ask" }), false)
  assert.equal(shouldAutoApproveYolo({ enabled: true, permission: "bash", status: "deny" }), false)
})
