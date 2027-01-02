import {
  AUTH_FAILURE_COOLDOWN_MS,
  AUTH_FAILURE_REASON,
  clearCooldowns,
  clearQuarantine,
  FALLBACK_SLOTS,
  isAbortText,
  isAuthFailureText,
  isDailyQuotaReason,
  isLimitText,
  isModelMissingText,
  isQuotaReason,
  limitReason,
  markProbe,
  MODEL_MISSING_COOLDOWN_MS,
  MODEL_MISSING_REASON,
  pickSlot,
  PREFLIGHT_TIMEOUT_REASON,
  providerOf,
  readLimits,
  recordStrike,
  routingSlots,
  snapshot,
  splitModel,
  statedCooldown,
  underCeiling,
  unmarkProbe,
  type Slot,
  type Snapshot,
  type State,
} from "./pool.ts"

/**
 * Route preflight: ask a candidate one word under a short deadline before
 * committing a spawn to it. A slot that refuses would have refused the spawn
 * too, and it refuses in under a second without creating a child session,
 * aborting it, or returning an error to the caller.
 *
 * The budget is deliberately bounded so a slow provider cannot hold a spawn:
 * two 6s timeouts exhaust the 12s budget, and a third candidate is never asked.
 */
export const PREFLIGHT_TIMEOUT_MS = 6_000
export const PREFLIGHT_BUDGET_MS = 12_000
export const PREFLIGHT_MAX_PROBES = 3
/**
 * How long a successful answer is trusted without asking again. A failed task
 * or a recorded strike deletes the entry immediately, so the TTL only ever
 * suppresses probes for models that genuinely answered.
 */
export const PREFLIGHT_TTL_MS = 2 * 60 * 1000
/**
 * How long a timed-out prompt may still surface a provider refusal after the
 * deadline. opencode retries upstream before returning a rate-limit error, so
 * the refusal can arrive just past a short preflight deadline.
 */
export const PROBE_POST_DEADLINE_GRACE_MS = 2_000

// A probe session's provider refusal arrives as an event long before
// session.prompt() settles, because opencode retries the failed request
// internally. Record it against the session id so probeOne can settle at once
// with the real error text instead of burning its deadline and misreporting a
// fast 429/invalid-request as a silent timeout.
const probeFeedback = new Map<string, (text: string) => void>()

/** Deliver a provider error observed on a probe session to the probe awaiting it. */
export const noteProbeError = (sessionID: string, text: string): boolean => {
  const waiter = probeFeedback.get(sessionID)
  if (!waiter) return false
  waiter(text)
  return true
}

// Probes a cooled model by actually USING it.
//
// The cooldown files are a COMPUTED GUESS about when a provider reopens. A
// provider-wide quota runs on a curve that reaches six hours, and a window guessed
// long is a slot that stays out of the pool long after the provider recovered —
// while every delegated spawn queues behind the survivors. Nothing in the pool can
// tell the difference, because the only evidence it has is the failure it already
// recorded.
//
// So this asks the provider instead: one real request, on that exact model, with a
// prompt whose cheapest possible answer is one word. That is a fact where the
// cooldown was an inference. It settles the only question that matters — can this
// slot be used right now — and it is the whole reason this module exists rather
// than a timer that un-benches models on schedule.
//
// It matters most for the case where the cooldown is exactly right: a provider's
// daily quota really is spent, the model really is unusable, and the answer that
// comes back is "still limited" rather than a guess about when that stops. Equally,
// it is what lets a QUOTA RESET BY HAND IN THE PROVIDER'S OWN CONSOLE take effect
// without waiting out the window the plugin guessed for it.
//
// What a probe never does:
//
//   * count its own failure as evidence. A probe that 429s re-cooling the model a
//     little further every cycle would drive the window to the six-hour cap and
//     make the model unrecoverable by any probe at all — the opposite of the point.
//     So the strike recorder ignores probe sessions (see State.probes), and a
//     failed probe leaves the existing window alone. The ONE thing it may update is
//     a window the provider itself stated ("resets in 12min"), because that is the
//     provider correcting us rather than us guessing again. The exception is a
//     model the provider does not serve at all ("Model not found"): that is not a
//     guess about recovery, it is the provider saying the id is gone, so it is
//     benched for the quota cap instead of being re-probed every cycle.
//   * bench a whole provider. One 429 from one probe request says nothing about the
//     other slots on that provider, so the provider-wide path is skipped for probe
//     sessions too (see the note on State.probes).
//   * hold a slot. A probe is not work: it acquires no claim, never counts as load,
//     and is deleted as soon as it answers. It is a question, not a task.
//
// Probes run ONE AT A TIME. probeCooling() asks only about models that are
// actually cooling; probeModels() is the validation path and asks about explicit
// slots, cooling or not. Firing several requests at once is how a pool gets
// itself rate-limited in the first place.

