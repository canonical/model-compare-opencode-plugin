// src/core/steering.ts
// The steering decision core (design §Steering injection + served-endpoint
// visibility): whether a request may carry the catalog's steering block, the
// injection shape, and the served-endpoint membership verdict. Pure functions
// over the data the wiring hooks supply — no I/O, no OpenCode imports.
//
// Layering note: the guard module (src/opencode/guard.ts) owns the canonical
// alias-ref parse, but core modules never import from src/opencode (this
// repo's rule: only opencode → core). The identification below mirrors the
// guard's parseAliasRef exactly — variant-blind, exact-priority remainder —
// and both copies are pinned to the same vectors (tests/unit/guard.test.ts
// and the steeringFor cases here); a semantic change to one must be mirrored
// in the other.

import { GATEWAY_EFFORTS, gatewayEffort, isSelectableDepth } from "./reasoning"
import type { ModelEntry, Priority, SteeringVerdict } from "./types"

// A model reference as the hook event carries it (`event.model`), mirroring
// the guard's ModelRef (src/opencode/guard.ts) structurally — the wiring
// passes the event's ref straight through, and any `variant` key the event
// adds is ignored (spike fact 1: the alias ref's variant is not stable across
// binding styles — absent for root-default/frontmatter, "default" for
// `--model` — so identification must stay variant-blind).
export type ModelRef = { providerID: string; id: string }

// The resolved pick for one priority, mirroring the alias registry's
// AliasTarget (src/opencode/aliases.ts) structurally for the same layering
// reason: the wiring passes its plan's picks directly.
export type AliasTarget = { id: string | null; fromFallback: boolean }

// The steering block exactly as ModelEntry.steering projects it (Task 2):
// OpenRouter's provider routing sub-object. The raw upstream block's
// top-level `model` field is never part of it.
export type Steering = NonNullable<ModelEntry["steering"]>

const ALIAS_PREFIX = "model-compare/"

const PRIORITIES: readonly Priority[] = ["balanced", "price", "quality"]

// Alias identification over the event's model ref — the guard's parseAliasRef
// rule mirrored (see the layering note above): ONLY openrouter plus
// `model-compare/<p>` whose remainder is exactly a priority name; ids may
// carry more slashes in OpenRouter's vendor/model style, so anything after
// the priority disqualifies. Accepts undefined for runtime robustness (the
// caller's ref is runtime data).
function aliasPriority(ref: ModelRef | undefined): Priority | null {
  if (ref === undefined || ref.providerID !== "openrouter") return null
  if (!ref.id.startsWith(ALIAS_PREFIX)) return null
  const remainder = ref.id.slice(ALIAS_PREFIX.length)
  return PRIORITIES.includes(remainder as Priority) ? (remainder as Priority) : null
}

// The steering block to inject for a request, or null when the request must
// not be steered: a non-alias ref (including a DIRECTLY-PICKED model — even
// when its id equals the current pick's; matching on that equality would
// INVERT the rule, since an alias-bound ref is never equal to a concrete pick
// id while a directly-picked one is — and steer requests outside the aliases,
// the anti-goal), a pick that resolved to nothing, a body model that is not
// the pick's id, or a pick whose catalog entry carries no steering block.
//
// `bodyModel` is the request body's `model` field when the wiring has read it
// (the live body carries the pick id verbatim — spike fact 1); undefined
// skips that gate and lets the alias signal decide. The `models` map is keyed
// by bare catalog id — the pick ids' form.
export function steeringFor(
  eventModel: ModelRef,
  bodyModel: string | undefined,
  picks: Partial<Record<Priority, AliasTarget>>,
  models: Map<string, ModelEntry>,
): Steering | null {
  const p = aliasPriority(eventModel)
  if (p === null) return null
  const pick = picks[p]
  if (pick === undefined || pick.id === null) return null
  if (bodyModel !== undefined && bodyModel !== pick.id) return null
  return models.get(pick.id)?.steering ?? null
}

// The reasoning effort an alias request must pin, or null when it must not:
// the same alias/body/pick/model gates as steeringFor, plus the explicit
// variant rule. `#variant` is OpenCode's per-request selection (the event
// carries it on `model.variant`); "default" is the no-selection sentinel
// OpenCode stamps on `--model` refs (spike fact 1), so it does NOT count as an
// explicit variant. The catalog's `quality_effort` is the effort the score was
// measured at; the "reasoning" sentinel is a producer label and is never sent
// to the gateway.
export function reasoningEffortFor(
  eventModel: ModelRef,
  variant: string | undefined,
  bodyModel: string | undefined,
  picks: Partial<Record<Priority, AliasTarget>>,
  models: Map<string, ModelEntry>,
): string | null {
  const p = aliasPriority(eventModel)
  if (p === null) return null
  if (variant !== undefined && variant !== "default") return null
  const pick = picks[p]
  if (pick === undefined || pick.id === null) return null
  if (bodyModel !== undefined && bodyModel !== pick.id) return null
  const entry = models.get(pick.id)
  if (entry === undefined) return null
  const reasoning = entry.reasoning
  // An explicitly present `preferred_effort: null` means "do not pin" (never
  // fall back); only an absent field (pre-update catalog) uses qualityEffort.
  const hasPreferred = reasoning !== undefined && Object.hasOwn(reasoning, "preferred_effort")
  const effort = gatewayEffort(hasPreferred ? reasoning.preferred_effort : entry.qualityEffort)
  if (effort === null) return null
  if (effort === "none" && reasoning?.mandatory === true) return null
  if (reasoning !== undefined && !isSelectableDepth(entry, effort)) return null
  return effort
}

