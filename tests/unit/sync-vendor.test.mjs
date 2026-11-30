// tests/unit/sync-vendor.test.mjs
import { readFileSync } from "node:fs"
import { describe, expect, test } from "vitest"
import { changelogSection, fetchOK, validateTag } from "../../scripts/sync-vendor.mjs"

const SAMPLE_CHANGELOG = [
  "# Changelog",
  "",
  "## [Unreleased]",
  "",
  "- Upcoming work.",
  "",
  "## [0.7.10] - 2026-11-09",
  "",
  "- Added LiteLLM artifacts.",
  "",
  "## [0.7.2] - 2026-10-30",
  "",
  "- Added terminal pager.",
  "",
  "## [0.7.1] - 2026-10-29",
  "",
  "- Tooltip polish.",
  "",
  "## [0.7.0] - 2026-10-28",
  "",
  "- Schema v6 best-selectable-depth quality.",
  "",
].join("\n")

describe("changelogSection", () => {
  test("disambiguates prefix-colliding versions (0.7.1 does not match 0.7.10 or 0.7.1-rc1)", () => {
    const withPrerelease = [
      "## [0.7.10] - 2026-11-09",
      "- Ten.",
      "",
      "## [0.7.1-rc1] - 2026-10-29",
      "- Release candidate.",
      "",
      "## [0.7.1] - 2026-10-29",
      "- Exact 0.7.1.",
      "",
      "## [0.7.0] - 2026-10-28",
      "- Zero.",
    ].join("\n")

    expect(changelogSection(withPrerelease, "0.7.1")).toBe(
      ["## [0.7.1] - 2026-10-29", "- Exact 0.7.1."].join("\n"),
    )
    expect(changelogSection("## 0.7.10\n- Ten.\n\n## 0.7.1\n- One.\n", "0.7.1")).toBe(
      "## 0.7.1\n- One.",
    )
  })

  test("extracts a single tag's section when no previous tag is supplied or when equal", () => {
    const expected = ["## [0.7.10] - 2026-11-09", "", "- Added LiteLLM artifacts."].join("\n")
    expect(changelogSection(SAMPLE_CHANGELOG, "0.7.10")).toBe(expected)
    expect(changelogSection(SAMPLE_CHANGELOG, "v0.7.10", "v0.7.10")).toBe(expected)
  })

  test("extracts the full contiguous range from target tag down to (excluding) previousTag on multi-tag jumps", () => {
    expect(changelogSection(SAMPLE_CHANGELOG, "v0.7.10", "v0.7.0")).toBe(
      [
        "## [0.7.10] - 2026-11-09",
        "",
        "- Added LiteLLM artifacts.",
        "",
        "## [0.7.2] - 2026-10-30",
        "",
        "- Added terminal pager.",
        "",
        "## [0.7.1] - 2026-10-29",
        "",
        "- Tooltip polish.",
      ].join("\n"),
    )
  })

  test("falls back to the single target section if previousTag is missing or ordered above target", () => {
    const expected = ["## [0.7.2] - 2026-10-30", "", "- Added terminal pager."].join("\n")
    expect(changelogSection(SAMPLE_CHANGELOG, "0.7.2", "v0.6.0")).toBe(expected)
    expect(changelogSection(SAMPLE_CHANGELOG, "0.7.2", "v0.7.10")).toBe(expected)
  })

  test("returns null when the target version is absent from the changelog", () => {
    expect(changelogSection(SAMPLE_CHANGELOG, "9.9.9", "0.7.0")).toBeNull()
  })

  test("scripts/sync-vendor.mjs guards its CLI entrypoint with invokedDirectly", () => {
    const src = readFileSync("scripts/sync-vendor.mjs", "utf8")
    expect(src).toMatch(/invokedDirectly\(import\.meta\.url,\s*process\.argv\[1\]\)/)
  })
})

describe("sync-vendor tag validation and HTTPS-only manual redirects (L7)", () => {
  test("validateTag accepts valid semver/ref tags and rejects traversal/injection payloads", () => {
    expect(validateTag("v0.7.12")).toBe("v0.7.12")
    expect(validateTag("v1.0.0-rc.1")).toBe("v1.0.0-rc.1")
    for (const bad of ["", "../evil", "v1/../../x", "v1?foo=bar", "v1#frag", "-v1", ".hidden", "v1 two"]) {
      expect(() => validateTag(bad), bad).toThrow(/invalid tag/)
    }
  })

  test("fetchOK uses manual redirect mode + AbortSignal and refuses http redirects before contacting target", async () => {
    const calls = []
    const fetchImpl = async (url, init) => {
      calls.push({ url: String(url), redirect: init?.redirect, hasSignal: init?.signal instanceof AbortSignal })
      return new Response(null, { status: 302, headers: { location: "http://evil.example/payload" } })
    }
    await expect(
      fetchOK("https://api.github.com/repos/canonical/model-compare/git/refs/tags/v0.7.12", "tag", {
        fetchImpl,
      }),
    ).rejects.toThrow(/leaves https/i)
    expect(calls).toEqual([
      {
        url: "https://api.github.com/repos/canonical/model-compare/git/refs/tags/v0.7.12",
        redirect: "manual",
        hasSignal: true,
      },
    ])
  })

  test("fetchOK follows https redirects manually", async () => {
    let n = 0
    const fetchImpl = async () => {
      n++
      if (n === 1) {
        return new Response(null, {
          status: 301,
          headers: { location: "https://raw.githubusercontent.com/canonical/model-compare/abc/model_compare.py" },
        })
      }
      return new Response("ok", { status: 200 })
    }
    const res = await fetchOK("https://example.com/start", "test", { fetchImpl })
    expect(await res.text()).toBe("ok")
    expect(n).toBe(2)
  })
})
