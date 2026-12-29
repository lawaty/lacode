import { readModeOptions, writeModeOptions } from "./opencode-config.ts"

export type ModeName = "yolo"
export type Modes = Record<ModeName, boolean>
export type ModeDefaults = Partial<Modes>

export function readModes(defaults: ModeDefaults = {}): Modes {
  try {
    const options = readModeOptions()
    return { yolo: options.yolo ?? defaults.yolo === true }
  } catch {
    return { yolo: defaults.yolo === true }
  }
}

export function writeModes(modes: Modes): void {
  writeModeOptions({ yolo: modes.yolo })
}

export function toggleMode(name: ModeName, defaults: ModeDefaults = {}): Modes {
  const current = readModes(defaults)
  const next = { ...current, [name]: !current[name] }
  writeModes(next)
  return next
}
