import type { TuiPluginApi } from "@opencode-ai/plugin/tui"
import { runPauseSubagent } from "./pause.ts"

export function createSessionExperienceTuiContribution(api: TuiPluginApi, options: { pauseKey?: string } = {}) {
  return {
    commands: [{
      name: "lacode.pause",
      title: "LaCode: pause active sub-agent",
      category: "LaCode",
      namespace: "palette",
      slashName: "pause",
      run: () => runPauseSubagent(api, options.pauseKey ?? "Alt+P"),
    }],
    bindings: [{
      key: options.pauseKey ?? "alt+p",
      cmd: "lacode.pause",
      desc: "Pause active LaCode/native sub-agent",
    }],
  }
}