// The prompt is the cheapest honest probe there is, and `system` REPLACES the
// agent's own rather than appending to it — the point is to pay a handful of tokens
// per check, not to ship a subagent's instructions to a provider to learn whether
// it is awake. No `agent` is named, so no pooled agent definition and no claim is
// involved. `noReply` is deliberately NOT set: an unanswered reply is the one
// outcome this must not mistake for success.
const PROBE_SYSTEM = "You are a connection health check. Reply with the single word: ok"
const PROBE_PROMPT = "ok"

/**
 * How long one probe may take before it counts as no answer.
 *
 * A provider that still has quota answers in seconds. A rate-limited one does not
 * answer at all: opencode retries upstream before it surfaces the error, so the
 * request can sit for minutes while it exhausts its own retry budget. Without a
 * deadline a single probe could hold the run open long enough to overlap the next
 * one, which is why this bounds it and why the run is also guarded by `probing`.
 */
export const PROBE_TIMEOUT_MS = 45_000

/** Cooling records are only probed once they are within this many ms of expiry. */
export const NEAR_RESET_PROBE_MS = 15 * 60_000

export const REASON_UNRESPONSIVE = "no answer"

/** What one probe settled. */
export type ProbeOutcome = {
  model: string
  /** True only when the model actually produced a reply. */
  ok: boolean
  /** Why it is reported this way: "answered", or the failure in a few words. */
  reason: string
  /** How much of its cooldown was left when the probe started. */
  hadSeconds: number
  /** What is left after the probe. Zero means it answered and was re-admitted. */
  leftSeconds: number
  kind: "answered" | "benched" | "cooling"
  strikes?: number
}

export type ProbeReport = {
  /** Every model this run touched, in probe order. */
  outcomes: ProbeOutcome[]
  /** Models that answered and are back in the pool. */
  cleared: string[]
  /** Models still limited after the probe, with the window they kept. */
  kept: string[]
  /** Models the provider says it does not serve; benched for the quota cap. */
  missing: string[]
  /** True when anything at all changed — what a report is worth sending for. */
  changed: boolean
}

// Only what a probe uses, so a test can hand this a stub instead of a server. The
// cast at the call site is the honest boundary: opencode's client is generated from
// the server's own routes, and a probe must never be able to break because a route
// grew a field.
export type ProbeClient = {
  session: {
    create: (options: unknown) => Promise<{ data?: { id?: string } }>
    prompt: (options: unknown) => Promise<{ error?: unknown; data?: { info?: { error?: unknown } } }>
    abort: (options: unknown) => Promise<unknown>
    delete: (options: unknown) => Promise<unknown>
  }
}

export type ProbeOptions = {
  state: State
  directory: string
  /** Narrow the run to these models. Omit to probe every model that is cooling. */
  models?: string[]
  timeoutMs?: number
  /** Total wall-clock the run may spend, across every model it asks. */
  budgetMs?: number
  /**
   * Record ANY failure as a short cooldown, not just the ones the provider
   * states. The cooling probe leaves an unknown failure alone (a probe must not
   * lengthen a cooldown); route preflight is the opposite question — "may this
   * slot take a spawn right now?" — so a refusal of any kind must bench it.
   */
  benchFailures?: boolean
  /**
   * How long to wait after a route-preflight deadline for the aborted prompt to
   * surface a late provider refusal. Defaults to PROBE_POST_DEADLINE_GRACE_MS;
   * 0 disables the grace.
   */
  graceMs?: number
  /** Injected clock, so a test can age a cooldown without waiting for it. */
  now?: () => number
}

/** The failure as the pool already understands it: one string to match and parse. */
const failureText = (error: unknown): string => {
  if (error === undefined || error === null) return ""
  if (typeof error === "string") return error
  try {
    return JSON.stringify(error) ?? String(error)
  } catch {
    return String(error)
  }
}

