export function createWorkerCommands() {
  return {
    paused: {
      description: "Show paused, waiting, and interrupted LaCode workers for this session.",
      template: "Call lacode_status with include_terminal=false. Summarize each worker's task_id, state, agent, model, and last update. Do not resume or spawn replacement workers.",
    },
    "lacode-resume": {
      description: "Resume an existing LaCode worker using its preserved session context.",
      template: "The user wants to resume a LaCode worker. Arguments: $ARGUMENTS. Identify the exact task_id from the arguments or by calling lacode_status. If there is exactly one clearly identified paused worker, call lacode_worker_control with action=resume and that task_id. If the target is ambiguous, ask which task_id. Never create replacement work.",
    },
    "lacode-pause": {
      description: "Pause an existing LaCode worker while preserving its session context.",
      template: "Arguments: $ARGUMENTS. Identify the exact task_id from the arguments or by calling lacode_status. If exactly one worker is clearly identified, call lacode_worker_control with action=pause and that task_id. If ambiguous, ask which task_id. Do not spawn replacement work.",
    },
  }
}
