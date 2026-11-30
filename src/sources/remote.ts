// src/sources/remote.ts
// The remote catalog source (design §5, §8, §9): fetch the published catalog
// document, validate it, and persist it as a versioned record so the last
// accepted document survives restarts (§9's offline path). A record younger
// than the TTL is served without a network round-trip; any fetch or validation
// failure falls back to the cached record at any age, and fetchRemote only
// rejects when there is no usable record at all.

import { isIP } from "node:net"
import { validateCatalog } from "../core/catalog"
import type { Sourced } from "../core/types"
import {
  readCachedDoc,
  remoteIdentity,
  writeCachedDoc,
  type Storage,
} from "../opencode/storage"
import { dropWarningsFromRaw } from "./drops"

// The cache is revalidated after six hours (design §8).
const DEFAULT_TTL_MS = 6 * 60 * 60 * 1000

// A fetch that has not answered by then is aborted (design §4: "HTTPS fetch
// with timeout"). Without it a dead socket would hold the refresh tick's
// non-overlap guard forever.
const DEFAULT_FETCH_TIMEOUT_MS = 30_000

// The body size cap (hostile-input hardening): `catalogURL` is user-pointable
// and the body is buffered whole for JSON.parse, so a hostile server must not
// be able to exhaust memory. 16 MiB is far above any sane catalog (the
// recorded fixture is well under 1 MiB).
const MAX_BODY_BYTES = 16 * 1024 * 1024 // 16 MiB

// Body-read failures share one taxonomy, the invalid-JSON reason style.
function bodyTooLargeReason(): string {
  return `invalid JSON in response (response body exceeds the ${MAX_BODY_BYTES / (1024 * 1024)} MiB cap)`
}

// Read the body as text, enforcing MAX_BODY_BYTES and respecting the request's
// AbortSignal while reading: the stream is cancelled the moment the cap or
// timeout is hit, freeing the connection immediately.
async function readCappedText(
  response: Response,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<{ ok: true; text: string } | { ok: false }> {
  const body = response.body
  if (body === null) return { ok: true, text: "" }
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  let onAbort: (() => void) | undefined
  const abortPromise =
    signal === undefined
      ? null
      : new Promise<never>((_resolve, reject) => {
          onAbort = () => reject(signal.reason ?? new Error("aborted"))
          if (signal.aborted) onAbort()
          else signal.addEventListener("abort", onAbort, { once: true })
        })
  void abortPromise?.catch(() => {})
  try {
    for (;;) {
      const next =
        abortPromise === null
          ? await reader.read()
          : await Promise.race([reader.read(), abortPromise])
      if (next.done) break
      if (next.value === undefined) continue
      total += next.value.byteLength
      if (total > maxBytes) return { ok: false }
      chunks.push(next.value)
    }
  } finally {
    if (signal !== undefined && onAbort !== undefined) {
      signal.removeEventListener("abort", onAbort)
    }
    // On overflow, abort, or completion, release the underlying stream/socket.
    await reader.cancel().catch(() => {})
  }
  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return { ok: true, text: new TextDecoder().decode(bytes) }
}

function isBlockedIpv4(a: number, b: number): boolean {
  if (a === 0) return true // 0.0.0.0/8 unspecified
  if (a === 10) return true // 10.0.0.0/8 private
  if (a === 100 && b >= 64 && b <= 127) return true // 100.64.0.0/10 shared/CGNAT
  if (a === 127) return true // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true // 169.254.0.0/16 link-local / IMDS
  if (a === 172 && b >= 16 && b <= 31) return true // 172.16.0.0/12 private
  if (a === 192 && b === 168) return true // 192.168.0.0/16 private
  if (a >= 224) return true // multicast / reserved / broadcast
  return false
}

function parseIpv6Groups(address: string): number[] | null {
  const halves = address.split("::")
  if (halves.length > 2) return null
  const parseSide = (part: string): number[] | null => {
    if (part === "") return []
    const tokens = part.split(":")
    const groups: number[] = []
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i]!
      if (token.includes(".")) {
        if (i !== tokens.length - 1 || isIP(token) !== 4) return null
        const octets = token.split(".").map(Number)
        groups.push((octets[0]! << 8) | octets[1]!, (octets[2]! << 8) | octets[3]!)
      } else {
        if (!/^[0-9a-f]{1,4}$/i.test(token)) return null
        groups.push(Number.parseInt(token, 16))
      }
    }
    return groups
  }
  const left = parseSide(halves[0]!)
  if (left === null) return null
  if (halves.length === 1) return left.length === 8 ? left : null
  const right = parseSide(halves[1]!)
  if (right === null) return null
  const missing = 8 - (left.length + right.length)
  if (missing < 1) return null
  return [...left, ...new Array<number>(missing).fill(0), ...right]
}

