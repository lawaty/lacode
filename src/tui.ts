import type { TuiPlugin, TuiPluginModule } from "@opencode-ai/plugin/tui"
import { installClipboardTui } from "./contexts/clipboard/infrastructure/tui/clipboard-tui.ts"
import { createPermissionTuiContribution } from "./contexts/permission-policy/infrastructure/tui/permission-tui.ts"
import { createSessionExperienceTuiContribution } from "./contexts/session-experience/infrastructure/tui/session-experience-tui.ts"
import { createVoiceTuiContribution } from "./contexts/voice-vocabulary/infrastructure/tui/voice-tui.ts"
import { createOpenCodePoolStatusReader } from "./contexts/model-capacity/infrastructure/tui/pool-status-reader.ts"
import { mountSidebar } from "./contexts/session-experience/infrastructure/tui/sidebar.tsx"

type LaCodeTuiOptions = {
  enabled?: boolean
  dictation?: boolean
  submit?: boolean
  maxSeconds?: number
  dictateKey?: string
  answerKey?: string
  answers?: boolean
  pauseKey?: string
}

const tui: TuiPlugin = async (api, options) => {
  const settings = (options ?? {}) as LaCodeTuiOptions
  installClipboardTui(api)
  const poolStatusReader = createOpenCodePoolStatusReader(api)
  await mountSidebar(api, settings, poolStatusReader)
  if (settings.enabled === false) return

  const contributions = [
    createPermissionTuiContribution(api),
    createSessionExperienceTuiContribution(api, { pauseKey: settings.pauseKey }),
    ...((settings.dictation !== false || settings.answers !== false) ? [createVoiceTuiContribution(api, settings)] : []),
  ]
  api.keymap.registerLayer({
    mode: "base",
    commands: contributions.flatMap(item => item.commands),
    bindings: contributions.flatMap(item => item.bindings),
  } as never)
}

const module: TuiPluginModule = { id: "lacode", tui }
export default module