function endpointCapabilityTier(support: boolean | null | undefined): number {
  if (support === true) return 0
  if (support === false) return 2
  return 1
}

// Reorders `steering.order` softly for effort-bearing requests:
// confirmed reasoning_effort-capable endpoints first, unknown capability next,
// confirmed incapable last. Never drops endpoints and never mutates the
// catalog's Steering object. `mayBeIgnored` is true only when endpoints are
// known and every endpoint in `order` is confirmed incapable.
export function reorderSteeringForReasoning(
  steering: Steering,
  model: ModelEntry | undefined,
): { steering: Steering; mayBeIgnored: boolean } {
  const endpoints = model?.endpoints
  if (!Array.isArray(endpoints) || endpoints.length === 0) {
    return {
      steering: { ...steering, order: [...steering.order] },
      mayBeIgnored: false,
    }
  }
  const byTag = new Map<string, boolean | null | undefined>()
  for (const ep of endpoints) {
    if (ep.tag !== "") byTag.set(ep.tag, ep.supportsReasoningEffort)
  }
  const reordered = [...steering.order].sort(
    (a, b) => endpointCapabilityTier(byTag.get(a)) - endpointCapabilityTier(byTag.get(b)),
  )
  const mayBeIgnored =
    steering.order.length > 0 && steering.order.every((tag) => byTag.get(tag) === false)
  return {
    steering: { ...steering, order: reordered },
    mayBeIgnored,
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

// The body with the steering block's provider sub-object injected under the
// `provider` key — or the input returned untouched when it already carries a
// `provider` key (the plugin never clobbers routing the user or a provider
// configured) or is not a JSON object. The injected routing object is built
// field-by-field, never spread from the steering block, so the raw block's
// top-level `model` field (or any unknown key) cannot reach the body; an
// absent `quantizations` stays absent (OpenRouter reads the key's presence).
//
// Contract the wiring relies on: the SAME reference comes back when nothing
// was injected, a NEW object when it was — reference inequality is the
// "re-create the Request" signal.
export function injectSteering(body: unknown, steering: Steering): unknown {
  if (!isPlainObject(body) || Object.hasOwn(body, "provider")) return body
  return {
    ...body,
    provider: {
      order: steering.order,
      ignore: steering.ignore,
      ...(steering.quantizations === undefined ? {} : { quantizations: steering.quantizations }),
      allow_fallbacks: steering.allow_fallbacks,
    },
  }
}

// The body with `reasoning: { effort }` added — or the input untouched when
// it already carries `reasoning`, the legacy `reasoning_effort` field, or any
// per-turn / provider-native effort marker (an explicit #variant, per-turn
// marker, user config or another plugin wins; the plugin never clobbers or
// conflicts with a reasoning choice it did not make) or is not a JSON object.
// Reference inequality is the wiring's "re-create the Request" signal.
export function injectReasoning(body: unknown, effort: string): unknown {
  if (!isPlainObject(body)) return body
  if (Object.hasOwn(body, "reasoning") || Object.hasOwn(body, "reasoning_effort")) return body
  if (requestedEffortOf(body, undefined, null) !== null) return body
  return { ...body, reasoning: { effort } }
}

const MAX_EFFORT_LENGTH = 120

// Normalizes an untrusted effort/variant token: rejects non-strings, strips
// control characters and line separators, collapses whitespace, ignores empty
// values and unset sentinels ("default", "thinking_level_unspecified"), and
// canonicalizes known gateway efforts to lowercase (so Google REST uppercase
// "HIGH"/"LOW" compares cleanly against catalog defaults).
export function normalizeEffort(raw: unknown): string | null {
  if (typeof raw !== "string") return null
  const flat = raw
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
  if (flat === "") return null
  const cleaned = flat.length > MAX_EFFORT_LENGTH ? `${flat.slice(0, MAX_EFFORT_LENGTH - 1)}…` : flat
  const lower = cleaned.toLowerCase()
  if (lower === "default" || lower === "thinking_level_unspecified") return null
  if ((GATEWAY_EFFORTS as readonly string[]).includes(lower)) return lower
  return cleaned
}

// Resolves the reasoning effort the request actually asked for across
// OpenAI/OpenRouter, Anthropic, and Google Gemini request shapes:
//   1. Per-turn cache-preserving markers (`body.input` configuration_update;
//      `body.messages` system output_config), stopping at the most recent
//      marker in each array without reviving superseded markers;
//   2. Top-level body effort fields (`reasoning.effort`, `reasoning_effort`,
//      `output_config.effort`, Gemini `thinkingLevel` / `thinking_level`);
//   3. The catalog effort actually injected by `injectReasoning` on alias turns;
//   4. The explicit `#variant` fallback.
export function requestedEffortOf(
  body: unknown,
  variant: unknown,
  injected: string | null,
): string | null {
  if (isPlainObject(body)) {
    if (Array.isArray(body.input)) {
      for (let i = body.input.length - 1; i >= 0; i--) {
        const item = body.input[i]
        if (isPlainObject(item) && item.type === "configuration_update") {
          const effort = isPlainObject(item.reasoning) ? normalizeEffort(item.reasoning.effort) : null
          if (effort !== null) return effort
          break
        }
      }
    }
    if (Array.isArray(body.messages)) {
      for (let i = body.messages.length - 1; i >= 0; i--) {
        const item = body.messages[i]
        if (isPlainObject(item) && item.role === "system" && isPlainObject(item.output_config)) {
          const effort = normalizeEffort(item.output_config.effort)
          if (effort !== null) return effort
          break
        }
      }
    }
    const candidates: unknown[] = [
      isPlainObject(body.reasoning) ? body.reasoning.effort : undefined,
      body.reasoning_effort,
      isPlainObject(body.output_config) ? body.output_config.effort : undefined,
      isPlainObject(body.generationConfig) && isPlainObject(body.generationConfig.thinkingConfig)
        ? body.generationConfig.thinkingConfig.thinkingLevel
        : undefined,
      isPlainObject(body.generation_config) && isPlainObject(body.generation_config.thinking_config)
        ? body.generation_config.thinking_config.thinking_level
        : undefined,
      isPlainObject(body.generation_config) ? body.generation_config.thinking_level : undefined,
    ]
    for (const candidate of candidates) {
      const effort = normalizeEffort(candidate)
      if (effort !== null) return effort
    }
  }
  const fromInjected = normalizeEffort(injected)
  if (fromInjected !== null) return fromInjected
  return normalizeEffort(variant)
}

// normalize_provider (vendor/model_compare.py): casefold the name and strip
// ALL non-alphanumeric characters — "Z.AI", "z-ai" and "z ai" all normalize
// to "zai". JS toLowerCase stands in for Python's casefold (provider display
// names are ASCII in practice; a non-ASCII residue the casefold would keep is
// stripped by the character class either way).
export function normalizeProvider(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "")
}

// The provider part of a routing reference: the text before the first `/`
// (`novita/fp8`, `deepinfra/fp8/flex` → `novita`/`deepinfra`), or the whole
// string when it carries none — a served display name (`Novita`) is therefore
// its own provider part. Applied to BOTH sides symmetrically (spike fact 3:
// the served string is a display name, never the script's tagged-slug form).
export function providerPart(ref: string): string {
  const slash = ref.indexOf("/")
  return slash === -1 ? ref : ref.slice(0, slash)
}

// Tri-state served-endpoint verdict for one response: compare the response's
// `provider` string against the steering `order` actually applied to the
// request (and, when catalog `endpoints` metadata is available, each order
// tag's mapped `providerName` display name — e.g. `mancer/fp8` -> "Mancer 2",
// `google-vertex/global` -> "Google", `claude-on-aws` -> "Claude Platform on AWS").
// An absent/unparseable provider returns `{ endpoint: null, steering: "unknown" }`;
// an absent/empty order returns `{ endpoint: provider, steering: "unknown" }`;
// otherwise returns "in-order" or "not-in-order".
export function captureEndpoint(
  provider: string | null,
  order: string[] | null,
  endpoints?: ModelEntry["endpoints"],
): { endpoint: string | null; steering: SteeringVerdict } {
  if (provider === null) return { endpoint: null, steering: "unknown" }
  const served = normalizeProvider(providerPart(provider))
  if (served === "") return { endpoint: null, steering: "unknown" }
  const entries = order ?? []
  if (entries.length === 0) return { endpoint: provider, steering: "unknown" }
  const namesByTag = new Map<string, Set<string>>()
  const namesBySlug = new Map<string, Set<string>>()
  for (const ep of endpoints ?? []) {
    const normName = normalizeProvider(ep.providerName)
    if (normName === "" || ep.tag === "") continue
    let tagSet = namesByTag.get(ep.tag)
    if (tagSet === undefined) {
      tagSet = new Set()
      namesByTag.set(ep.tag, tagSet)
    }
    tagSet.add(normName)
    const slug = normalizeProvider(providerPart(ep.tag))
    if (slug !== "") {
      let slugSet = namesBySlug.get(slug)
      if (slugSet === undefined) {
        slugSet = new Set()
        namesBySlug.set(slug, slugSet)
      }
      slugSet.add(normName)
    }
  }
  const matched = entries.some((entry) => {
    const slug = normalizeProvider(providerPart(entry))
    if (slug === served) return true
    if (namesByTag.get(entry)?.has(served) === true) return true
    if (slug !== "" && namesBySlug.get(slug)?.has(served) === true) return true
    return false
  })
  return { endpoint: provider, steering: matched ? "in-order" : "not-in-order" }
}