/**
 * A failed probe's reason, shortened to a word or two.
 *
 * This lands in a toast and a log line, so it reuses the pool's own vocabulary —
 * the same matcher limit detection uses — instead of inventing a second spelling of
 * "rate limited" that nobody would be able to grep for.
 */
const shortReason = (text: string): string => {
  if (!text) return "failed"
  if (isModelMissingText(text)) return MODEL_MISSING_REASON
  if (isAuthFailureText(text)) return AUTH_FAILURE_REASON
  return limitReason(text) ?? (isLimitText(text) ? "limit" : "failed")
}

/** Probe one model and settle its cooldown. Never throws. */
const probeOne = async (client: ProbeClient, opts: ProbeOptions, model: string, leftSeconds: number): Promise<ProbeOutcome> => {
  const { state: s, directory } = opts
  const { provider, id: modelID } = splitModel(model)
  // A quota-exhausted model keeps its quota cooldown on a failed probe: the
  // reset is a provider boundary, not a guess a probe may shorten.
  const existingStrike = readLimits(s).get(model)
  const wasQuota =
    existingStrike?.cause === "quota" ||
    existingStrike?.cause === "daily-quota" ||
    isQuotaReason(existingStrike?.reason ?? "") ||
    isDailyQuotaReason(existingStrike?.reason ?? "")
  const settle = (ok: boolean, reason: string, left: number, kind: "answered" | "benched" | "cooling", strikes?: number): ProbeOutcome => ({
    model,
    ok,
    reason,
    hadSeconds: leftSeconds,
    leftSeconds: left,
    kind,
    strikes,
  })

  const created = await client.session
    .create({ body: { title: `pool probe (${model})` }, query: { directory } })
    .then((r) => r?.data?.id)
    .catch(() => undefined)
  if (!created) return settle(false, "no probe session", leftSeconds, "cooling")

  // Registered before the prompt, not after: the failure this is watching for
  // arrives as an event, and an event for a session that is not yet marked would be
  // counted as real work.
  markProbe(s, created)
  // Deliberately NOT unref'd: this timer is what unblocks the await below, so
  // unref'ing it would let an otherwise-idle process exit with a probe in flight.
  // It is always cleared in the finally, on every path.
  let timer: ReturnType<typeof setTimeout> | undefined
  let earlyFeedback: Promise<{ error: string }> | undefined
  try {
    const timeoutMs = opts.timeoutMs ?? PROBE_TIMEOUT_MS
    const clock = opts.now ?? Date.now
    let timedOut = false

    // The deadline RACES the request rather than merely arming an abort. A rate-limited
    // request does not fail — it hangs, because opencode retries upstream before it
    // surfaces the error — so awaiting the prompt alone would hold this run open for
    // however long the provider's own retry budget takes, and the next pass would
    // overlap it. Aborting is still the right thing to do at the deadline; the race is
    // what makes the run move on.
    const deadline = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => {
        timedOut = true
        void client.session.abort({ path: { id: created }, query: { directory } }).catch(() => {})
        resolve(undefined)
      }, timeoutMs)
    })
    earlyFeedback = new Promise<{ error: string }>((resolve) => {
      probeFeedback.set(created, (text) => {
        // Stop opencode's internal retry loop as soon as the provider's real
        // refusal is observed; the error text is the settlement.
        void client.session.abort({ path: { id: created }, query: { directory } }).catch(() => {})
        resolve({ error: text })
      })
    })
    // A throw is still an answer — the request did not complete — and attaching the
    // rejection handler here is what keeps an abandoned post-deadline rejection from
    // surfacing as an unhandled one.
    const answer = client.session
      .prompt({
        path: { id: created },
        query: { directory },
        body: {
          model: { providerID: provider, modelID },
          system: PROBE_SYSTEM,
          parts: [{ type: "text", text: PROBE_PROMPT }],
        },
      })
      .then(
        (result) => result,
        (error) => ({ error }),
      )

    let result = await Promise.race([answer, deadline, earlyFeedback])

    // opencode retries a rate-limited prompt upstream before surfacing the
    // error, so a provider that has already refused can still land just past
    // the short preflight deadline. Give the aborted prompt a brief grace: a
    // late refusal with real error text is classified from that text (quota,
    // overload, ...), not misread as silence. A late abort/cancel text or an
    // empty grace keeps the silent-timeout path.
    if (timedOut && opts.benchFailures && result === undefined) {
      const budgetLeft =
        typeof opts.budgetMs === "number" && Number.isFinite(opts.budgetMs) ? opts.budgetMs - timeoutMs : PROBE_POST_DEADLINE_GRACE_MS
      const graceMs = Math.min(opts.graceMs ?? PROBE_POST_DEADLINE_GRACE_MS, Math.max(0, budgetLeft))
      if (graceMs > 0) {
        const late = await Promise.race([
          answer,
          new Promise<undefined>((resolve) => {
            setTimeout(() => resolve(undefined), graceMs)
          }),
        ])
        if (late !== undefined) {
          const lateText = failureText(late?.error ?? late?.data?.info?.error)
          if (lateText.trim() !== "" && !isAbortText(lateText)) result = late
        }
      }
    }

    // prompt() resolves when the turn ends, including when it ends in an abort or an
    // error, so a resolved promise is NOT a working model. Both shapes are checked,
    // the same way the cartographer checks its own run.
    const failure = result?.error ?? result?.data?.info?.error
    if (!timedOut && failure === undefined && result?.data?.info !== undefined) {
      // It answered. This is the fact the whole module exists to obtain.
      clearCooldowns(s, [model])
      // An answer also lifts a trigger-2 quarantine; the 15m probe is a faster
      // recovery path than waiting for the 12h refresh.
      clearQuarantine(s, [model])
      // Only route preflight (benchFailures) proves the slot is usable for a
      // spawn right now. A background cooldown re-check clears the cooldown but
      // must not grant the TTL trust that skips route preflight.
      if (opts.benchFailures) s.verifiedAt.set(model, clock())
      return settle(true, "answered", 0, "answered")
    }

    const text = failureText(failure)
    let kind: "benched" | "cooling" = "cooling"
    let strikes: number | undefined
    if (isModelMissingText(text)) {
      // The provider does not serve this model id. Unlike a quota this does not
      // lift on its own, so bench it for the quota cap instead of leaving a dead
      // slot in the pool; a later probe re-admits it if it comes back.
      // A daily-exhausted model keeps its daily cooldown: do not overwrite it.
      if (!wasQuota) {
        const recorded = recordStrike(s, model, MODEL_MISSING_REASON, MODEL_MISSING_COOLDOWN_MS)
        strikes = recorded?.strikes
        kind = "benched"
      }
    } else if (isAuthFailureText(text)) {
      // A bad credential does not lift on its own; bench it for the cap like a
      // withdrawn model id, and let a later probe re-admit it once the key is fixed.
      // A daily-exhausted model keeps its daily cooldown: do not overwrite it.
      if (!wasQuota) {
        const recorded = recordStrike(s, model, AUTH_FAILURE_REASON, AUTH_FAILURE_COOLDOWN_MS, undefined, undefined, text)
        strikes = recorded?.strikes
        kind = "benched"
      }
    } else if (text === "") {
      // No answer at all: there is no stated window to read and nothing that
      // expires on its own, so bench it with the generic backoff (60s, doubling,
      // 15min cap). Without this write an unresponsive model is never in the
      // cooling map, and the router re-selects it on every spawn forever.
      // A daily-exhausted model keeps its daily cooldown: do not overwrite it.
      if (!wasQuota) {
        if (timedOut && opts.benchFailures) {
          // Route preflight runs under a seconds-long deadline, not the cooling
          // probe's 45s: a slow free model may still be answering, and a
          // rate-limited provider hangs inside opencode's upstream retries
          // instead of refusing. A timeout is not a provider failure: do NOT
          // persist a shared cooldown. pickWorkingSlot skips this model only for
          // the current attempt; the next spawn retries the earlier slot in order.
          kind = "cooling"
        } else {
          const recorded = recordStrike(s, model, REASON_UNRESPONSIVE, 0, undefined, undefined, text)
          strikes = recorded?.strikes
          kind = "benched"
        }
      }
    } else {
      // A window the provider STATED is the provider correcting a guess, so it is
      // worth recording. Anything else leaves the existing window exactly as it was:
      // a probe must never lengthen a cooldown, or the model it is checking could
      // never pass the check.
      // A daily-exhausted model keeps its daily cooldown: do not overwrite it.
      const stated = statedCooldown(text)
      if (stated !== undefined) {
        if (!wasQuota) {
          const recorded = recordStrike(s, model, shortReason(text), stated, undefined, undefined, text)
          strikes = recorded?.strikes
        }
      } else if (opts.benchFailures) {
        // Route preflight: this slot refused a spawn-shaped request, so bench it
        // on the ordinary short curve. The cooling probe keeps the old window;
        // there is no window to keep here, and re-asking on the next spawn would
        // reintroduce the round trip preflight exists to remove.
        if (!wasQuota) {
          const recorded = recordStrike(s, model, shortReason(text), 0, undefined, undefined, text)
          strikes = recorded?.strikes
          kind = "benched"
        }
      } else if (
        wasQuota &&
        existingStrike?.daily !== true &&
        existingStrike?.cause !== "daily-quota" &&
        isLimitText(text)
      ) {
        // Cooling/manual probe confirmed the provider is still rate-limiting a
        // non-daily quota record, but gave no parseable window. Re-arm a fresh
        // quota cooldown instead of letting the old near-expiry window lapse and
        // re-select the slot into the same 429 loop. Success still clears above;
        // non-limit failures and daily records remain untouched.
        const recorded = recordStrike(s, model, shortReason(text), undefined, "quota", undefined, text)
        strikes = recorded?.strikes
        kind = "cooling"
      }
    }
    const still = readLimits(s).get(model)
    return settle(
      false,
      text.trim() !== ""
        ? shortReason(text)
        : timedOut && opts.benchFailures
          ? PREFLIGHT_TIMEOUT_REASON
          : timedOut
            ? `no answer in ${Math.round(timeoutMs / 1000)}s`
            : shortReason(text),
      still && still.until > clock() ? Math.ceil((still.until - clock()) / 1000) : 0,
      kind,
      strikes,
    )
  } finally {
    if (timer) clearTimeout(timer)
    probeFeedback.delete(created)
    // Delete BEFORE unmarking, and keep the mark if the delete fails.
    //
    // The mark is what tells every other hook that this session is not work: limit
    // detection skips its failures, and the cartographer's idle trigger skips the
    // session going idle. It has to hold for the WHOLE life of the session, and
    // dropping it first leaves a window in which the session still exists but no
    // longer identifies itself — an idle event landing there starts a context run
    // nobody asked for. Once the delete succeeds nothing can emit for the session
    // again, so the mark can go; if the delete fails the session outlives the mark,
    // which is the safe way round: a stale id in the set costs a few bytes, while a
    // probe mistaken for real work costs a slot and an edit of the map.
    //
    // The session itself is a question that has been answered; leaving it would put
    // a "pool probe" row in the user's session list on every cycle.
    const deleted = await client.session
      .delete({ path: { id: created }, query: { directory } })
      .then(() => true, () => false)
    if (deleted) unmarkProbe(s, created)
  }
}

