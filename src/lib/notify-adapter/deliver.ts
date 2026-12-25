// The ONE interface that fires a notification locally.
//
// Showing the popup and playing its sound are one atomic operation: the sound
// belongs to the notification that is actually rendered, never to a separate
// channel that can fire on its own. When no popup channel is available (the
// `none` adapter) nothing is raised at all -- no popup and no sound.
//
// The adapters own the popup; this module owns the pairing, so every caller
// that fires a notification (local, SSH receiver, `lacode notify`) goes through
// the same rule.
//
// This module is pure: it imports nothing from `src/tunnel` or `src/plugins`.

import { selectAdapter } from "./registry.ts"
import { playSound } from "./sound.ts"
import { normalizeSound, safeRequestId } from "./text.ts"
import type { AdapterContext, AdapterResult, NotifyRequest } from "./types.ts"

/**
 * Fire one notification: show the popup and play its sound as one operation.
 *
 * The sound only accompanies a popup that is actually shown:
 * - `none` adapter (no desktop channel): neither the popup nor the sound fires.
 * - An adapter that renders its own sound (`capabilities().integratedSound`,
 *   or a result reporting `soundHandled`) owns the tone; the shared player
 *   stays silent so it is not played twice.
 * - A quick popup reports success before the shared player fires, so a failed
 *   popup stays silent.
 * - An actionable popup (`requestID` present) blocks until the user answers,
 *   so its chime starts with the popup rather than waiting for the click.
 */
export function deliverNotification(request: NotifyRequest, ctx: AdapterContext = {}): AdapterResult {
  const platform = ctx.platform ?? process.platform
  const { adapter } = selectAdapter({ ...ctx, platform })
  // No popup channel: raise nothing, including the sound. A tone without a
  // popup is the exact decoupling this interface exists to remove.
  if (adapter.id === "none") return adapter.notify(request, ctx)

  const sound = normalizeSound(request.sound)
  if (sound === "none" || adapter.capabilities().integratedSound) {
    return adapter.notify(request, ctx)
  }

  const actionable = safeRequestId(request.requestID) !== undefined && adapter.capabilities().actions
  if (actionable) {
    // An actionable popup blocks inside the adapter until the user answers, so
    // the chime has to start with the popup, not after the answer.
    playSound(sound, platform)
    return { ...adapter.notify(request, ctx), soundHandled: true }
  }

  const result = adapter.notify(request, ctx)
  if (!result.ok || result.soundHandled) return result
  playSound(sound, platform)
  return { ...result, soundHandled: true }
}
