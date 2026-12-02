// src/core/eligibility.ts
// The text-generation eligibility rule (design §6.1). Pure, no I/O.
//
// A model is ineligible only when every endpoint has a known parameter list
// and none of those lists contains a generation parameter. Missing or
// malformed metadata is unknown and therefore eligible (fail open): older
// catalogs and custom sources predate `supported_parameters`, and an unknown
// model must not silently empty the pool.

import type { ModelEntry } from "./types"

// Text-generation controls, mirroring upstream v0.7.14's
// TEXT_GENERATION_PARAMETERS exactly. `tools`, `tool_choice`,
// `parallel_tool_calls` and `web_search_options` are deliberately absent:
// they prove the model can call tools, not that it can answer. The
// alignment is tested in tests/unit/eligibility.test.ts so a vendor bump
// cannot silently diverge from the plugin.
export const GENERATION_PARAMETERS: ReadonlySet<string> = new Set([
  "max_tokens",
  "max_completion_tokens",
  "temperature",
  "top_p",
  "top_k",
  "top_a",
  "min_p",
  "stop",
  "seed",
  "frequency_penalty",
  "presence_penalty",
  "repetition_penalty",
  "logit_bias",
  "logprobs",
  "top_logprobs",
  "response_format",
  "structured_outputs",
  "prediction",
  "reasoning",
  "include_reasoning",
  "reasoning_effort",
  "verbosity",
])

// True unless every endpoint's parameter list is known and none contains a
// text-generation parameter. `null` and `undefined` both mean unknown; the
// rule must not test `=== null` alone.
export function isTextGenerationCapable(model: ModelEntry): boolean {
  const endpoints = model.endpoints
  if (!Array.isArray(endpoints) || endpoints.length === 0) return true

  let sawKnown = false
  let sawUnknown = false
  for (const endpoint of endpoints) {
    const params = endpoint.supportedParameters
    if (!Array.isArray(params)) {
      sawUnknown = true
      continue
    }
    sawKnown = true
    if (params.some((param) => GENERATION_PARAMETERS.has(param))) return true
  }
  return sawUnknown || !sawKnown
}
