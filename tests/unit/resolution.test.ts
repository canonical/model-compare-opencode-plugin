// tests/unit/resolution.test.ts
// planPicks' eligibilityDoc pass-through: a doc:null pass can still test a
// stored pin against the last-known-good catalog.
import { describe, expect, test } from "vitest"
import type { Config } from "../../src/config"
import type { Catalog, ModelEntry } from "../../src/core/types"
import { planPicks } from "../../src/opencode/resolution"

const NOW = 1_000_000_000_000
const config: Config = {
  source: "auto",
  defaultPriority: "balanced",
  fallback: null,
  weights: {},
  pinDays: 14,
  minLead: 0.03,
  catalogURL: "https://example.com/catalog.json",
  scriptPath: null,
}

function toolOnly(): ModelEntry {
  return {
    id: "a/bad",
    name: "Tool",
    pricing: { blended_per_1m: 0 },
    context: 1_000_000,
    quality: null,
    qualityEffort: null,
    endpoints: [
      {
        providerName: "Tool",
        tag: "tool",
        quantization: "unknown",
        supportsReasoningEffort: false,
        supportedParameters: ["tools", "tool_choice"],
      },
    ],
    scores: {
      quality: 0,
      price: 1,
      context: 0,
      age: 1,
      overall: { balanced: 0.5, price: 0.7, quality: 0.3 },
    },
  }
}

function chat(): ModelEntry {
  return {
    ...toolOnly(),
    id: "a/good",
    name: "Chat",
    pricing: { blended_per_1m: 1 },
    quality: 20,
    endpoints: [
      {
        providerName: "Chat",
        tag: "chat",
        quantization: "unknown",
        supportsReasoningEffort: false,
        supportedParameters: ["temperature"],
      },
    ],
    scores: {
      quality: 0.4,
      price: 0.4,
      context: 0.4,
      age: 0.4,
      overall: { balanced: 0.4, price: 0.4, quality: 0.4 },
    },
  }
}

function doc(): Catalog {
  return {
    generatedAt: "2026-12-02T00:00:00+00:00",
    weights: {},
    rankings: { balanced: ["a/bad"] },
    models: [toolOnly()],
  }
}

describe("planPicks — eligibilityDoc", () => {
  test("a doc:null pass skips an ineligible stored pin", () => {
    const plan = planPicks({
      config,
      doc: null,
      eligibilityDoc: doc(),
      runnable: new Set(["a/bad"]),
      pins: { balanced: { v: 1, id: "a/bad", since: NOW - 1000 } },
      now: NOW,
    })
    expect(plan.picks.balanced).toEqual({ id: null, fromFallback: false })
    expect(plan.enabled.balanced).toBe(false)
    expect(plan.notices).toContain("pin skipped: a/bad cannot generate text")
  })

  test("a doc:null pass without an eligibilityDoc trusts a runnable pin", () => {
    const plan = planPicks({
      config,
      doc: null,
      eligibilityDoc: null,
      runnable: new Set(["a/bad"]),
      pins: { balanced: { v: 1, id: "a/bad", since: NOW - 1000 } },
      now: NOW,
    })
    expect(plan.picks.balanced).toEqual({ id: "a/bad", fromFallback: false })
  })

  test("a fresh doc wins over an explicit null eligibilityDoc", () => {
    const plan = planPicks({
      config,
      doc: {
        generatedAt: "2026-12-02T00:00:00+00:00",
        weights: {},
        rankings: { balanced: ["a/bad", "a/good"] },
        models: [toolOnly(), chat()],
      },
      eligibilityDoc: null,
      runnable: new Set(["a/bad", "a/good"]),
      pins: { balanced: { v: 1, id: "a/bad", since: NOW - 1000 } },
      now: NOW,
    })
    expect(plan.picks.balanced).toEqual({ id: "a/good", fromFallback: false })
  })
})