function isBlockedIpv6(address: string): boolean {
  const groups = parseIpv6Groups(address)
  if (groups === null) return true
  const allZeroPrefix6 =
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0
  if (allZeroPrefix6 && groups[6] === 0 && (groups[7] === 0 || groups[7] === 1)) return true // :: and ::1
  if ((groups[0]! & 0xfe00) === 0xfc00) return true // fc00::/7 unique local
  if ((groups[0]! & 0xffc0) === 0xfe80) return true // fe80::/10 link-local
  if ((groups[0]! & 0xffc0) === 0xfec0) return true // fec0::/10 deprecated site-local
  if ((groups[0]! & 0xff00) === 0xff00) return true // ff00::/8 multicast
  // 100::/64 discard-only prefix (RFC 6666)
  if (groups[0] === 0x0100 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0) return true
  // 64:ff9b:1::/48 NAT64 local-use prefix (RFC 8215)
  if (groups[0] === 0x0064 && groups[1] === 0xff9b && groups[2] === 0x0001) return true
  // 2002::/16 6to4 (RFC 3056): embedded IPv4 in groups[1] and groups[2]
  if (groups[0] === 0x2002) {
    const a = groups[1]! >> 8
    const b = groups[1]! & 0xff
    return isBlockedIpv4(a, b)
  }
  // IPv4-mapped ::ffff:0:0/96
  const isIpv4Mapped =
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0xffff
  // IPv4-translated ::ffff:0:0:0/96 (RFC 2765)
  const isIpv4Translated =
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0xffff &&
    groups[5] === 0
  // IPv4-compatible ::/96 or NAT64 well-known prefix 64:ff9b::/96
  const isNat64 =
    groups[0] === 0x0064 &&
    groups[1] === 0xff9b &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0
  if (isIpv4Mapped || isIpv4Translated || allZeroPrefix6 || isNat64) {
    const a = groups[6]! >> 8
    const b = groups[6]! & 0xff
    return isBlockedIpv4(a, b)
  }
  return false
}

const LOCAL_HOSTNAMES = new Set([
  "localhost",
  "localhost.localdomain",
  "ip6-localhost",
  "ip6-loopback",
])

function isBlockedHostname(hostname: string): boolean {
  const clean = hostname.toLowerCase().replace(/\.+$/, "")
  const bare = clean.startsWith("[") && clean.endsWith("]") ? clean.slice(1, -1) : clean
  if (bare === "") return true
  if (
    LOCAL_HOSTNAMES.has(bare) ||
    bare.endsWith(".localhost") ||
    bare.endsWith(".localhost.localdomain")
  ) {
    return true
  }
  const ipKind = isIP(bare)
  if (ipKind === 4) {
    const [a, b] = bare.split(".").map(Number)
    return isBlockedIpv4(a!, b!)
  }
  const v6 = bare.split("%")[0]!
  if (ipKind === 6 || isIP(v6) === 6) {
    return isBlockedIpv6(v6)
  }
  return false
}

