// scripts/lib/https-fetch.mjs
// Shared manual-redirect HTTPS-only fetch with timeout for maintainer scripts (L7):
// follows redirects manually so a redirect leaving https:// is refused BEFORE
// the plaintext target is ever contacted, and bounds the whole chain with
// AbortSignal.timeout.

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
const DEFAULT_MAX_HOPS = 5
const DEFAULT_TIMEOUT_MS = 30_000

export async function fetchHttps(
  url,
  what,
  { fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_TIMEOUT_MS, maxHops = DEFAULT_MAX_HOPS } = {},
) {
  let initial
  try {
    initial = new URL(url)
  } catch {
    throw new Error(`${what}: malformed URL (${url})`)
  }
  if (initial.protocol !== "https:") {
    throw new Error(`${what}: refusing non-https URL (${url})`)
  }
  if (initial.username !== "" || initial.password !== "") {
    throw new Error(`${what}: refusing URL with embedded credentials`)
  }

  const signal = AbortSignal.timeout(timeoutMs)
  let current = initial.href
  for (let hops = 0; ; hops++) {
    const res = await fetchImpl(current, { signal, redirect: "manual" })
    if (REDIRECT_STATUSES.has(res.status)) {
      await res.body?.cancel().catch(() => {})
      if (hops >= maxHops) {
        throw new Error(`${what}: too many redirects (more than ${maxHops} hops)`)
      }
      const location = res.headers?.get("location")
      if (location === null || location === undefined || location.trim() === "") {
        throw new Error(`${what}: redirect ${res.status} without a Location header`)
      }
      let target
      try {
        target = new URL(location, current)
      } catch {
        throw new Error(`${what}: redirect ${res.status} with unparseable Location header`)
      }
      if (target.protocol !== "https:") {
        throw new Error(`${what}: refusing redirect that leaves https (${target.href})`)
      }
      if (target.username !== "" || target.password !== "") {
        throw new Error(`${what}: refusing redirect target with embedded credentials`)
      }
      current = target.href
      continue
    }
    return res
  }
}
