import test from "node:test"
import assert from "node:assert/strict"
import { YOLO_PERMISSION_KINDS, shouldAutoApproveYolo } from "../../../../src/contexts/permission-policy/domain/yolo-policy.ts"

test("YOLO scope is limited to filesystem and shell permission kinds", () => {
  assert.equal(YOLO_PERMISSION_KINDS.has("bash"), true)
  assert.equal(YOLO_PERMISSION_KINDS.has("read"), true)
  assert.equal(YOLO_PERMISSION_KINDS.has("task"), false)
  assert.equal(YOLO_PERMISSION_KINDS.has("question"), false)
  assert.equal(YOLO_PERMISSION_KINDS.has("webfetch"), false)
})

test("runtime approval requires enabled YOLO mode and never overrides explicit deny", () => {
  assert.equal(shouldAutoApproveYolo({ enabled: true, permission: "bash", status: "ask" }), true)
  assert.equal(shouldAutoApproveYolo({ enabled: false, permission: "bash", status: "ask" }), false)
  assert.equal(shouldAutoApproveYolo({ enabled: true, permission: "task", status: "ask" }), false)
  assert.equal(shouldAutoApproveYolo({ enabled: true, permission: "bash", status: "deny" }), false)
  assert.equal(shouldAutoApproveYolo({ enabled: true, permission: "bash", status: "allow" }), false)
})