// Validates a remote catalog URL (initial option or redirect target):
// must parse cleanly as https:// with a non-empty public hostname and no
// embedded credentials (userinfo). Blocks loopback, private, link-local, and
// special-purpose IPv4/IPv6 literal hosts and local hostnames (validation
// covers literal hosts and redirect targets, not DNS-resolved private IPs).
export function validateRemoteUrl(
  raw: string,
): { ok: true; url: URL } | { ok: false; reason: string } {
  if (/[\u0000-\u001f\u007f]/.test(raw)) {
    return { ok: false, reason: "URL contains control characters" }
  }
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    return { ok: false, reason: "malformed URL" }
  }
  if (parsed.protocol !== "https:") {
    return { ok: false, reason: `must use https (${parsed.protocol})` }
  }
  if (parsed.username !== "" || parsed.password !== "") {
    return { ok: false, reason: "URL must not include credentials" }
  }
  if (parsed.hostname === "") {
    return { ok: false, reason: "URL must include a hostname" }
  }
  if (isBlockedHostname(parsed.hostname)) {
    return { ok: false, reason: `refusing loopback, private, or link-local host (${parsed.hostname})` }
  }
  return { ok: true, url: parsed }
}

// Injectable seams for tests: the network call, the plugin's clock, and the
// TTL (design §8). All default to their production behavior.
export type RemoteDeps = {
  fetch?: typeof fetch
  now?: () => number
  ttlMs?: number
  timeoutMs?: number
  signal?: AbortSignal
}

// One fetch-and-validate attempt as a result object (the fetch itself, the
// HTTP status, the body parse, and the document each get their own reason).
// Network errors surface with their own message; non-OK statuses name the
// status code.
//
// Redirects are followed MANUALLY (Ruling 9): a redirect target is not
// re-checked by the config's https-only catalogURL rule, so a 301 to a
// plaintext http URL would otherwise deliver the catalog unencrypted. Every
// hop's resolved target must be https — the first non-https target fails the
// attempt BEFORE that request is made — and one signal bounds the whole
// chain.
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
const MAX_REDIRECT_HOPS = 5

async function fetchAndValidate(
  url: string,
  doFetch: typeof fetch,
  now: () => number,
  timeoutMs: number,
  callerSignal?: AbortSignal,
): Promise<{ ok: true; sourced: Sourced & { warnings: string[] } } | { ok: false; reason: string }> {
  if (callerSignal?.aborted) {
    return { ok: false, reason: "aborted" }
  }
  const initial = validateRemoteUrl(url)
  if (!initial.ok) {
    return { ok: false, reason: `refusing remote URL: ${initial.reason}` }
  }
  const timeoutSignal = AbortSignal.timeout(timeoutMs)
  const signal =
    callerSignal === undefined ? timeoutSignal : AbortSignal.any([timeoutSignal, callerSignal])
  let current = initial.url.href
  for (let hops = 0; ; hops++) {
    if (callerSignal?.aborted) {
      return { ok: false, reason: "aborted" }
    }
    let response: Response
    try {
      response = await doFetch(current, { signal, redirect: "manual" })
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.message : String(error) }
    }
    if (REDIRECT_STATUSES.has(response.status)) {
      await response.body?.cancel().catch(() => {})
      if (hops >= MAX_REDIRECT_HOPS) {
        return { ok: false, reason: `too many redirects (more than ${MAX_REDIRECT_HOPS} hops)` }
      }
      const location = response.headers?.get("location")
      if (location === null || location === undefined || location.trim() === "") {
        return {
          ok: false,
          reason: `redirect response ${response.status} without a Location header`,
        }
      }
      let target: URL
      try {
        target = new URL(location, current)
      } catch {
        return {
          ok: false,
          reason: `redirect response ${response.status} with an unparseable Location header`,
        }
      }
      const checked = validateRemoteUrl(target.href)
      if (!checked.ok) {
        return {
          ok: false,
          reason: `refusing redirect target: ${checked.reason}`,
        }
      }
      current = checked.url.href
      continue
    }
    return await acceptResponse(response, now, signal, callerSignal)
  }
}

