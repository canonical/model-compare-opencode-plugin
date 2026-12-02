// src/opencode/refresh.ts
// The 30-minute refresh tick (design §8, §9). One pass:
//   1. acquire fresh data; on failure keep going WITHOUT a catalog, so §9's
//      chain (stored pin if runnable → fallback if runnable → none) is
//      re-evaluated against what OpenRouter lists right now;
//   2. compute the next picks as a pure plan (resolution.ts) — nothing is
//      mutated yet;
//   3. persist pin records and the doc cache; a storage failure aborts the
//      pass with the state untouched, so the next pass redoes it;
//   4. publish the plan to the alias transform, replay it via the
//      spike-verified provider→model→agent reloads, and only THEN mark it as
//      applied. A reload that throws leaves the applied view (what the guard
//      and /use-best read) on the old picks, so the next tick sees a
//      difference and retries the reload.
// The tick never overlaps itself, is bounded by a hard deadline, and its
// errors are logged, never thrown: the timer must not die.

import type { Config } from "../config"
import { isAliasId } from "../core/catalog"
import { pinKey, type Pin } from "../core/pins"
import { effectiveWeights } from "../core/rank"
import type { Catalog, Priority } from "../core/types"
import { readRecord, writeCachedDoc, writeRecord, type Storage } from "./storage"
import { PRIORITIES, planPicks, type PickPlan } from "./resolution"
import type { Acquired, acquire } from "../sources"
import type { PluginCtx, WireState } from "../index"

const ALIAS_PROVIDER = "openrouter"
export const REFRESH_MS = 1_800_000 // 30 minutes (design §8)
// Bounded exponential backoff for retrying aliases disabled by a transient
// editor miss (M12): starts at one refresh interval (30 m), doubles per
// unsuccessful retry, and caps at 6 hours so a disabled alias never wedges
// for pinDays and never reload-storms consecutive ticks.
export const REGISTRY_RETRY_BASE_MS = REFRESH_MS
export const REGISTRY_RETRY_MAX_MS = 6 * 60 * 60 * 1000
// Hard ceiling for one whole tick (F-01). It must outlast the legitimate worst
// case: the probe (10 s) + the script (60 s) + the provider→model→agent reload
// chain, which the integration harness measured at 90-105 s. Past it the tick
// is abandoned and the non-overlap guard is released.
export const TICK_DEADLINE_MS = 180_000

// The ids OpenRouter currently lists as enabled models — the runnable set
// resolution checks candidates against (§7.1). Also used at setup to decide
// which stored pins may enable their alias and whether the configured
// fallback is runnable.
export async function runnableSet(ctx: PluginCtx): Promise<Set<string>> {
  const listed = await ctx.model.list()
  const set = new Set<string>()
  for (const model of listed.data) {
    if (model.providerID === ALIAS_PROVIDER && model.enabled !== false && !isAliasId(model.id)) {
      set.add(model.id)
    }
  }
  return set
}

// readRecord only guarantees a v=1 object; the pin fields are checked so a
// garbage or self-referential record warns and is ignored instead of poisoning
// resolution (§7.2). The id must be a non-empty non-alias string and `since`
// a FINITE number — Infinity would make every expiry comparison NaN.
export function isValidPin(value: Pin): boolean {
  return (
    typeof value.id === "string" &&
    value.id.trim() !== "" &&
    !isAliasId(value.id) &&
    typeof value.since === "number" &&
    Number.isFinite(value.since)
  )
}

// Read each priority's pin record for `doc`'s effective-weights bucket from
// storage, warning and ignoring any corrupt entry.
export async function readPinsForDoc(
  storage: Storage,
  doc: Catalog,
  config: Config,
  isStopped?: () => boolean,
): Promise<Partial<Record<Priority, Pin>>> {
  const pins: Partial<Record<Priority, Pin>> = {}
  for (const p of PRIORITIES) {
    if (isStopped?.()) return pins
    const key = pinKey(p, effectiveWeights(doc, p, config.weights[p]).weights)
    const record = await readRecord<Pin>(storage, key, 1)
    if (record !== null && !isValidPin(record)) {
      console.warn("[model-compare]", `corrupt pin record for ${p} (${key}); ignoring it`)
      continue
    }
    if (record !== null) pins[p] = record
  }
  return pins
}

