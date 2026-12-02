// src/core/rank.ts
// Weight merging, scoring, and ranking (design §5, §6). Pure functions over a
// validated Catalog — no I/O, no OpenCode imports.

import { isTextGenerationCapable } from "./eligibility"
import type { Catalog, ModelEntry, Priority, Weights } from "./types"
import { DEFAULT_WEIGHTS } from "./types"

const WEIGHT_KEYS = ["quality", "price", "context", "age"] as const

export type EffectiveWeights = {
  weights: Weights
  usedOverride: boolean
  // Whether at least one override key actually landed in the merged map (an
  // empty override, or one whose every key the published map's no-data signal
  // rejected, applies nothing). `applied && !zeroSum` is the honest answer to
  // "did the override take effect" — the report's "(custom weights)" label
  // keys off exactly that (src/opencode/commands.ts).
  applied: boolean
  zeroSum: boolean
  warnings: string[]
}

function sumOf(w: Weights): number {
  return w.quality + w.price + w.context + w.age
}

// Normalizes a non-negative weight vector to sum 1 without overflowing when
// individual components are near Number.MAX_VALUE (e.g. 1e308 overrides).
// Already-normalized maps (|sum - 1| <= 1e-12) are returned verbatim so
// floating-point noise never perturbs existing pin-key hashes.
function normalizeWeights(w: Weights): { weights: Weights; zeroSum: boolean } {
  const maxVal = Math.max(w.quality, w.price, w.context, w.age)
  if (!Number.isFinite(maxVal) || maxVal <= 0) {
    return { weights: { quality: 0, price: 0, context: 0, age: 0 }, zeroSum: true }
  }
  const total = sumOf(w)
  if (Number.isFinite(total) && total > 0) {
    if (Math.abs(total - 1) <= 1e-12) return { weights: { ...w }, zeroSum: false }
    return {
      weights: {
        quality: w.quality / total,
        price: w.price / total,
        context: w.context / total,
        age: w.age / total,
      },
      zeroSum: false,
    }
  }
  const sq = w.quality / maxVal
  const sp = w.price / maxVal
  const sc = w.context / maxVal
  const sa = w.age / maxVal
  const scaledTotal = sq + sp + sc + sa
  return {
    weights: {
      quality: sq / scaledTotal,
      price: sp / scaledTotal,
      context: sc / scaledTotal,
      age: sa / scaledTotal,
    },
    zeroSum: false,
  }
}

export function effectiveWeights(
  catalog: Catalog,
  p: Priority,
  override?: Partial<Weights>,
): EffectiveWeights {
  const warnings: string[] = []

  // `parameters.weights` missing entirely leaves `catalog.weights` empty
  // (validateCatalog): the pinned-tag defaults apply and overrides replace
  // keys of those defaults freely. Otherwise the published map for this
  // priority is the base, and a key it lacks means weight 0 — upstream
  // removes a key entirely when no candidate has that data (design §5).
  const hasParametersWeights = Object.keys(catalog.weights).length > 0
  const published = hasParametersWeights ? (catalog.weights[p] ?? {}) : undefined
  const rawBase: Weights = published
    ? {
        quality: published.quality ?? 0,
        price: published.price ?? 0,
        context: published.context ?? 0,
        age: published.age ?? 0,
      }
    : { ...DEFAULT_WEIGHTS[p] }
  const normalizedBase = normalizeWeights(rawBase)

  if (!override) {
    return {
      weights: normalizedBase.weights,
      usedOverride: false,
      applied: false,
      zeroSum: normalizedBase.zeroSum,
      warnings,
    }
  }

  // Replace the keys the user set. When a published map exists for this
  // priority, a key it lacks (the no-data signal) is ignored with a
  // warning; the other keys apply. With no published map at all (no
  // `parameters.weights`), every override key applies to the DEFAULT base.
  const merged: Weights = { ...normalizedBase.weights }
  let applied = false
  for (const key of WEIGHT_KEYS) {
    const value = override[key]
    if (value === undefined) continue
    if (!Number.isFinite(value) || value < 0) continue
    if (published && published[key] === undefined) {
      warnings.push(
        `ignoring ${key} weight override: the catalog's ${p} weights have no ${key} key (no data for it)`,
      )
      continue
    }
    merged[key] = value
    applied = true
  }

  const normalizedMerged = normalizeWeights(merged)
  if (normalizedMerged.zeroSum) {
    // Runtime zero-sum (design §6): the merged map is a config error the
    // schema can't catch; use the normalized published (or DEFAULT) weights instead.
    return {
      weights: normalizedBase.weights,
      usedOverride: true,
      applied,
      zeroSum: true,
      warnings,
    }
  }
  return { weights: normalizedMerged.weights, usedOverride: true, applied, zeroSum: false, warnings }
}

export function overallScore(entry: ModelEntry, w: Weights): number {
  // Operand order matches upstream's scoring (design §6).
  return (
    w.quality * entry.scores.quality +
    w.price * entry.scores.price +
    w.context * entry.scores.context +
    w.age * entry.scores.age
  )
}

function finiteDesc(value: number): number {
  return Number.isFinite(value) ? value : Number.NEGATIVE_INFINITY
}

function finiteAsc(value: number): number {
  return Number.isFinite(value) ? value : Number.POSITIVE_INFINITY
}

// Every plugin-side ordering sorts by (-score, -(quality ?? 0),
// pricing.blended_per_1m ascending, id ascending), mirroring upstream's
// ranking_key (design §6). Comparisons avoid subtraction so non-finite or
// huge finite values never produce NaN.
function byRankingKey(score: (m: ModelEntry) => number): (a: ModelEntry, b: ModelEntry) => number {
  return (a, b) => {
    const sa = finiteDesc(score(a))
    const sb = finiteDesc(score(b))
    if (sa !== sb) return sb > sa ? 1 : -1
    const qa = finiteDesc(a.quality ?? 0)
    const qb = finiteDesc(b.quality ?? 0)
    if (qa !== qb) return qb > qa ? 1 : -1
    const pa = finiteAsc(a.pricing.blended_per_1m)
    const pb = finiteAsc(b.pricing.blended_per_1m)
    if (pa !== pb) return pa < pb ? -1 : 1
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
  }
}

function rankBy(models: ModelEntry[], score: (m: ModelEntry) => number): string[] {
  return [...models].sort(byRankingKey(score)).map((m) => m.id)
}

export function rankModels(
  catalog: Catalog,
  p: Priority,
  override?: Partial<Weights>,
  eligible: (m: ModelEntry) => boolean = isTextGenerationCapable,
): { ids: string[]; usedFallbackWeights: boolean } {
  if (!override) {
    const published = catalog.rankings[p]
    if (published) {
      const byId = new Map(catalog.models.map((m) => [m.id, m]))
      const seen = new Set<string>()
      const valid: string[] = []
      for (const id of published) {
        const model = byId.get(id)
        if (model !== undefined && eligible(model) && !seen.has(id)) {
          seen.add(id)
          valid.push(id)
        }
      }
      return { ids: valid, usedFallbackWeights: false }
    }
    // No published ranking: sort by the published overall score (design §6).
    return {
      ids: rankBy(catalog.models.filter(eligible), (m) => m.scores.overall[p]),
      usedFallbackWeights: false,
    }
  }
  const eff = effectiveWeights(catalog, p, override)
  // A zero-sum merged map falls back to the published (or DEFAULT) weights,
  // which `effectiveWeights` returns in `weights` on that path.
  return {
    ids: rankBy(catalog.models.filter(eligible), (m) => overallScore(m, eff.weights)),
    usedFallbackWeights: eff.zeroSum,
  }
}