async function acceptResponse(
  response: Response,
  now: () => number,
  signal: AbortSignal,
  callerSignal?: AbortSignal,
): Promise<{ ok: true; sourced: Sourced & { warnings: string[] } } | { ok: false; reason: string }> {
  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    return { ok: false, reason: `HTTP status ${response.status}` }
  }

  // Content-Length, when honest and present, fails before a single body byte
  // is read; readCappedText enforces the same cap for the rest.
  const declared = response.headers?.get("content-length")
  if (declared !== null && declared !== undefined && /^\d+$/.test(declared) && Number(declared) > MAX_BODY_BYTES) {
    await response.body?.cancel().catch(() => {})
    return { ok: false, reason: bodyTooLargeReason() }
  }

  let text: string
  try {
    const read = await readCappedText(response, MAX_BODY_BYTES, signal)
    if (!read.ok) return { ok: false, reason: bodyTooLargeReason() }
    text = read.text
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (callerSignal?.aborted) {
      return { ok: false, reason: "aborted" }
    }
    if (signal.aborted) {
      const reason = signal.reason instanceof Error ? signal.reason.message : message
      return { ok: false, reason: `response body timed out (${reason})` }
    }
    return { ok: false, reason: `failed to read response body (${message})` }
  }

  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { ok: false, reason: `invalid JSON in response (${message})` }
  }

  const validated = validateCatalog(raw)
  if (!validated.ok) {
    return { ok: false, reason: `invalid catalog document: ${validated.reason}` }
  }
  return {
    ok: true,
    sourced: { doc: validated.catalog, acquiredAt: now(), warnings: dropWarningsFromRaw(raw) },
  }
}

// Fetch the remote catalog with a persisted six-hour cache (design §5, §8):
// a fresh record is returned without fetching; otherwise the document is
// fetched, validated, persisted in the document cache of this URL, and returned with
// fromCache: false. A fetch or validation failure returns the cached record
// whatever its age (carrying a warning naming the failure); with no usable
// record the reason is rejected.
export async function fetchRemote(
  url: string,
  storage: Storage,
  deps: RemoteDeps = {},
): Promise<Sourced & { fromCache: boolean; warnings?: string[] }> {
  const doFetch = deps.fetch ?? globalThis.fetch
  const now = deps.now ?? Date.now
  const ttlMs = deps.ttlMs ?? DEFAULT_TTL_MS
  const callerSignal = deps.signal

  if (callerSignal?.aborted) {
    throw new Error("remote source failed: aborted")
  }

  const identity = remoteIdentity(url)
  const rawCached = await readCachedDoc(storage, identity)
  // Ignore any pre-existing empty cached doc so it cannot trap the cache for
  // a full TTL or masquerade as a usable fallback.
  const cached = rawCached !== null && rawCached.doc.models.length > 0 ? rawCached : null
  if (callerSignal?.aborted) {
    throw new Error("remote source failed: aborted")
  }
  if (cached !== null) {
    const age = now() - cached.acquiredAt
    if (age >= 0 && age < ttlMs) {
      // A TTL-fresh cache hit carries no warnings: the cached record is the
      // projected catalog (no raw pool), and re-warning on every cache read
      // would turn one shrink into an alarm on each 30-minute tick.
      return { ...cached, fromCache: true }
    }
  }

  const attempt = await fetchAndValidate(
    url,
    doFetch,
    now,
    deps.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS,
    callerSignal,
  )
  if (callerSignal?.aborted) {
    throw new Error("remote source failed: aborted")
  }
  if (attempt.ok) {
    const { doc, acquiredAt, warnings } = attempt.sourced
    // Do not persist a zero-model catalog over the last usable cached document.
    if (doc.models.length > 0) {
      await writeCachedDoc(storage, identity, { doc, acquiredAt })
    }
    return { doc, acquiredAt, warnings, fromCache: false }
  }
  if (cached !== null) {
    return {
      ...cached,
      fromCache: true,
      warnings: [`remote fetch failed (${attempt.reason}); using cached catalog`],
    }
  }
  throw new Error(`remote source failed: ${attempt.reason}`)
}