// One warning per refresh when any alias is disabled (§9): sessions on it —
// root default or /use-best — fall back to OpenCode's own choice silently.
export function warnDisabledAliases(
  enabled: Partial<Record<Priority, boolean>>,
  when: string,
): void {
  const disabled = PRIORITIES.filter((p) => enabled[p] !== true)
  if (disabled.length === 0) return
  console.warn(
    "[model-compare]",
    `${when}: aliases disabled (sessions on them fall back to OpenCode's own choice): ${disabled
      .map((p) => `${ALIAS_PROVIDER}/model-compare/${p}`)
      .join(", ")}`,
  )
}

// Publishes a plan as both the desired registry state (read by the alias
// transform) and — at setup, where registration applies it immediately — the
// applied view.
export function adoptPlan(state: WireState, plan: PickPlan, applied: boolean): void {
  state.plan = { picks: { ...plan.picks }, enabled: { ...plan.enabled } }
  state.pins = { ...plan.pins }
  if (applied) commitApplied(state, plan)
}

// The registry now serves `plan`: the applied view follows, except for aliases
// the transform found it could not enable (concrete model gone from the
// editor) — those stay disabled for the guard and /use-best.
export function commitApplied(state: WireState, plan: PickPlan): void {
  state.picks = { ...plan.picks }
  state.enabled = { ...plan.enabled }
  for (const p of PRIORITIES) if (state.registryDisabled[p]) state.enabled[p] = false
}

// Does the plan differ from what the registry last applied? An alias the
// transform disabled by itself still counts as "applied as enabled": the plan
// wanted it and the registry did what it could.
function differsFromApplied(state: WireState, plan: PickPlan): boolean {
  return PRIORITIES.some((p) => {
    const previous = state.picks[p]
    const appliedEnabled = state.enabled[p] === true || state.registryDisabled[p] === true
    return (
      (previous?.id ?? null) !== plan.picks[p].id ||
      (previous?.fromFallback ?? false) !== plan.picks[p].fromFallback ||
      appliedEnabled !== plan.enabled[p]
    )
  })
}