/**
 * Probe the given models whether or not they are cooling: the slot VALIDATION
 * path.
 *
 * probeCooling() asks "has this benched model recovered?". This asks "does this
 * slot's model still exist?", which is the question a changed slot table poses.
 * A healthy model answers and nothing changes; a cooling one is re-admitted; a
 * model the provider does not serve is benched (see probeOne). It shares the
 * `s.probing` guard with probeCooling, so the two can never run together.
 */
export async function probeModels(client: ProbeClient, opts: ProbeOptions & { models: string[] }): Promise<ProbeReport> {
  const s = opts.state
  const now = opts.now ?? Date.now
  const empty: ProbeReport = { outcomes: [], cleared: [], kept: [], missing: [], changed: false }
  if (s.probing) return empty
  const models = [...new Set(opts.models)]
  if (models.length === 0) return empty

  const cooling = readLimits(s)
  const at = now()
  const wasCooling = new Set([...cooling.values()].filter((strike) => strike.until > at).map((strike) => strike.model))

  s.probing = true
  const outcomes: ProbeOutcome[] = []
  try {
    for (const model of models) {
      const strike = cooling.get(model)
      outcomes.push(await probeOne(client, opts, model, strike && strike.until > at ? Math.ceil((strike.until - at) / 1000) : 0))
    }
  } finally {
    s.probing = false
    s.lastProbe = Date.now()
  }

  // `cleared` is only the models that were ACTUALLY benched before the run: a
  // healthy model answering is not a change, so it must not be reported as one.
  const reAdmitted = outcomes.filter((o) => o.ok && wasCooling.has(o.model)).map((o) => o.model)
  const missing = outcomes.filter((o) => o.reason === MODEL_MISSING_REASON).map((o) => o.model)
  const stillLimited = outcomes.filter((o) => !o.ok && o.reason !== MODEL_MISSING_REASON)
  return {
    outcomes,
    cleared: reAdmitted,
    kept: stillLimited.map((o) => o.model),
    missing,
    changed: reAdmitted.length > 0 || missing.length > 0 || stillLimited.some((o) => o.leftSeconds !== o.hadSeconds),
  }
}

