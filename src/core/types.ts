// src/core/types.ts
// Shared vocabulary for the plugin's core (design §4): pure types plus the
// pinned-tag weight defaults. No OpenCode imports, no I/O.

export type Priority = "balanced" | "price" | "quality"

export type Weights = { quality: number; price: number; context: number; age: number }

// One measured reasoning effort (catalog v6): the AA intelligence index at
// that effort, AA's reference-price benchmark cost per task (display-only,
// never scored), and the record's provenance. `null` marks a missing value;
// the record itself survives so the effort can still be offered as a variant.
export type ReasoningDepth = {
  effort: string
  index: number | null
  cost_per_task_usd: number | null
  source: string | null
  as_of: string | null
}

// The v6 per-model reasoning block. `supported_efforts` is what OpenRouter
// accepts as a discrete effort (expanded upstream, never null); `depths` is
// what some source measured (empty when nothing did). The raw flags are kept
// for provenance and for the single-state/non-reasoning display rules.
export type EffortBasis = "measured" | "unlabeled"

export type Reasoning = {
  default_effort: string | null
  supported_efforts: string[]
  default_enabled: boolean | null
  mandatory: boolean | null
  supports_max_tokens: boolean | null
  // Optional canonical target fields (present when emitted by the updated
  // producer; absent on pre-update catalogs, which fall back to qualityEffort).
  preferred_effort?: string | null
  effort_basis?: EffortBasis | null
  highest_supported?: string | null
  depths: ReasoningDepth[]
}

export type ModelEntry = {
  id: string
  name: string
  // The raw catalog carries the effective-tier input/output split alongside
  // the blended value; validation copies the split through only when it is a
  // finite number (anything else is dropped to undefined), so the split
  // survives at runtime (optional for older/narrow documents).
  pricing: {
    input_per_1m?: number
    output_per_1m?: number
    blended_per_1m: number
  }
  context: number
  quality: number | null
  // The effort `quality` was measured at (catalog v6 `quality_effort`) — the
  // best measured selectable depth, which may differ from `default_effort`. The
  // alias request pins exactly this effort; the sentinel "reasoning" is a
  // catalog label, never a gateway value. Optional only for hand-built /
  // legacy projected entries: validateCatalog always writes it (null or a
  // string), and validateStoredCatalog requires it on cached records.
  qualityEffort?: string | null
  // The per-endpoint catalog entries (v6 `endpoints`), projected to the
  // fields the served-endpoint toast reads: the provider display name, the
  // tagged slug, and the endpoint's quantization. Optional for hand-built /
  // legacy projected entries.
  endpoints?: Array<{
    providerName: string
    tag: string
    quantization: string | null
    supportsReasoningEffort?: boolean | null
    // Sanitized copy of the raw supported_parameters list; null when the raw
    // field is absent or invalid. Kept for the text-generation eligibility
    // guard and for the stored-catalog round trip (null vs [] vs absent).
    supportedParameters?: string[] | null
  }>
  // The model's derived default precision (v6 `default_precision`), used to
  // mark an endpoint's quantization as default/sub-default/above-default.
  // Optional for hand-built / legacy projected entries.
  defaultPrecision?: string | null
  // Present when the raw block projects cleanly (absent stays absent).
  reasoning?: Reasoning
  // The steering block (F-11/F-12): upstream records the provider's
  // endpoint-routing hints as { model, provider: { order, ignore,
  // quantizations?, allow_fallbacks } }; the projection unwraps the provider
  // sub-object into this shape and never projects the top-level `model`.
  // Present only when the raw block projects cleanly (absent stays absent).
  steering?: {
    order: string[]
    ignore: string[]
    quantizations?: string[]
    allow_fallbacks: boolean
  }
  scores: {
    quality: number
    price: number
    context: number
    age: number
    overall: Record<Priority, number>
  }
}

export type Catalog = {
  generatedAt: string
  weights: Partial<Record<Priority, Partial<Weights>>>
  rankings: Partial<Record<Priority, string[]>>
  models: ModelEntry[]
}

// Upstream's PRIORITY_WEIGHTS at the pinned tag (v0.7.0; unchanged since v0.3.0). Used when a
// document carries no `parameters.weights` at all (design §5); individual
// missing keys fall back to weight 0 instead.
export const DEFAULT_WEIGHTS: Record<Priority, Weights> = {
  balanced: { quality: 0.4, price: 0.4, context: 0.1, age: 0.1 },
  price: { quality: 0.2, price: 0.6, context: 0.1, age: 0.1 },
  quality: { quality: 0.6, price: 0.2, context: 0.1, age: 0.1 },
}

// A validated catalog plus when the plugin itself accepted it. The plugin's
// own clock, not `generated_at`, is the data age (design §5, §9).
export type Sourced = { doc: Catalog; acquiredAt: number }

// Tri-state steering verdict for a session's last primary reply: "in-order"
// and "not-in-order" require BOTH a non-empty steering `order` actually applied
// to the request AND a parseable served `provider` in the response; everything
// else (non-alias requests, missing catalog/steering, pre-existing `provider`,
// or an unreported/unreadable response `provider`) is "unknown".
export type SteeringVerdict = "in-order" | "not-in-order" | "unknown"

// Per-session capture record for the session's most recent successful (2xx)
// primary HTTP reply across all providers. Written synchronously as a
// placeholder on response headers and upgraded via the 4 KB pass-through peek
// when `seq` still matches the session's latest counter.
export type LastReply = {
  sessionID: string
  providerID: string
  requestedModel: string
  at: number
  seq: number

  servedModel: string | null
  endpoint: string | null
  steering: SteeringVerdict
  requestedEffort: string | null
  effortBasis?: EffortBasis | null
  effortMayBeIgnored?: boolean
}

// Shared wire projection for the report RPC payload, ReportContext.capture,
// lastResponseLine (src/opencode/commands.ts), and toCapture (src/tui.tsx).
export type CapturePayload = {
  provider: string
  endpoint: string | null
  model: string
  steering: SteeringVerdict
}
