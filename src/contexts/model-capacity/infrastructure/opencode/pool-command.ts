export function createPoolCommand() {
  return {
    description: "Show live LaCode model pool capacity, slot states, and cooldowns.",
    template: "Call lacode_pool_status and present a concise table with model, role, state, active/max sessions, remaining capacity, and cooldown time. Explain any unavailable reason. Do not infer or invent slot state.",
  }
}