/**
 * Ask the given models in order until one answers: the ROUTE PREFLIGHT path.
 *
 * This is the same question a routing decision needs and the same request the
 * cooling probe sends, with two differences. It stops at the first answer,
 * because the caller only needs one usable slot, and it is bounded by a total
 * budget as well as a per-request deadline, because this run sits inside a
 * spawn the caller is waiting on rather than on a background timer.
 *
 * Failures bench the model (`benchFailures`) so the next spawn skips it without
 * asking again. On success the model is marked verified, which is what lets a
 * healthy pool skip preflight for the next TTL window.
 *
 * Returns an empty list when a background probe is already in flight: a spawn
 * must not queue behind the fifteen-minute pass.
 */
export async function probeFirst(
  client: ProbeClient,
  opts: ProbeOptions & { models: string[] },
): Promise<ProbeOutcome[]> {
  const s = opts.state
  const now = opts.now ?? Date.now
  if (s.probing) return []
  const models = [...new Set(opts.models)]
  if (models.length === 0) return []
  const cooling = readLimits(s)
  const at = now()
  const perProbe = opts.timeoutMs ?? PROBE_TIMEOUT_MS
  const deadline =
    typeof opts.budgetMs === "number" && Number.isFinite(opts.budgetMs) && opts.budgetMs > 0 ? at + opts.budgetMs : undefined
  const outcomes: ProbeOutcome[] = []
  s.probing = true
  try {
    for (const model of models) {
      const remaining = deadline === undefined ? undefined : deadline - now()
      if (remaining !== undefined && remaining <= 0) break
      const strike = cooling.get(model)
      const left = strike && strike.until > at ? Math.ceil((strike.until - at) / 1000) : 0
      const timeoutMs = remaining === undefined ? perProbe : Math.max(1, Math.min(perProbe, remaining))
      const outcome = await probeOne(client, { ...opts, timeoutMs }, model, left)
      outcomes.push(outcome)
      if (outcome.ok) break
    }
  } finally {
    s.probing = false
    s.lastProbe = Date.now()
  }
  return outcomes
}

