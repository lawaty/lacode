import { shouldAutoApproveYolo, applyYoloPermissionPolicy } from "../../domain/yolo-policy.ts"

export function createOpenCodePermissionPolicy(enabled: boolean) {
  return {
    applyConfig(config: Record<string, unknown>) {
      if (!enabled) return false
      return applyYoloPermissionPolicy(config)
    },
    async onPermissionAsk(
      permission: { type?: string },
      output: { status: string },
    ) {
      if (shouldAutoApproveYolo({
        enabled,
        permission: permission?.type,
        status: output.status as "ask" | "allow" | "deny",
      })) output.status = "allow"
    },
  }
}
