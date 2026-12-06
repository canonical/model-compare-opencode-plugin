// tests/unit/eligibility.test.ts
// The text-generation eligibility rule: a model is ineligible only when every
// endpoint has a known parameter list and none advertises a generation
// parameter. Unknown metadata fails open.
import { readFileSync } from "node:fs"
import { describe, expect, test } from "vitest"
import { validateCatalog } from "../../src/core/catalog"
import type { ModelEntry } from "../../src/core/types"
import { GENERATION_PARAMETERS, isTextGenerationCapable } from "../../src/core/eligibility"

type Endpoints = NonNullable<ModelEntry["endpoints"]>

function ep(params: string[] | null): Endpoints[number] {
  return {
    providerName: "P",
    tag: "p",
    quantization: "fp8",
    supportsReasoningEffort: params?.includes("reasoning_effort") ?? null,
    supportedParameters: params,
  }
}

function model(endpoints?: Endpoints): ModelEntry {
  return {
    id: "synthetic/model",
    name: "Synthetic Model",
    pricing: { blended_per_1m: 1 },
    context: 128000,
    quality: null,
    qualityEffort: null,
    scores: {
      quality: 0.5,
      price: 0.5,
      context: 0.5,
      age: 0.5,
      overall: { balanced: 0.5, price: 0.5, quality: 0.5 },
    },
    ...(endpoints === undefined ? {} : { endpoints }),
  }
}

describe("isTextGenerationCapable", () => {
  test("no endpoints is unknown and eligible", () => {
    expect(isTextGenerationCapable(model())).toBe(true)
  })

  test("an empty endpoint list is unknown and eligible", () => {
    expect(isTextGenerationCapable(model([]))).toBe(true)
  })

  test("a tool-only endpoint is ineligible", () => {
    expect(isTextGenerationCapable(model([ep(["tools", "tool_choice"])]))).toBe(false)
  })

  test("a max_tokens endpoint is eligible", () => {
    expect(isTextGenerationCapable(model([ep(["max_tokens"])]))).toBe(true)
  })

  test("mixed capable and tool-only endpoints are eligible", () => {
    expect(isTextGenerationCapable(model([ep(["tools"]), ep(["temperature"])]))).toBe(true)
  })

  test("mixed known and unknown endpoints are eligible", () => {
    expect(isTextGenerationCapable(model([ep(["tools"]), ep(null)]))).toBe(true)
  })

  test("null parameters are unknown and eligible", () => {
    expect(isTextGenerationCapable(model([ep(null)]))).toBe(true)
  })

  test("undefined parameters are unknown and eligible", () => {
    expect(
      isTextGenerationCapable(model([{ ...ep([]), supportedParameters: undefined }])),
    ).toBe(true)
  })

  test("an empty known parameter list is ineligible", () => {
    expect(isTextGenerationCapable(model([ep([])]))).toBe(false)
  })

  test("GENERATION_PARAMETERS matches the vendored v0.7.16 set", () => {
    const text = readFileSync("vendor/model_compare.py", "utf8")
    const match = /TEXT_GENERATION_PARAMETERS = frozenset\(\s*\{([\s\S]*?)\}\s*\)/.exec(text)
    expect(match).not.toBeNull()
    const vendor = [...match![1].matchAll(/"([^"]+)"/g)].map((m) => m[1]).sort()
    expect([...GENERATION_PARAMETERS].sort()).toEqual(vendor)
  })

  test("the regression fixture marks the tool-only first model ineligible", () => {
    const raw = JSON.parse(readFileSync("fixtures/catalog-tool-only.json", "utf8"))
    const result = validateCatalog(raw)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const byId = new Map(result.catalog.models.map((m) => [m.id, m]))
    const tool = byId.get("acme/tool")
    const chat = byId.get("acme/chat")
    expect(tool).toBeDefined()
    expect(chat).toBeDefined()
    expect(isTextGenerationCapable(tool!)).toBe(false)
    expect(isTextGenerationCapable(chat!)).toBe(true)
  })
})