/**
 * Probe every cooled model, one at a time, and report what changed.
 *
 * Returns an empty report — no probes, no change — when nothing is cooling, which
 * is the normal case and must cost nothing. A run already in flight is refused the
 * same way rather than doubling up on the providers it is checking.
 */
export async function probeCooling(client: ProbeClient, opts: ProbeOptions): Promise<ProbeReport> {
  const s = opts.state
  const now = opts.now ?? Date.now
  const empty: ProbeReport = { outcomes: [], cleared: [], kept: [], missing: [], changed: false }
  if (s.probing) return empty
  const cooling = readLimits(s)
  const at = now()
  const wanted = opts.models && opts.models.length > 0 ? new Set(opts.models) : undefined
  const candidates = [...cooling.values()].filter(
    (strike) =>
      strike.until > at &&
      strike.until - at <= NEAR_RESET_PROBE_MS &&
      (wanted === undefined || wanted.has(strike.model)) &&
      // Paid last-resort slots join the same cooldown probe: a provider-side
      // limit can lift before its recorded window, and without a probe the stale
      // cooldown would keep the reserve out for days. The plugin only passes
      // them through here when paidReserve is enabled, so a disabled tier still
      // spends nothing.
      // A daily-exhausted model must not be probed until its reset: probing it
      // every 15m would just re-confirm the obvious and waste a request. The
      // NEAR_RESET_PROBE_MS gate above already limits every other cooldown to its
      // final 15 minutes; this additionally keeps daily records unprobed even then.
      !((strike.cause === "daily-quota" || strike.daily === true) && at < strike.until),
  )
  // A quarantined model has no ordinary cooling window to wait out; include it
  // so the 15m probe can clear the quarantine as soon as the model answers.
  for (const model of (s.quarantine ?? new Map()).keys()) {
    if (cooling.has(model)) continue
    if (wanted !== undefined && !wanted.has(model)) continue
    const rec = s.quarantine.get(model)
    if (!rec) continue
    candidates.push({ model, until: at, strikes: rec.strikes, reason: rec.reason, last: rec.at ?? at })
  }
  if (candidates.length === 0) return empty

  s.probing = true
  const outcomes: ProbeOutcome[] = []
  try {
    // Sorted so the slot with the least left to wait is checked first: it is the
    // one whose recovery the pool is actually waiting on, and the run has a
    // deadline in practice even though each probe is individually bounded.
    for (const strike of candidates.sort((a, b) => a.until - b.until)) {
      outcomes.push(await probeOne(client, opts, strike.model, Math.ceil((strike.until - at) / 1000)))
    }
  } finally {
    s.probing = false
    s.lastProbe = Date.now()
  }

  const reAdmitted = outcomes.filter((o) => o.ok).map((o) => o.model)
  const missing = outcomes.filter((o) => o.reason === MODEL_MISSING_REASON).map((o) => o.model)
  const stillLimited = outcomes.filter((o) => !o.ok && o.reason !== MODEL_MISSING_REASON)
  return {
    outcomes,
    cleared: reAdmitted,
    kept: stillLimited.map((o) => o.model),
    missing,
    // A window the provider restated is a change too: the pool now waits a
    // different length than it did, and the user is the one who set that.
    changed: reAdmitted.length > 0 || missing.length > 0 || stillLimited.some((o) => o.leftSeconds !== o.hadSeconds),
  }
}
/**
 * Pick the first slot in routing order that is either TTL-verified or the paid
 * reserve (which is never probed before approval). Used when route preflight
 * cannot run or when every probed candidate refused and the fallback must not
 * hand back an unverified slot.
 */