// Builds the tick. The refreshing flag lives in this closure so consecutive
// invocations never overlap (§8); the caller only schedules and cancels it.
export function createTick(
  ctx: PluginCtx,
  config: Config,
  state: WireState,
  deps: {
    acquire: typeof acquire
    now: () => number
    deadlineMs?: number
    signal?: AbortSignal
  },
): () => Promise<void> {
  let refreshing = false
  let activeRunId = 0
  let needsReloadRetry = false
  let prevRunnable: Set<string> | null = null
  const registryRetry: Partial<
    Record<Priority, { id: string; attempts: number; nextAt: number }>
  > = {}
  const signal = deps.signal

  function dueRegistryRetryPriorities(
    plan: PickPlan,
    runnable: ReadonlySet<string>,
    now: number,
  ): Priority[] {
    const due: Priority[] = []
    for (const p of PRIORITIES) {
      const targetId = plan.picks[p].id
      if (state.registryDisabled[p] !== true || !plan.enabled[p] || targetId === null) {
        delete registryRetry[p]
        continue
      }
      const existing = registryRetry[p]
      const becameRunnable =
        prevRunnable !== null && !prevRunnable.has(targetId) && runnable.has(targetId)
      if (becameRunnable) {
        due.push(p)
        continue
      }
      if (existing === undefined || existing.id !== targetId) {
        registryRetry[p] = { id: targetId, attempts: 0, nextAt: now + REGISTRY_RETRY_BASE_MS }
        continue
      }
      if (now >= existing.nextAt) {
        due.push(p)
      }
    }
    return due
  }

  function recordRegistryRetryOutcome(
    retried: readonly Priority[],
    plan: PickPlan,
    tickStart: number,
  ): void {
    const retriedSet = new Set(retried)
    for (const p of PRIORITIES) {
      const targetId = plan.picks[p].id
      if (state.registryDisabled[p] !== true || !plan.enabled[p] || targetId === null) {
        delete registryRetry[p]
        continue
      }
      const prev = registryRetry[p]
      if (retriedSet.has(p)) {
        const attempts = prev !== undefined && prev.id === targetId ? prev.attempts + 1 : 1
        const delay = Math.min(REGISTRY_RETRY_MAX_MS, REGISTRY_RETRY_BASE_MS * 2 ** attempts)
        registryRetry[p] = { id: targetId, attempts, nextAt: tickStart + delay }
      } else if (prev === undefined || prev.id !== targetId) {
        // Newly disabled during this tick's model.reload: arm immediately from
        // tickStart so the very next interval performs the first retry rather
        // than wasting a tick just to arm it.
        registryRetry[p] = { id: targetId, attempts: 0, nextAt: tickStart + REGISTRY_RETRY_BASE_MS }
      }
    }
  }

  return async () => {
    if (refreshing || signal?.aborted) return
    refreshing = true
    const runId = ++activeRunId
    // Anchor retry scheduling to the tick-start timestamp so acquire/storage
    // latency inside a tick never shifts nextAt past the next 30m interval.
    const tickStart = deps.now()
    // An abandoned body (deadline hit or plugin unload) must not touch state or
    // storage if it ever wakes; tickController also aborts in-flight acquires.
    const run = { abandoned: false }
    const tickController = new AbortController()
    const deadlineMs = deps.deadlineMs ?? TICK_DEADLINE_MS
    let timer: ReturnType<typeof setTimeout> | undefined
    let onAbort: (() => void) | undefined
    const cancel = new Promise<"aborted">((resolve, reject) => {
      timer = setTimeout(() => {
        run.abandoned = true
        const err = new Error(`refresh exceeded its ${deadlineMs}ms deadline; abandoning it`)
        tickController.abort(err)
        reject(err)
      }, deadlineMs)
      if (signal !== undefined) {
        onAbort = () => {
          run.abandoned = true
          tickController.abort(signal.reason)
          clearTimeout(timer)
          resolve("aborted")
        }
        if (signal.aborted) {
          onAbort()
        } else {
          signal.addEventListener("abort", onAbort, { once: true })
        }
      }
    })
    const bodyPromise = body(run, runId, tickStart, tickController.signal)
    // Prevent unhandled rejections if the abandoned body rejects after the
    // deadline or unload already settled the race.
    void bodyPromise.catch(() => {})
    try {
      await Promise.race([bodyPromise, cancel])
    } catch (error) {
      if (!signal?.aborted) console.error("[model-compare]", error)
    } finally {
      clearTimeout(timer)
      if (signal !== undefined && onAbort !== undefined) {
        signal.removeEventListener("abort", onAbort)
      }
      refreshing = false
    }
  }

  async function body(
    run: { abandoned: boolean },
    runId: number,
    tickStart: number,
    tickSignal: AbortSignal,
  ): Promise<void> {
    const isStopped = () => run.abandoned || signal?.aborted === true || runId !== activeRunId
    const isLive = () => signal?.aborted !== true && runId === activeRunId

    // Guarded storage passed into acquire (H4): even if a custom fetch ignores
    // AbortSignal, an unloaded or deadlined tick can never write to ctx.storage.
    const guardedStorage: Storage = {
      get: (key) => ctx.storage.get(key),
      set: async (key, value) => {
        if (isStopped()) throw new Error("storage write refused: tick stopped")
        await ctx.storage.set(key, value)
      },
    }

    let result: Acquired | null = null
    try {
      result = await deps.acquire(config, { storage: guardedStorage, signal: tickSignal })
      if (!result) throw new Error("the source returned no document")
    } catch (error) {
      // §9: no fresh catalog is not the end of the pass — fall through and
      // re-resolve pin → fallback → none against the current runnable set.
      result = null
      if (!isStopped()) console.error("[model-compare]", error)
    }
    if (isStopped()) return
    if (result) for (const warning of result.warnings) console.warn("[model-compare]", warning)

    const runnable = await runnableSet(ctx)
    if (isStopped()) return

    // A zero-model catalog carries no runnable candidates and no authoritative
    // weight bucket (its empty `weights` would otherwise fall back to
    // DEFAULT_WEIGHTS, colliding with a full-quality bucket). Treat it as §9
    // last-known-good: keep `state.pins` and `state.sourced`, skip pin-bucket
    // reads/writes, and do not overwrite the cached doc.
    const emptyDoc = result !== null && result.sourced.doc.models.length === 0
    const usable = emptyDoc ? null : result

    // Read the current document's own pin bucket from storage before planning
    // so cache-era bumps, source switches, and quality-bucket transitions
    // preserve stored pins and never seed a pin across different weight buckets.
    let pinsForPlan: Partial<Record<Priority, Pin>>
    if (usable) {
      const storedPins = await readPinsForDoc(ctx.storage, usable.sourced.doc, config, isStopped)
      if (isStopped()) return
      pinsForPlan = {}
      for (const p of PRIORITIES) {
        if (storedPins[p] !== undefined) {
          pinsForPlan[p] = storedPins[p]
        } else if (state.sourced !== null && state.pins[p] !== undefined) {
          const oldKey = pinKey(p, effectiveWeights(state.sourced.doc, p, config.weights[p]).weights)
          const newKey = pinKey(p, effectiveWeights(usable.sourced.doc, p, config.weights[p]).weights)
          // Carry the last-known-good pin across only when the weight buckets match.
          if (oldKey === newKey) pinsForPlan[p] = state.pins[p]
        }
      }
    } else {
      pinsForPlan = state.pins
    }

    const tickNow = deps.now()
    const next = planPicks({
      config,
      doc: usable?.sourced.doc ?? null,
      eligibilityDoc: usable?.sourced.doc ?? state.sourced?.doc ?? null,
      runnable,
      pins: pinsForPlan,
      now: tickNow,
    })
    for (const notice of next.notices) console.warn("[model-compare]", notice)

    // Persist before anything is published: a storage failure throws here,
    // with the state untouched, and the next tick simply redoes the pass.
    // Re-check abandonment/disposal before every individual write so an
    // abandoned or unloaded tick never writes stale data to storage.
    if (usable) {
      for (const { key, pin } of next.writes) {
        if (isStopped()) return
        await writeRecord(ctx.storage, key, pin)
      }
      if (isStopped()) return
      await writeCachedDoc(ctx.storage, usable.identity, usable.sourced)
    }
    if (isStopped()) return

    const retriedRegistry = dueRegistryRetryPriorities(next, runnable, tickStart)
    const changed = differsFromApplied(state, next) || needsReloadRetry || retriedRegistry.length > 0
    if (usable) state.sourced = usable.sourced
    adoptPlan(state, next, false)
    warnDisabledAliases(next.enabled, "refresh")
    if (changed) {
      // The spike-verified replay order (§8, §15 item 1): provider first,
      // then model, then agent. Re-check before and after every step so an
      // abandoned/unloaded tick stops immediately, and commit the applied
      // view as soon as model.reload succeeds (when the live model registry
      // starts serving `next`) so state cannot diverge from the registry if
      // the deadline hits or agent.reload fails afterwards.
      if (isStopped()) return
      await ctx.provider.reload()
      if (isStopped()) return
      await ctx.model.reload()
      if (isLive()) {
        commitApplied(state, next)
        recordRegistryRetryOutcome(retriedRegistry, next, tickStart)
        prevRunnable = new Set(runnable)
        needsReloadRetry = true
      }
      if (isStopped()) return
      await ctx.agent.reload()
      if (isStopped()) return
      needsReloadRetry = false
    } else {
      commitApplied(state, next)
      prevRunnable = new Set(runnable)
    }
    console.warn(
      "[model-compare]",
      usable
        ? `refresh complete: source=${usable.source} fromCache=${usable.fromCache} changed=${changed}`
        : emptyDoc
          ? `refresh returned an empty catalog; preserved last-known-good picks: changed=${changed}`
          : `refresh failed; resolved without a fresh catalog: changed=${changed}`,
    )
  }
}