export function pickTrustedSlot(
  s: State,
  snap: Snapshot,
  neededContext?: number,
  exclude?: ReadonlySet<string>,
  ttlMs = PREFLIGHT_TTL_MS,
): Slot | undefined {
  const fresh = (model: string) => Date.now() - (s.verifiedAt.get(model) ?? 0) < ttlMs
  // Reuse the normal pick (capacity, fill pass, context, declaration order)
  // restricted to trusted candidates. Iterating pickSlots() and returning the
  // first fresh entry ignored load, so a background probe could pin every spawn
  // to one verified slot past its ceiling.
  const picked = pickSlot(s, snap, neededContext, exclude, (slot) => slot.lastResort || fresh(slot.model))
  if (!picked) return undefined
  // If the only trusted candidate is saturated while some other routable slot has
  // room, report no trusted slot: the caller can fall back to the ordinary pick
  // instead of overflowing one verified slot. When the whole pool is at ceiling,
  // the picked trusted slot is still the best overflow choice.
  if (!underCeiling(picked, snap.counts)) {
    const { usable, fallback } = routingSlots(s, snap)
    const all = usable.length > 0 ? usable : fallback
    if (all.some((slot) => underCeiling(slot, snap.counts))) return undefined
  }
  return picked
}

export type PreflightPickOptions = {
  state: State
  directory: string
  snapshot?: Snapshot
  neededContext?: number
  exclude?: ReadonlySet<string>
  timeoutMs?: number
  budgetMs?: number
  maxProbes?: number
  ttlMs?: number
  graceMs?: number
  /** True when a configured paid last-resort slot may be offered. */
  paidReserveEnabled?: boolean
  onSkip?: (outcome: ProbeOutcome) => void | Promise<void>
  onProbeError?: (error: unknown) => void | Promise<void>
}

/**
 * Pick a slot and verify it with the bounded route preflight before returning it.
 *
 * The loop re-picks from a fresh snapshot after every refusal; a verified slot
 * or the paid reserve returns immediately. When probes ran and none verified,
 * the fallback only accepts a TTL-fresh slot or the reserve — never an
 * unverified slot. When no probe could run at all (state busy, probe error),
 * the ordinary state-based pick is returned, because a probe failure must not
 * cost a spawn.
 */
export async function pickWorkingSlot(client: ProbeClient, opts: PreflightPickOptions): Promise<Slot | undefined> {
  const s = opts.state
  const ttlMs = opts.ttlMs ?? PREFLIGHT_TTL_MS
  const fresh = (model: string) => Date.now() - (s.verifiedAt.get(model) ?? 0) < ttlMs
  const deadline = Date.now() + (opts.budgetMs ?? PREFLIGHT_BUDGET_MS)
  const maxProbes = opts.maxProbes ?? PREFLIGHT_MAX_PROBES
  const timeoutMs = opts.timeoutMs ?? PREFLIGHT_TIMEOUT_MS
  const probed = new Set<string>()
  // A preflight timeout is soft: skip the timed-out model for this attempt only,
  // not a persisted cooldown shared with real provider failures.
  const localExclude = new Set<string>(opts.exclude ?? [])
  let snapNow = opts.snapshot ?? snapshot(s)
  let probes = 0
  let failedProbe = false
  const pick = (snap: Snapshot) => pickSlot(s, snap, opts.neededContext, localExclude)

  while (probes < maxProbes) {
    // Re-pick from current state every pass: a refusal benches its slot via
    // recordStrike, so the next pass sees it cooling and routes elsewhere.
    const slot = pick(snapNow)
    if (!slot) return undefined
    // Never probe the paid reserve before approval: a preflight request would
    // spend money on a spawn the user has not agreed to.
    if (slot.lastResort) return slot
    if (fresh(slot.model)) return slot
    // Defensive: a refusal that did not bench would otherwise loop on the same model.
    if (probed.has(slot.model)) break

    const remaining = deadline - Date.now()
    if (remaining <= 0) break
    probes++
    probed.add(slot.model)

    let outcomes: ProbeOutcome[] = []
    try {
      outcomes = await probeFirst(client, {
        state: s,
        directory: opts.directory,
        models: [slot.model],
        timeoutMs,
        budgetMs: remaining,
        benchFailures: true,
        graceMs: opts.graceMs,
      })
    } catch (error) {
      await opts.onProbeError?.(error)
      break
    }
    const outcome = outcomes[0]
    if (outcome?.ok) return slot
    if (!outcome) {
      // Probe could not run / returned empty (e.g. background probe in flight).
      // Do not return an unchecked arbitrary pick; use the same non-blind
      // fallback preference as the s.probing path.
      snapNow = snapshot(s)
      const notRecentlyBenched = (candidate: Slot) => !s.strikes.has(candidate.model) && !snapNow.cooling.has(candidate.model)
      return (
        pickTrustedSlot(s, snapNow, opts.neededContext, localExclude, ttlMs) ??
        pickSlot(s, snapNow, opts.neededContext, localExclude, notRecentlyBenched) ??
        pickSlot(s, snapNow, opts.neededContext, localExclude)
      )
    }
    failedProbe = true
    localExclude.add(slot.model)
    await opts.onSkip?.(outcome)
    snapNow = snapshot(s)
  }

  // If a paid reserve exists and the probe budget was spent on failing
  // standbys, exclude the standby tier so the reserve is offered in THIS spawn
  // instead of leaving the task to fail and retry later (US-54 tuning).
  const slots = s.slots.length > 0 ? s.slots : FALLBACK_SLOTS
  const reserveConfigured = opts.paidReserveEnabled === true && slots.some((slot) => slot.lastResort)
  const fallThrough = reserveConfigured
    ? new Set([...localExclude, ...slots.filter((slot) => slot.standby).map((slot) => slot.model)])
    : localExclude
  const picked = pickSlot(s, snapNow, opts.neededContext, fallThrough)
  if (!failedProbe) return picked
  if (picked && (picked.lastResort || fresh(picked.model))) return picked
  // Every candidate that was asked refused or timed out. Do not hand the spawn
  // an unverified slot: only a slot verified inside the TTL, or the paid reserve
  // (which is never probed), may still be used; otherwise fail closed so the
  // caller gets the actionable pool error instead of a spawn that dies a second
  // later.
  return pickTrustedSlot(s, snapNow, opts.neededContext, localExclude, ttlMs)
}
