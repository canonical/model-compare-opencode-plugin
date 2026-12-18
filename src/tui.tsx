// src/tui.tsx
// The model-compare CLI plugin (design §10, "Notices and status"): the
// terminal-UI half of the plugin, loaded from the `./tui` export. It owns
// everything the headless server cannot show:
//
//   * a live status line in the prompt and home footers, derived from the
//     model registry (the runtime plugin keeps the alias entries' display
//     names current, so the registry IS the state; no messaging involved);
//   * the picks dialog (alt+m): a select over the three priorities —
//     choosing one switches the session to it, with the same decision logic
//     as the server command; with no session open (the opening screen)
//     choosing one CREATES a session already bound to that alias and opens
//     it, so the shortcuts work from the first keystroke (merely OPENING a
//     dialog never creates a session);
//   * the report dialog (alt+shift+m): the /model-compare command emits its
//     structured report as an RPC event, and this half opens it as a
//     selectable dialog (selecting a ranked model switches straight to it) —
//     one command serves both worlds, so no TUI duplicate of the server
//     command exists; with no session open the report is fetched directly
//     over the plugin's RPC (no session command to post it to) and a pick
//     creates a session bound to that model;
//   * a toast when a pick flips (at most one per changed priority per
//     reload, and never for the first observation after load);
//   * a warning dialog when any plugin-initiated switch (an alias or the
//     report dialog's concrete-model pick) did not reach the TUI's prompt
//     selection (OpenCode bug #57771), pointing at the host's own model
//     picker and offering a durable "Don't show again" opt-out.
//
// The headless path (servers, `opencode run`, API clients) has no TUI: its
// notices stay inbox items delivered at the session's next turn (the
// commands' `resume: false`), which is correct there — there is no UI to
// toast in.
//
// Owner discipline: everything the host's bridges read through Solid context
// (the keymap layer registration) runs in setup's own scope, under the owner
// the TUI host captured for this activation. The createRoot below detaches
// from that chain on purpose — it owns the solid-js lifetime of the memos
// and effects — so nothing inside it may call context APIs that resolve
// Solid context: `context.keymap.layer(...)` inside the root threw
// "Keymap.Provider is missing" and failed the whole TUI half (observed live,
// 2026-10-11). The memos and helper functions therefore live at setup scope,
// where the root's effects and the keymap layers can both close over them.

import { Plugin } from "@opencode/plugin/tui"
import type { KeymapCommand } from "@opencode/plugin/tui/context"
import { TextAttributes, RGBA, type ColorInput } from "@opentui/core"
// The OpenTUI JSX element types (<text fg>, <box>): a type-only import loads
// the package's solid-js JSX augmentation without a runtime import — the TUI
// host already provides the runtime side.
import type { JSX } from "@opentui/solid"
import type { ScrollBoxRenderable } from "@opentui/core"
import {
  createEffect,
  createMemo,
  createRoot,
  createSignal,
} from "solid-js"
import type { CapturePayload, Priority, SteeringVerdict } from "./core/types"

import {
  ALIAS_PROVIDER,
  PRIORITIES,
  alignedPriority,
  aliasId,
  pickOf,
  pickFromName,
  readAliasViews,
  statusLine,
  useBestDecision,
  useBestNotice,
  useBestRefusal,
  type AliasView,
} from "./opencode/usebest"
import type { ReportEntry } from "./opencode/commands"
import { gatewayEffort } from "./core/reasoning"
import type { EndpointAttribute, EndpointInfo } from "./core/endpoint"
import { sanitizeCatalogText } from "./opencode/commands"
import { ModelCompare } from "./rpc"

const TOAST_MS = 6_000
const RESYNC_MS = 30_000

// The plugin package name this entry shares state with: the config lookup
// matches `plugins[].package` entries against it when falling back from
// context.options (defaultPriority) through the client's config API.
const PACKAGE_NAME = "model-compare-opencode-plugin"

function isThisPluginPackage(pkg: string): boolean {
  if (pkg === PACKAGE_NAME || pkg.startsWith(`${PACKAGE_NAME}@`)) return true
  if (
    pkg.startsWith("./") ||
    pkg.startsWith("../") ||
    pkg.startsWith("/") ||
    pkg.startsWith("file://")
  ) {
    const segments = pkg.replace(/^file:\/\//, "").split(/[\\/]+/)
    return segments.includes(PACKAGE_NAME)
  }
  return false
}
// The RPC event the /model-compare command emits (see src/rpc.ts; the wire
// name is prefixed with the RPC's id).
const REPORT_EVENT = "rpc.model-compare.report"
// The event the runtime hook emits once per session when it would have
// steered a request but has no steering data (no catalog source) — the Q2
// fallback's runtime notification. The toast copy below is the whole message.
const CANNOT_STEER_EVENT = "rpc.model-compare.cannotSteer"
const CANNOT_STEER_COPY = "cannot steer this session; OpenRouter default routing applies"
// The event the /use-best command emits for the TUI's immediate toast: the
// server command's synthetic transcript notice only surfaces at the next
// turn, so the event carries the same message (and its success/error variant).
const USE_BEST_EVENT = "rpc.model-compare.useBest"
// The upstream bug the masked-switch warning works around: a plugin's
// session.switchModel updates the session, but the TUI's prompt selection is
// its own state and keeps the previous model, so the next submit silently
// sends there instead. The warning names the bug and links to it.
const MASKED_SWITCH_BUG_URL = "https://github.com/anomalyco/opencode/issues/57771"
// The durable preference key (context.storage.store): the warning's
// "Don't show again" opt-out survives TUI restarts.
const PREFERENCES_KEY = "preferences"

function isPriority(value: unknown): value is Priority {
  return PRIORITIES.includes(value as Priority)
}

function StatusLine(props: { line: () => string; fg?: ColorInput }) {
  return <text fg={props.fg}>{props.line()}</text>
}

// One list-dialog row (see showListDialog).
type ListRow = {
  // Section headings render in the palette's category color, and are
  // skipped by the cursor.
  heading?: string
  // A pre-built column-header line (the report table): dim, skipped by
  // the cursor, and never gets a blank line above it.
  headerLine?: string
  label: string
  // Trailing dim right-justified columns (the report table); when
  // present, label renders in its own span so the two tones can differ.
  columns?: string
  selected?: string
  value?: string
  // The OpenCode variant the pick must select (`provider/model#variant`):
  // the effort the row's quality was measured at, when the catalog names a
  // gateway-selectable one. Undefined means the bare model (its default).
  // Carried on the row, not derived from `value`: the payload crosses a
  // trust boundary (toReportEntries passes any well-shaped entry, so the
  // same id can arrive with a different effort on each row), and at pick
  // time the TUI holds no catalog to look the effort up in. The row is the
  // only source of its own advertised effort.
  variant?: string
  dim?: boolean
}

// The rows' ONE height rule, shared by three places that must agree or the
// scroll lands on the wrong line: the rows' JSX (the heading's blank line
// above), rowOffset's arithmetic and the row-area cap's content measure. A
// header-line row renders as its text ONLY — the JSX checks headerLine
// before heading — so a row carrying both fields counts the way it renders,
// never as both. Every other row is one line except the second and later
// headings, which carry one blank line above (the palette's heading
// recipe).
function isHeadingRow(row: ListRow): boolean {
  return row.headerLine === undefined && row.heading !== undefined
}
function rowLines(row: ListRow, headingsSoFar: number): number {
  return isHeadingRow(row) && headingsSoFar > 0 ? 2 : 1
}
// The rows' total LINE count (not their row count — heading blanks are
// content too); `upto` measures the first rows alone, which is how rowOffset
// gets a row's y within the content.
function rowsHeight(rows: readonly ListRow[], upto: number = rows.length): number {
  let y = 0
  let headings = 0
  for (let k = 0; k < upto; k++) {
    const row = rows[k]!
    y += rowLines(row, headings)
    if (isHeadingRow(row)) headings += 1
  }
  return y
}

// The list dialogs' row-area cap: min(content LINES, the dialog's vertical
// budget). The budget is the host palette's half-viewport allowance minus
// three rows (-6 loosened by three), further bounded by h - 12 so the
// dialog's chrome (7 plugin lines plus up to two footer lines) and the host
// panel's top blank always fit: on short terminals the h - 12 budget binds
// before the allowance does. The first argument is rowsHeight(rows), never
// the rows' count, or the cap clips tail rows even on a roomy terminal (with
// the scrollbar hidden). Content-bounded: a short list keeps its natural
// height, so the dialog never pads with blank rows. The host's dialog layer
// caps nothing itself and anchors UNcentered dialogs a quarter viewport
// down — without this cap an uncapped list overflows the viewport at large
// font sizes (the report dialog did exactly that). Exported for the unit
// rig.
export function cappedRowsHeight(
  contentLines: number,
  terminalHeight: number,
  extraFooterLines = 0,
): number {
  return Math.min(
    contentLines,
    Math.max(
      1,
      Math.min(
        Math.floor(terminalHeight / 2) - 3,
        terminalHeight - 12 - Math.max(0, extraFooterLines),
      ),
    ),
  )
}

// The terminal display width of one code point, in columns: 2 for the ranges
// terminals render double-width — East Asian Wide/Fullwidth (CJK, Hangul) and
// the emoji/symbol planes — and 1 for everything else. Deliberately
// CONSERVATIVE: it never undercounts the wide content the catalog can carry.
// Blocks that are only partially wide are covered at BLOCK width — the
// narrow tails inside the SMP symbol planes (alchemical symbols, chess)
// count 2 anyway — and variation selector 16 (emoji presentation) counts 1
// itself, so a base+VS16 sequence such as ☺️ always totals ≥ 2 even when the
// base alone would not. Overcounting only makes a clamp cut
// earlier; it can never let a line render wider than its budget. (Genuinely
// East-Asian-Ambiguous characters OUTSIDE these ranges — ±, an en dash,
// Greek — count 1; a terminal font that renders those wide is beyond the
// clamp's scope. Catalog text is sanitized to a single line by
// sanitizeCatalogText, so width is the only wrap risk left.)
function charWidth(codePoint: number): number {
  // Variation selectors (VS1–VS16) are zero-width in reality. VS16 forces
  // emoji presentation on the preceding base, so the pair renders 2 columns:
  // counting the selector itself as 1 keeps any base+VS16 sequence at ≥ 2
  // even when the base is NOT in a wide block (⌨️ = U+2328+VS16), while a
  // wide base + VS16 overcounts by one — the safe direction.
  if (codePoint >= 0xfe00 && codePoint <= 0xfe0f) return 1
  if (
    (codePoint >= 0x1100 && codePoint <= 0x115f) || // Hangul Jamo
    (codePoint >= 0x2e80 && codePoint <= 0xa4cf) || // CJK radicals … Yi
    (codePoint >= 0xa960 && codePoint <= 0xa97f) || // Hangul Jamo Ext. A
    (codePoint >= 0xac00 && codePoint <= 0xd7a3) || // Hangul syllables
    (codePoint >= 0xf900 && codePoint <= 0xfaff) || // CJK compat ideographs
    (codePoint >= 0xfe10 && codePoint <= 0xfe19) || // vertical forms
    (codePoint >= 0xfe30 && codePoint <= 0xfe6f) || // CJK compat forms
    (codePoint >= 0xff00 && codePoint <= 0xff60) || // fullwidth forms
    (codePoint >= 0xffe0 && codePoint <= 0xffe6) || // fullwidth signs
    (codePoint >= 0x2600 && codePoint <= 0x27bf) || // misc symbols + dingbats (☺ ✨ ⚠ — ambiguous, commonly 2 under emoji presentation)
    (codePoint >= 0x2b00 && codePoint <= 0x2bff) || // misc symbols and arrows (⭐)
    (codePoint >= 0x1f000 && codePoint <= 0x1faff) || // the SMP symbol planes: mahjong/cards, enclosed ideographs, pictographs, transport (🚀), supplemental, symbols ext-A
    (codePoint >= 0x20000 && codePoint <= 0x2fffd) || // CJK ext B+
    (codePoint >= 0x30000 && codePoint <= 0x3fffd) // CJK ext G+
  ) {
    return 2
  }
  return 1
}

// A string's terminal display width (the sum of its code points' widths).
// Exported for the unit rig, which asserts rendered lines against it.
export function strWidth(value: string): number {
  let width = 0
  for (const char of value) width += charWidth(char.codePointAt(0)!)
  return width
}

// Truncates a string to fit `width` terminal columns (strWidth, not string
// length: a 7-code-point CJK label renders 14 columns wide and would push a row
// past its budget). Reserves one column for the ellipsis and walks whole code
// points so wide chars are never cut in half.
function cell(value: string, width: number): string {
  if (width <= 0) return ""
  if (strWidth(value) <= width) return value
  let used = 0
  let out = ""
  for (const char of value) {
    const w = charWidth(char.codePointAt(0)!)
    if (used + w > width - 1) break
    out += char
    used += w
  }
  return `${out}…`
}

// Safe color equality for theme tokens: OpenCode supplies RGBA instances with
// `.equals()`, whereas unit-test mocks may supply strings or mixed values.
function sameColor(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (
    typeof a === "object" &&
    a !== null &&
    typeof (a as { equals?: unknown }).equals === "function" &&
    typeof b === "object" &&
    b !== null &&
    typeof (b as { equals?: unknown }).equals === "function"
  ) {
    return Boolean((a as { equals: (other: unknown) => boolean }).equals(b))
  }
  return false
}

// The registry's variant ids for one concrete model, or null when the
// registry cannot answer: the model is absent from the list (a filtered list
// says nothing about its variants) or no matching entry carries a variants
// array. null means UNKNOWN — the catalog's advertisement stands. An array
// (possibly empty) means KNOWN: exactly those variants exist, and an empty
// list is a model without variants at all (a non-reasoning model). Entries
// are host data, read guardedly. A model can also appear as an alias view
// (matched by modelID, carrying no variants); such an entry never masks the
// concrete entry that carries them. Exported for the unit rig.
export function registryVariants(entries: unknown, modelID: string): string[] | null {
  if (!Array.isArray(entries)) return null
  for (const entry of entries) {
    if (typeof entry !== "object" || entry === null) continue
    const record = entry as { id?: unknown; modelID?: unknown; variants?: unknown }
    if (record.id !== modelID && record.modelID !== modelID) continue
    if (!Array.isArray(record.variants)) continue
    const ids: string[] = []
    for (const variant of record.variants) {
      if (typeof variant !== "object" || variant === null) continue
      const id = (variant as { id?: unknown }).id
      if (typeof id === "string" && id !== "") ids.push(id)
    }
    return ids
  }
  return null
}

// The variant a pick may actually bind. `known` comes from registryVariants:
// null is UNKNOWN, and the advertisement stands (fail open — a host that
// cannot answer must not silently downgrade every pick); a list is the host's
// own variant space, and binding a variant absent from it fails model
// resolution for every later request in the session (switch and toast say
// success), so the pick degrades to the bare model instead. Exported for the
// unit rig.
export function bindableVariant(
  advertised: string | undefined,
  known: string[] | null,
): string | undefined {
  if (advertised === undefined) return undefined
  if (known === null) return advertised
  return known.includes(advertised) ? advertised : undefined
}

// The pick's success toast: the flattened model id (F-20 — the raw id cannot
// be line-injected), plus the bound variant when one was — the confirmation
// of what the status line advertised — or the advertised variant named as
// unavailable when the host's registry refused it. `advertised`/`bound` are
// gateway-effort literals or host variant ids, flattened like the id.
// Exported for the unit rig.
export function pickNotice(
  id: string,
  advertised: string | undefined,
  bound: string | undefined,
): string {
  const base = `switched to openrouter/${sanitizeCatalogText(id)}`
  if (bound !== undefined) return `${base}#${sanitizeCatalogText(bound)}`
  if (advertised !== undefined) return `${base} (variant ${sanitizeCatalogText(advertised)} unavailable)`
  return base
}

// One report entry's defensive normalization, shared by the two paths that
// carry report data across a trust boundary (the /model-compare command's
// event and the TUI's direct RPC call): an entry missing any identity field
// is dropped, every other field falls back to its neutral value.
// Display-only fields (`id`, `score`, `alternative`) are sanitized here;
// `value` stays raw for switching, `effort` stays raw so gatewayEffort()
// validates the untampered string, and `quality`/`effort`/`price` are
// sanitized at render time in showReportDialog's column pipeline.
function toReportEntries(raw: unknown): ReportEntry[] {
  if (!Array.isArray(raw)) return []
  return raw.flatMap((item): ReportEntry[] => {
    const entry = item as Partial<ReportEntry>
    if (
      typeof entry?.id !== "string" ||
      typeof entry?.value !== "string" ||
      typeof entry?.priority !== "string"
    )
      return []
    return [
      {
        priority: entry.priority as Priority,
        rank:
          typeof entry.rank === "number" && Number.isInteger(entry.rank) && entry.rank > 0
            ? entry.rank
            : null,
        // The F-20 split: `id`, `score`, and `alternative` are display-only
        // and sanitized here; `value` stays raw for switching, and `effort`
        // stays raw so gatewayEffort() sees the un-sanitized value (`quality`,
        // `effort`, and `price` are sanitized at render time in the table).
        id: sanitizeCatalogText(entry.id),
        value: entry.value,
        score: typeof entry.score === "string" ? sanitizeCatalogText(entry.score) : "-",
        quality: typeof entry.quality === "string" ? entry.quality : "-",
        effort: typeof entry.effort === "string" ? entry.effort : "",
        ...(entry.effortBasis === "measured" || entry.effortBasis === "unlabeled"
          ? { effortBasis: entry.effortBasis }
          : {}),
        alternative:
          typeof entry.alternative === "string" ? sanitizeCatalogText(entry.alternative) : "",
        price: typeof entry.price === "string" ? entry.price : "-",
        current: entry.current === true,
        fromFallback: entry.fromFallback === true,
      },
    ]
  })
}

// The report payload's capture (the alt+e toast's data), defensively
// normalized and flattened (F-20) at the trust boundary: provider and model
// must both sanitize to non-empty strings (else null), a missing/whitespace/
// control-only endpoint normalizes to null (rendered as `endpoint: unknown`),
// and steering validates against the closed tri-state set.
function toCapture(raw: unknown): CapturePayload | null {
  if (typeof raw !== "object" || raw === null) return null
  const capture = raw as {
    provider?: unknown
    endpoint?: unknown
    model?: unknown
    steering?: unknown
  }
  if (typeof capture.provider !== "string" || typeof capture.model !== "string") return null
  const provider = sanitizeCatalogText(capture.provider)
  const model = sanitizeCatalogText(capture.model)
  if (provider === "" || model === "") return null
  const endpoint =
    typeof capture.endpoint === "string" ? sanitizeCatalogText(capture.endpoint) || null : null
  const steering: SteeringVerdict =
    capture.steering === "in-order" ||
    capture.steering === "not-in-order" ||
    capture.steering === "unknown"
      ? capture.steering
      : "unknown"
  return { provider, endpoint, model, steering }
}

// The footer's steering note, defensively normalized and flattened (F-20) at
// the trust boundary: control characters, newlines, and ANSI escape sequences
// are stripped before rendering, and anything that flattens to "" is omitted.
function toSteeringNote(raw: unknown): string | null {
  if (typeof raw !== "string") return null
  const clean = sanitizeCatalogText(raw)
  return clean === "" ? null : clean
}

// The footer's skipped-models note, normalized and flattened at the trust
// boundary exactly like the steering note. Missing values become null.
function toSkippedNote(raw: unknown): string | null {
  if (typeof raw !== "string") return null
  const clean = sanitizeCatalogText(raw)
  return clean === "" ? null : clean
}

// The report payload's age label, sanitized at the trust boundary (F-20).
function toAge(raw: unknown): string | null {
  if (typeof raw !== "string") return null
  const clean = sanitizeCatalogText(raw)
  return clean === "" ? null : clean
}

// One served-endpoint attribute (quantization or effort), normalized at the
// trust boundary: value and default are flattened through sanitizeCatalogText
// BEFORE checking for "" so whitespace/control-only strings degrade to null
// rather than rendering blank slots, and relation validates against the closed
// set.
function toEndpointAttribute(raw: unknown): EndpointAttribute | null {
  if (typeof raw !== "object" || raw === null) return null
  const attribute = raw as { value?: unknown; relation?: unknown; default?: unknown }
  if (typeof attribute.value !== "string") return null
  const value = sanitizeCatalogText(attribute.value)
  if (value === "") return null
  const relation =
    attribute.relation === "default" ||
    attribute.relation === "sub-default" ||
    attribute.relation === "above-default" ||
    attribute.relation === "mixed" ||
    attribute.relation === "unknown"
      ? attribute.relation
      : "unknown"
  const baseline =
    typeof attribute.default === "string" ? sanitizeCatalogText(attribute.default) || null : null
  return {
    value,
    relation,
    default: baseline,
  }
}

// The report payload's endpoint attributes (the alt+e toast): both fields are
// optional; an object with neither is no info at all.
function toEndpointInfo(raw: unknown): EndpointInfo | null {
  if (typeof raw !== "object" || raw === null) return null
  const info = raw as {
    quantization?: unknown
    effort?: unknown
    effortBasis?: unknown
    effortMayBeIgnored?: unknown
  }
  const quantization = toEndpointAttribute(info.quantization)
  const effort = toEndpointAttribute(info.effort)
  const effortMayBeIgnored = info.effortMayBeIgnored === true
  if (quantization === null && effort === null && !effortMayBeIgnored) return null
  const effortBasis =
    info.effortBasis === "measured" || info.effortBasis === "unlabeled"
      ? info.effortBasis
      : undefined
  return {
    quantization,
    effort,
    ...(effort !== null && effortBasis !== undefined ? { effortBasis } : {}),
    ...(effortMayBeIgnored ? { effortMayBeIgnored: true } : {}),
  }
}

// The toast's display form for one attribute: the value plus its relation to
// the model's default. Catalog-derived strings are flattened (F-20).
function formatEndpointAttribute(attribute: EndpointAttribute): string {
  const value = sanitizeCatalogText(attribute.value)
  const baseline =
    attribute.default === null ? null : sanitizeCatalogText(attribute.default)
  switch (attribute.relation) {
    case "default":
      return `${value} (default)`
    case "sub-default":
      return baseline === null
        ? `${value} (sub-default)`
        : `${value} (sub-default; model default ${baseline})`
    case "above-default":
      return baseline === null ? `${value} (above default)` : `${value} (above default ${baseline})`
    case "mixed":
      return `${value} (mixed)`
    default:
      return value
  }
}

export default Plugin.define({
  id: "model-compare-tui",
  async setup(context) {
    const location = context.location ?? context.data.location.default()
    const here = (location as { directory?: string } | undefined)?.directory

    const notify = (message: string, variant: "success" | "error" | "info" = "success") =>
      context.ui.toast.show({ title: "model-compare", message, variant, duration: TOAST_MS })

    // Durable TUI preferences (the warning's "Don't show again"). Plugin
    // storage is scoped to this plugin, so the bare key is safe; the value
    // is read at warning time (never cached in a closure), so a suppression
    // written by another running TUI instance takes effect immediately.
    const [preferences, updatePreferences] = context.storage.store<{ warnMaskedSwitch?: boolean }>(
      PREFERENCES_KEY,
      {
        initial: { warnMaskedSwitch: true },
      },
    )
    const isWarningSuppressed = () => preferences.warnMaskedSwitch === false

    // Update notice: the server already checks unpinned package plugins for
    // updates at startup (and every 24 hours), but only /plugins shows the
    // result. Surface it once here so the user does not have to open that
    // dialog to learn about it. Local plugins are skipped — `plugin update`
    // does not touch them — and the check is best-effort: a server that is
    // not ready yet, or a network failure, must not affect the TUI half.
    void context.client.plugin
      .check({ location, target: "model-compare-opencode-plugin" })
      .then((result) => {
        if (disposed) return
        const current = result.data.find(
          (plugin) => plugin.id === "model-compare" && plugin.state.status === "active",
        )
        if (current?.source.type !== "package" || current.source.outdated !== true) return
        context.ui.toast.show({
          title: "model-compare",
          message: "New version available - open /plugins to install",
          variant: "info",
          duration: TOAST_MS,
        })
      })
      .catch(() => {})

    // Instance-scoped dialog lifecycle state (M8): scoped per setup() so an
    // older plugin instance unloading can never close or interfere with a
    // newer instance's open dialog.
    let dialogGeneration = 0
    let armedClose: (() => void) | null = null
    let armedReveal: ((center: boolean) => void) | null = null

    // The terminal's size, reactive: the renderer emits "resize" carrying the
    // fresh dimensions, and the dialogs' row-area caps must track font-size
    // and window changes the way the host's own dialogs do (the palette caps
    // its list at a fraction of the viewport; the dialog layer gives plugin
    // dialogs no cap of their own). Detached in the returned cleanup.
    const [terminalSize, setTerminalSize] = createSignal({
      width: context.renderer.width,
      height: context.renderer.height,
    })
    const onRendererResize = (width: number, height: number) => {
      if (disposed) return
      setTerminalSize({ width, height })
      // A resize re-caps the armed dialog's row area under its cursor: the
      // reveal re-runs on the next frame (see showListDialog's
      // revealOnFrame) or a shrunken viewport can leave the cursor below
      // the fold until the next key move.
      armedReveal?.(false)
    }
    context.renderer.on("resize", onRendererResize)

    let disposeRoot = () => {}
    // The three slot disposers (the two footers and the app slot below):
    // slots claimed but never released survive the plugin's unload and keep
    // rendering into a torn-down UI. Called from the returned cleanup.
    let disposePromptFooter = () => {}
    let disposeHomeFooter = () => {}
    let disposeAppSlot = () => {}
    let resyncTimer: ReturnType<typeof setInterval> | undefined
    let disposed = false
    let selectTimer: ReturnType<typeof setTimeout> | undefined
    let switchCheckSeq = 0
    let picksRequestSeq = 0
    let reportRequestSeq = 0
    let endpointRequestSeq = 0
    let useBestRequestSeq = 0
    // The report dialog's hand-off: the /model-compare event callback runs
    // ownerless (data.listen), and a dialog mounted from an ownerless
    // callback renders but its keyboard never attaches — the mount lands
    // outside the provider tree no matter how the call is wrapped. So the
    // callback only PARKS the data on this signal; the app slot below owns
    // an effect (created inside the tree) that opens the dialog when it
    // fires.
    const [pendingReport, setPendingReport] = createSignal<{
      sessionID: string
      age: string | null
      entries: ReportEntry[]
      steeringNote: string | null
      skippedNote: string | null
    } | null>(null)
    // The masked-switch warning's hand-off, for the same ownerless-callback
    // reason: the warning can be triggered by the /use-best RPC event (and by
    // the keymap commands), so checkMaskedSwitch only PARKS the session and
    // the target's display label and the app slot's in-tree effect opens the
    // styled dialog. The session id is part of the payload so a slow settle
    // cannot pop the warning over a session the user has since moved to.
    const [pendingWarning, setPendingWarning] = createSignal<{
      sessionID: string
      label: string
    } | null>(null)

    // Raw registry list for this instance's location: `undefined` means the
    // data layer has not synced yet (M9 — distinct from an empty loaded array
    // so startup does not seed null picks and fire spurious flip toasts).
    const rawModels = createMemo(() => context.data.location.model.list(location))
    const aliases = createMemo<AliasView[]>(() =>
      readAliasViews(
        (rawModels() ?? []) as Array<{
          id?: unknown
          name?: unknown
          enabled?: unknown
          modelID?: unknown
        }>,
      ),
    )
    const line = createMemo(() => statusLine(aliases()))

    // The focused session: the router's current route when it is a session
    // route; null otherwise (home, dialogs). Defensive: the route's shape
    // is the host's, so every field is read guardedly.
    function currentSessionID(): string | null {
      const route = context.ui.router.current() as
        | { type?: unknown; sessionID?: unknown; data?: { sessionID?: unknown } }
        | undefined
      if (route === undefined || route === null) return null
      if (route.type !== undefined && route.type !== "session") return null
      if (typeof route.sessionID === "string") return route.sessionID
      if (typeof route.data?.sessionID === "string") return route.data.sessionID
      return null
    }

    // The directory a SESSION lives in (host data, read guardedly). A
    // session opened in a tab can live in a worktree — a DIFFERENT directory
    // than this plugin instance's `location` — and everything addressed to
    // that session must route THERE: the report RPC's endpoint capture lives
    // in that directory's plugin instance, and a model switch resolves
    // against that directory's registry (validating a variant against THIS
    // location's registry checks the wrong host's variant space). undefined
    // when the session or its location is unknown — callers fall back to
    // this instance's own location, NOT to "any": registryVariants(undefined)
    // fails OPEN, so an unknown location must not silently drop the check.
    function sessionDirectoryOf(sessionID: string): string | undefined {
      const info = context.data.session.get(sessionID) as
        | { location?: { directory?: unknown } }
        | undefined
      const directory = info?.location?.directory
      return typeof directory === "string" && directory !== "" ? directory : undefined
    }

    // Location and aliases for a given session (M10): a worktree tab reads its
    // own directory's model registry rather than this instance's. A cold
    // foreign registry (`undefined`) returns `[]` (never the host instance's
    // aliases) so a worktree never displays or switches on host picks.
    function locationForSession(sessionID: string | null): typeof location {
      const directory = sessionID === null ? undefined : sessionDirectoryOf(sessionID)
      return directory === undefined ? location : { directory }
    }

    function aliasesForLocation(targetLocation: typeof location): AliasView[] {
      const targetDir = (targetLocation as { directory?: string } | undefined)?.directory
      if (targetDir === undefined || targetDir === here) return aliases()
      const foreign = context.data.location.model.list(targetLocation)
      if (foreign === undefined) return []
      return readAliasViews(
        foreign as Array<{
          id?: unknown
          name?: unknown
          enabled?: unknown
          modelID?: unknown
        }>,
      )
    }

    function optionDefaultPriority(): Priority | null {
      const raw = (context.options as Record<string, unknown> | undefined)?.defaultPriority
      return isPriority(raw) ? raw : null
    }

    // The runtime plugin's configured default priority (M10): prefers
    // context.options.defaultPriority for this instance's own location, and
    // queries context.client.config.get({ location }) (preferring the
    // last / most-specific matching document entry) when reading a foreign
    // worktree session or when context.options leaves defaultPriority unset.
    // Foreign directories never inherit this host instance's `context.options`.
    async function readDefaultPriority(targetDirectory?: string): Promise<Priority> {
      const fromOptions = optionDefaultPriority()
      const isForeign = targetDirectory !== undefined && targetDirectory !== here
      if (!isForeign && fromOptions !== null) return fromOptions
      try {
        const configDir = targetDirectory ?? here
        const entries = await context.client.config.get(
          configDir === undefined ? undefined : { location: { directory: configDir } },
        )
        let matched: Priority | null = null
        for (const entry of entries ?? []) {
          // ConfigEntry is a union; only document entries carry the config.
          if (entry.type !== "document") continue
          const plugins = (entry.info as { plugins?: unknown }).plugins
          if (!Array.isArray(plugins)) continue
          for (const plugin of plugins) {
            if (typeof plugin !== "object" || plugin === null) continue
            const record = plugin as { package?: unknown; options?: Record<string, unknown> }
            const pkg = typeof record.package === "string" ? record.package : ""
            if (!isThisPluginPackage(pkg)) continue
            const priority = record.options?.defaultPriority
            if (isPriority(priority)) matched = priority
          }
        }
        if (matched !== null) return matched
      } catch {
        // Unreadable config: fall back to default (§3 semantics).
      }
      return isForeign ? "balanced" : (fromOptions ?? "balanced")
    }

    // Switch to one of the plugin's aliases — the shared decision chain
    // behind /use-best, the palette command and the picks dialog's
    // selection. With a session open it switches THAT session; with none
    // (the opening screen) it creates a session already bound to the alias
    // and opens it — the pick is the session's starting model. A disabled
    // alias refuses before anything is created.
    async function switchToPriority(priority: Priority): Promise<void> {
      const sessionID = currentSessionID()
      const views = aliasesForLocation(locationForSession(sessionID))
      if (!views.some((view) => view.priority === priority && view.enabled)) {
        notify(useBestRefusal(priority), "error")
        return
      }
      const view = views.find((item) => item.priority === priority)
      const notice = useBestNotice(priority, view?.modelID ?? pickFromName(view?.name ?? ""))
      if (sessionID === null) {
        await createSessionOnModel(
          { providerID: ALIAS_PROVIDER, id: aliasId(priority) },
          notice,
        )
        return
      }
      const seq = ++switchCheckSeq
      setPendingWarning(null)
      try {
        await context.client.session.switchModel({
          sessionID,
          model: { providerID: ALIAS_PROVIDER, id: aliasId(priority) },
        })
        if (disposed) return
        notify(notice)
        // The switch landed on the session; whether the TUI's PROMPT follows
        // is a separate question (bug #57771). Best-effort and off the
        // command's critical path — the switch already succeeded.
        void checkMaskedSwitch(
          sessionID,
          { providerID: ALIAS_PROVIDER, id: aliasId(priority) },
          `Model Compare: ${priority}`,
          seq,
        ).catch(() => {})
      } catch (error) {
        if (!disposed) {
          notify(`use-best failed: ${error instanceof Error ? error.message : String(error)}`, "error")
        }
      }
    }

    // Detect a switch the TUI's prompt selection did not follow (OpenCode bug
    // #57771): session.switchModel updates the session, but the prompt keeps
    // its own selected model, so the next submit silently sends to the OLD
    // model. Every plugin-initiated switch runs this — the alias paths (alt+u,
    // the picks dialog, the /use-best event) with the alias as the target, and
    // the report dialog's concrete-model pick with that model. `label` is the
    // display form for the warning (the alias name or the sanitized model id).
    // Judge only after the session data CONFIRMS the target — the host
    // publishes session.model.selected asynchronously, and the /use-best RPC
    // event can arrive before that update. An unconfirmed switch, an absent
    // prompt selection, or a matching identity (provider + model id; a
    // variant-only difference is still the same model) stays silent, so the
    // warning never guesses.
    async function checkMaskedSwitch(
      sessionID: string,
      target: { providerID: string; id: string },
      label: string,
      seq: number,
    ): Promise<void> {
      if (disposed || seq !== switchCheckSeq) return
      if (isWarningSuppressed()) return
      let confirmed = false
      for (let attempt = 0; attempt < 20; attempt += 1) {
        if (disposed || seq !== switchCheckSeq) return
        const info = context.data.session.get(sessionID) as
          | { model?: { providerID?: unknown; id?: unknown } }
          | undefined
        const model = info?.model
        if (model?.providerID === target.providerID && model.id === target.id) {
          confirmed = true
          break
        }
        // Cold session (e.g. a cross-location tab not yet hydrated in the data
        // store): session.model.selected only updates cached entries, so kick a
        // one-shot sync to populate it within the settle window.
        if (attempt === 0 && info === undefined) {
          void context.data.session.sync(sessionID).catch(() => {})
        }
        // ~200 ms total: enough for the host's own event to reach the data
        // layer on a slow tick, short enough that a missed update is dropped
        // rather than warning about a switch the user cannot see.
        if (attempt < 19) await new Promise((resolve) => setTimeout(resolve, 10))
      }
      if (!confirmed || disposed || seq !== switchCheckSeq) return
      if (currentSessionID() !== sessionID) return
      const prompt = context.ui.model.current()
      if (prompt === undefined) return
      if (prompt.providerID === target.providerID && prompt.modelID === target.id) return
      // The suppression may have been turned on while the switch settled.
      if (isWarningSuppressed()) return
      setPendingWarning({ sessionID, label })
    }

    // Switch the current session straight to a concrete model (the report
    // dialog's selection) at the variant the row advertised, when the host's
    // registry offers it (`bound` — see bindableVariant; undefined binds the
    // model's own default).
    async function switchToModel(
      sessionID: string,
      id: string,
      advertised: string | undefined,
      bound: string | undefined,
    ): Promise<void> {
      // Deliberately bump before the await so a slower older switch resolving
      // later cannot overwrite a newer switch's warning. Accepted limit: a
      // concurrent server-side /use-best event arriving mid-await supersedes
      // this check and vice versa (no monotonic server switch order exists).
      const seq = ++switchCheckSeq
      setPendingWarning(null)
      try {
        await context.client.session.switchModel({
          sessionID,
          model: { providerID: ALIAS_PROVIDER, id, ...(bound === undefined ? {} : { variant: bound }) },
        })
        if (disposed) return
        // F-20: `id` here is the raw catalog id (the switch needs it) — the
        // toast shows the flattened form so it cannot be line-injected.
        notify(pickNotice(id, advertised, bound))
        // A concrete pick is the same masked-switch hazard as an alias switch
        // (bug #57771): the session moved, the prompt may not have. The label
        // is the sanitized target model id.
        void checkMaskedSwitch(
          sessionID,
          { providerID: ALIAS_PROVIDER, id },
          sanitizeCatalogText(id),
          seq,
        ).catch(() => {})
      } catch (error) {
        if (!disposed) {
          notify(`switch failed: ${error instanceof Error ? error.message : String(error)}`, "error")
        }
      }
    }

    // No session open (the opening screen's pick paths): create one already
    // bound to the given model and navigate into it. Returns whether the
    // session came up; a failure is toasted and nothing else happens — no
    // half-open session to clean up.
    async function createSessionOnModel(
      model: { providerID: string; id: string; variant?: string },
      success: string,
    ): Promise<boolean> {
      try {
        const session = await context.client.session.create({ model })
        if (disposed) return false
        context.ui.router.navigate({ type: "session", sessionID: session.id })
        notify(success)
        return true
      } catch (error) {
        if (!disposed) {
          notify(
            `could not open a session: ${error instanceof Error ? error.message : String(error)}`,
            "error",
          )
        }
        return false
      }
    }

    // The custom list dialog. The host's `dialog.select` (SDK 2.0.16
    // runtime) renders one GROUPED box per category with one cursor each —
    // its search flattening (verified against main) does not exist in this
    // build — so three simultaneous cursors move independently. This
    // renderer replaces it: `dialog.show` + our own rows — one cursor,
    // palette styling (dim esc, theme action colors on the selected row).
    // Its cursor follows the host's default new-designs row: a left gutter
    // bar in the formfield focus color, no bold on the highlighted label,
    // and secondary action color on the trailing columns (falling back to
    // primary focused when secondary resolves to muted in legacy themes). The
    // modal keymap layer cannot be registered from the render closure (context-less —
    // "Keymap.Provider is missing", the same trap as setup scope), so the
    // app slot's IN-TREE effect registers it while `listKeys` is armed, and
    // the host unmounts it with the dialog.

    // The keymap layer hand-off (see showListDialog): set while a list
    // dialog is open, cleared on close; the app slot's in-tree effect maps
    // it to a modal layer.
    const [listKeys, setListKeys] = createSignal<{
      move: (delta: number) => void
      page: (delta: number) => void
      first: () => void
      last: () => void
      pick: () => void
    } | null>(null)

    // The warning dialog's keymap hand-off, the same pattern as listKeys.
    const [warningKeys, setWarningKeys] = createSignal<{
      select: () => void
      suppress: () => void
      dismiss: () => void
    } | null>(null)

    function showListDialog(
      title: string,
      rows: ListRow[],
      onPick: (row: ListRow & { value: string }) => void,
      // The footer's extra lines (the report dialog's steering note), rendered
      // muted ABOVE the Details line. Absent for the other dialogs (the picks
      // dialog carries no footer lines).
      footerLines: string[] = [],
      // The host's dialog width preset. The report table uses "large" on wide
      // terminals (the variant column needs the room); every other dialog
      // keeps the palette's medium width.
      size: "medium" | "large" = "medium",
    ): void {
      const selectable = rows.filter((row) => row.value !== undefined)
      if (selectable.length === 0) {
        notify("nothing to select", "error")
        return
      }
      const initial = Math.max(
        0,
        selectable.findIndex((row) => row.selected !== undefined),
      )
      // The DIALOG surface: the exact theme call the host's own dialogs make
      // (dialog-select/dialog-alert) — uniform colors with the host chrome
      // and the palette's heading color.
      const theme = context.theme.surface("dialog")
      const base = theme.text.base
      const muted = theme.text.muted
      const accent = theme.hue.accent[200]
      const hiFg = theme.text.action.primary.focused
      // Legacy themes (new-designs off / OpenCode v2.3 migration) resolve
      // secondary.focused to muted; fall back to primary.focused (hiFg) like the
      // host does so active right-aligned columns keep contrast against hiBg.
      const secondaryFocused = theme.text.action.secondary?.focused
      const secondaryFg =
        secondaryFocused === undefined || sameColor(secondaryFocused, muted)
          ? hiFg
          : secondaryFocused
      const cursorBarFg = theme.text.formfield.focused
      const hiBg = theme.background.action.primary.focused
      // The native rows' inactive background: explicitly transparent, so the
      // dialog surface shows through.
      const transparent = RGBA.fromInts(0, 0, 0, 0)

      // This dialog's lifecycle token: its generation in the instance-scoped
      // counter. Replaced dialogs are closed first (below), so a close()
      // that finds a newer generation knows it lost ownership and must not
      // touch the armed dialog's shared state.
      armedClose?.()
      const generation = ++dialogGeneration

      let alive = true
      // The cursor as a SIGNAL: the JSX closure reads it reactively, so
      // every move repaints the dialog (a plain `let` painted once and
      // never updated — the cursor sat on row 1 however many times the
      // keymap moved the internal index; observed live, 2026-10-11).
      const [cursor, setCursor] = createSignal(initial)
      // The scrollbox that carries the rows (see the JSX below); its ref
      // lands when the host renders the dialog. The cursor's row is kept in
      // view with the native lists' look-ahead: the content scrolls as soon
      // as the cursor comes within three lines of an edge, and the cursor
      // only touches an edge line when the content ends (the scroll clamps
      // at its maximum).
      //
      // The row offsets are pure ARITHMETIC, not renderable geometry —
      // rowsHeight (module scope) is the ONE row-height rule the rows' JSX
      // and the row-area cap share. Reading the host's .y was tried and is
      // unreliable across the plugin boundary — it reported the scrollbox's
      // own position for every row — while scrollTop/scrollHeight/height
      // behave as plain numbers.
      let listScroll: ScrollBoxRenderable | undefined
      let pendingReveal: (() => void) | undefined
      const rowOffset = (index: number): number => rowsHeight(rows, index)
      const reveal = (center: boolean) => {
        const box = listScroll
        if (box === undefined) return
        const top = rowOffset(rows.indexOf(selectable[cursor()]))
        const max = Math.max(0, box.scrollHeight - box.height)
        // The look-ahead band, clamped to the window: at box.height <= 3 the
        // three-line margin degenerates to plain ensure-visible (the row
        // lands ON a window line instead of the overscroll an unclamped
        // `box.height - 4` produced once it went negative — cap values of
        // 1-3 are exactly what large font sizes reach).
        const band = Math.min(3, Math.max(0, box.height - 1))
        // Keep the row on-screen whatever the branch: the row's line must
        // stay within [scrollTop, scrollTop + box.height - 1].
        const visible = (target: number): number =>
          Math.min(top, Math.max(top - box.height + 1, target))
        let target = box.scrollTop
        if (center) target = top - Math.floor(box.height / 2)
        else if (top - box.scrollTop > box.height - 1 - band) target = visible(top - (box.height - 1 - band))
        else if (top - box.scrollTop < band) target = visible(top - band)
        box.scrollTo(Math.max(0, Math.min(target, max)))
      }
      // Positions exist only after a layout frame, so the reveal defers to
      // the next rendered frame (the palette's own once(FRAME) +
      // requestRender() pattern) rather than racing the renderer inside the
      // key handler.
      const revealOnFrame = (center: boolean) => {
        if (pendingReveal !== undefined) context.renderer.off("frame", pendingReveal)
        const run = () => {
          pendingReveal = undefined
          if (!alive) return
          reveal(center)
        }
        pendingReveal = run
        context.renderer.once("frame", run)
        context.renderer.requestRender()
      }
      const close = () => {
        if (!alive) return
        alive = false
        // A pending frame reveal is THIS dialog's alone: cancel it here or
        // the once("frame") listener (and its closure over the rows)
        // outlives the dialog — it self-guarded on `alive`, but leaked until
        // the next frame.
        if (pendingReveal !== undefined) {
          context.renderer.off("frame", pendingReveal)
          pendingReveal = undefined
        }
        // A newer dialog was armed since this one: its own close owns the
        // shared state (the keymap layer, the host dialog, the reveal hook)
        // now — clearing here would kill ITS keyboard and surface.
        if (generation !== dialogGeneration) return
        armedClose = null
        armedReveal = null
        setListKeys(null)
        context.ui.dialog.clear()
      }
      // move(±1) walks the SELECTABLE rows only; heading rows never take
      // the cursor. Wraps: one past the last is the first, one before the
      // first is the last (the command palette's behavior).
      const move = (delta: number) => {
        setCursor((cursor() + delta + selectable.length) % selectable.length)
        // Frame-deferred like every reveal — and it CANCELS a pending one,
        // so the preselected row's open-time centering can never land after
        // the user has already moved the cursor off it.
        revealOnFrame(false)
      }
      // jump() clamps instead of wrapping: home/end and the page keys stop at
      // the ends (the host's own dialog.select behavior), unlike move().
      const jump = (index: number) => {
        setCursor(Math.max(0, Math.min(index, selectable.length - 1)))
        revealOnFrame(false)
      }
      // One screenful is the scrollbox's visible LINE count. Paging lands on
      // the selectable row at/after (down) or at/before (up) that content
      // line, so the heading blank lines are accounted for like every other
      // consumer of the rowsHeight arithmetic (a selectable row is not always
      // one line apart). The scrollbox exists once the dialog has rendered
      // (the keymap layer is armed from the same render), so the fallback
      // only covers a keypress that somehow lands before the ref.
      const page = (delta: number) => {
        if (delta === 0) return
        const step = Math.max(1, listScroll?.height ?? 1)
        const lineOf = (index: number): number => rowOffset(rows.indexOf(selectable[index]!))
        const targetLine = lineOf(cursor()) + delta * step
        let target = delta > 0 ? selectable.length - 1 : 0
        if (delta > 0) {
          for (let k = 0; k < selectable.length; k++) {
            if (lineOf(k) >= targetLine) {
              target = k
              break
            }
          }
        } else {
          for (let k = selectable.length - 1; k >= 0; k--) {
            if (lineOf(k) <= targetLine) {
              target = k
              break
            }
          }
        }
        jump(target)
      }
      const pick = () => {
        const row = selectable[cursor()]
        close()
        onPick(row as ListRow & { value: string })
      }

      // Arm the modal layer via the app slot's in-tree effect (see the app
      // slot below); it registers on the next reactive run. This dialog is
      // now the armed one (the lifecycle token above).
      armedClose = close
      armedReveal = revealOnFrame
      setListKeys({
        move,
        page,
        first: () => jump(0),
        last: () => jump(selectable.length - 1),
        pick,
      })

      context.ui.dialog.show(
        () => (
          // Top/bottom blanks follow the native boxes: 1 with a tip line at
          // the bottom (the host's dialog panel contributes the other top
          // blank, so our own top padding is 0).
          <box paddingTop={0} paddingBottom={1} gap={1}>
            <box paddingLeft={4} paddingRight={4} flexDirection="row" justifyContent="space-between">
              <text fg={base}>{title}</text>
              <text fg={muted} onMouseUp={() => close()}>
                esc
              </text>
            </box>
            <scrollbox
              ref={(element) => {
                listScroll = element
                // The report's preselected row (the current pick) opens
                // centered in the scrollbox: scheduled from the ref, so the
                // frame it waits for is the one that lays these rows out.
                if (initial > 0) revealOnFrame(true)
              }}
              maxHeight={cappedRowsHeight(
                rowsHeight(rows),
                terminalSize().height,
                Math.max(0, footerLines.length - 2),
              )}
              scrollbarOptions={{ visible: false }}
            >
              {(() => {
                let headings = 0
                return rows.map((row) => {
                  if (row.headerLine !== undefined) {
                    // The table's column header: dim, cursor-skipped, and
                    // directly above the first section (no blank line).
                    return (
                      <text fg={muted} wrapMode="none" overflow="hidden">
                        {row.headerLine}
                      </text>
                    )
                  }
                  if (row.heading !== undefined) {
                    // The palette's heading recipe: accent hue, bold, one
                    // blank line above every heading but the first — the
                    // blank is rowLines' call (the ONE row-height rule the
                    // offsets and the cap share), not a second copy of its
                    // condition. Flush with the title at column 4.
                    const paddingTop = rowLines(row, headings) - 1
                    headings += 1
                    return (
                      <box paddingTop={paddingTop} paddingLeft={4}>
                        <text fg={accent} attributes={TextAttributes.BOLD}>
                          {row.heading}
                        </text>
                      </box>
                    )
                  }
                  const active = row.value !== undefined && selectable[cursor()] === row
                  const nameFg = row.dim === true ? muted : active ? hiFg : base
                  // Right-aligned columns are secondary text: the theme's
                  // secondary action color while highlighted, muted otherwise.
                  const columnsFg = row.dim === true || !active ? muted : secondaryFg
                  // Rows run edge to edge under a 1-cell gutter holding the
                  // host's default cursor bar; the row BOX carries the
                  // background and the text inset, so titles start at column
                  // 4 while the bar sits at the very left edge.
                  return (
                    <box flexDirection="row">
                      <text width={1} flexShrink={0} fg={cursorBarFg}>
                        {active ? "┃" : " "}
                      </text>
                      <box
                        flexDirection="row"
                        flexGrow={1}
                        paddingLeft={3}
                        paddingRight={4}
                        backgroundColor={active ? hiBg : transparent}
                      >
                        {row.columns !== undefined ? (
                          <text flexGrow={1} wrapMode="none" overflow="hidden">
                            <span style={{ fg: nameFg }}>{row.label}</span>
                            <span style={{ fg: columnsFg }}>{row.columns}</span>
                          </text>
                        ) : (
                          <text flexGrow={1} wrapMode="none" overflow="hidden" fg={nameFg}>
                            {row.label}
                          </text>
                        )}
                      </box>
                    </box>
                  )
                })
              })()}
            </scrollbox>
            <box paddingLeft={4} flexDirection="column">
              {[...footerLines, "Details: https://model-compare.dev"].map((line) => (
                <text fg={muted}>{line}</text>
              ))}
            </box>
          </box>
        ),
        close,
      )
      // The palette's presentation: vertically centered at the requested width
      // preset (medium by default, large for the report table on wide
      // terminals). The size/centered state persists across dialogs (the host's
      // own set it on every open), so the explicit set also clears a stale
      // xlarge a host dialog may have left behind.
      context.ui.dialog.set({ size, centered: true })
    }

    // The masked-switch warning (OpenCode bug #57771). An explicit styled
    // dialog rather than a toast: it is an upstream-bug workaround with an
    // action (open the host's own model picker, which DOES update the prompt
    // selection) and a durable opt-out. `label` names the switch that did not
    // take: the alias the user chose, or the concrete model a report row
    // advertised. Custom JSX because the host's alert/confirm only take plain
    // strings, so the quoted phrases could not be italicized or the bug link
    // made clickable.
    function showWarningDialog(label: string): void {
      // A newer dialog replaces whatever is armed (the same ownership rule as
      // showListDialog): close the old one BEFORE bumping the generation.
      armedClose?.()
      const generation = ++dialogGeneration
      let alive = true

      const theme = context.theme.surface("dialog")
      const base = theme.text.base
      const muted = theme.text.muted
      const link = theme.hue.accent[200]

      const close = () => {
        if (!alive) return
        alive = false
        // A newer dialog was armed since this one: its close owns the shared
        // state now (see showListDialog).
        if (generation !== dialogGeneration) return
        armedClose = null
        armedReveal = null
        setWarningKeys(null)
        context.ui.dialog.clear()
      }
      const select = () => {
        if (!alive) return
        close()
        // The modal layer must be gone before the host's own picker opens:
        // dispatching while the warning's layer is still active targets the
        // dialog that is being torn down. Next tick, after the teardown.
        if (selectTimer !== undefined) clearTimeout(selectTimer)
        selectTimer = setTimeout(() => {
          selectTimer = undefined
          if (!disposed) context.keymap.dispatch("model.list")
        }, 0)
      }
      const suppress = () => {
        if (!alive) return
        void updatePreferences((draft) => {
          draft.warnMaskedSwitch = false
        }).catch(() => {})
        close()
      }

      armedClose = close
      // No scrollbox: nothing to re-reveal on a resize.
      armedReveal = null
      setWarningKeys({ select, suppress, dismiss: close })
      context.ui.dialog.show(
        () => (
          <box paddingTop={0} paddingBottom={1} gap={1}>
            <box paddingLeft={4} paddingRight={4} flexDirection="row" justifyContent="space-between">
              <text fg={base}>{"Model Compare: switch not applied"}</text>
              <text fg={muted} onMouseUp={close}>
                esc
              </text>
            </box>
            <box paddingLeft={4} paddingRight={4} flexDirection="column">
              <text fg={base}>
                {"To switch to '"}
                <i>{label}</i>
                {"', select it from the '"}
                <i>Select model</i>
                {"' picker (ctrl+x m)."}
              </text>
              {/* The bug reference sits one blank line below the message
                  (paddingTop 1, the palette's heading recipe) so the prose
                  and the upstream link do not read as one block. */}
              <box paddingTop={1} flexDirection="column">
                <text fg={base}>{"See OpenCode bug #57771: "}</text>
                <text fg={link}>
                  <a href={MASKED_SWITCH_BUG_URL}>
                    <u>{MASKED_SWITCH_BUG_URL}</u>
                  </a>
                </text>
              </box>
            </box>
            <box
              paddingLeft={4}
              paddingRight={4}
              flexDirection="row"
              flexWrap="wrap"
              columnGap={2}
              rowGap={0}
            >
              <text fg={muted} onMouseUp={select}>
                enter: select model
              </text>
              <text fg={muted} onMouseUp={suppress}>
                d: don't show again
              </text>
            </box>
          </box>
        ),
        close,
      )
      // The palette's presentation, like every dialog this half opens (the
      // host persists the last size across plugin dialogs).
      context.ui.dialog.set({ size: "medium", centered: true })
    }

    // The picks dialog: the three priorities, one cursor, palette styling.
    // A snapshot at open time; unavailable priorities are dimmed — the
    // cursor still reaches them, and choosing one is refused with a toast
    // (switchToPriority's guard). Choosing an available priority switches
    // the session to it — or, with no session open, creates one bound to
    // it (the opening screen's path; opening the dialog never does).
    async function showPicksDialog(): Promise<void> {
      const sessionID = currentSessionID()
      const seq = ++picksRequestSeq
      const targetLocation = locationForSession(sessionID)
      const foreignDirectory = sessionID === null ? undefined : sessionDirectoryOf(sessionID)
      if (
        foreignDirectory !== undefined &&
        foreignDirectory !== here &&
        context.data.location.model.list(targetLocation) === undefined
      ) {
        await context.data.location.model.sync(targetLocation).catch(() => {})
        if (disposed || seq !== picksRequestSeq || currentSessionID() !== sessionID) return
      }
      ++switchCheckSeq
      setPendingWarning(null)
      const views = aliasesForLocation(targetLocation)
      // Medium dialog width is capped by the host panel's maxWidth (termW - 2);
      // 1-cell gutter + 3 left + 4 right row insets leave the content budget.
      const dialogW = Math.min(60, Math.max(0, terminalSize().width - 2))
      const contentW = Math.max(0, dialogW - 8)
      const rows: ListRow[] = PRIORITIES.map((priority) => {
        const view = views.find((item) => item.priority === priority)
        const enabled = view !== undefined && view.enabled !== false
        return {
          label: cell(
            `${alignedPriority(priority)} → ${enabled ? (pickOf(view!) ?? "unavailable") : "disabled"}`,
            contentW,
          ),
          value: priority,
          dim: !enabled,
        }
      })
      showListDialog("Model Compare — current picks", rows, (row) => {
        void switchToPriority(row.value as Priority).catch(() => {})
      })
    }

    // The report dialog: the ranked entries under bold-ish priority
    // headings (palette category color, blank line above each — headings
    // are skipped by the cursor), one cursor over all of them; choosing a
    // model switches straight to it. Empty entries mean the command had no
    // ranking data.
    function showReportDialog(data: {
      // The session the report belongs to — null when the dialog was opened
      // with no session (the opening screen's direct-RPC path); a pick then
      // creates a session bound to the chosen model instead of switching.
      sessionID: string | null
      age: string | null
      entries: ReportEntry[]
      // The footer's steering note, omitted when its data is absent — never a
      // placeholder. (The last-response line was removed: it overflowed the
      // dialog's padding and made the picker too tall.)
      steeringNote: string | null
      // The eligibility summary when the catalog skipped tool-only models.
      skippedNote: string | null
    }): void {
      if (data.entries.length === 0) {
        // A non-empty catalog can have zero eligible ranks. Say why instead
        // of claiming there is no ranking data at all. Sanitize here too:
        // the transport normally does it, but this branch renders the note
        // directly in a toast.
        const cleanSkipped =
          data.skippedNote === null ? null : sanitizeCatalogText(data.skippedNote)
        if (cleanSkipped !== null && cleanSkipped !== "") {
          notify(`no eligible ranking data: ${cleanSkipped}`, "error")
        } else {
          notify("no ranking data available yet", "error")
        }
        return
      }
      // Reset only on the dialog-arming path: an empty report owns no UI, so
      // it must not cancel another switch path's pending masked-switch check.
      ++switchCheckSeq
      setPendingWarning(null)
      // Warm the SESSION's directory's registry before a pick reads it (see
      // sessionDirectoryOf): only THIS location's registry is kept fresh —
      // the create root's initial sync and 30s resync below — so a worktree's
      // registry may never have been synced into this instance, and a cold
      // list() reads UNKNOWN and fails every advertised variant OPEN. Best
      // effort and fire-and-forget (a pick may still race it), like the
      // resync; skipped when the session lives here — the resync already
      // covers this location's own registry.
      const warmDirectory = data.sessionID === null ? undefined : sessionDirectoryOf(data.sessionID)
      if (warmDirectory !== undefined && warmDirectory !== here) {
        void context.data.location.model.sync({ directory: warmDirectory }).catch(() => {})
      }
      // The approved table carries four columns: model name, quality, variant
      // and price. The variant (the catalog's effort) is an inline column after
      // qual, so the table stays readable. No score
      // column — the transcript's text report keeps it. Column widths are clamped
      // (qual ≤ 5, variant ≤ 8, $ in/out ≤ 13) and oversized cells are truncated
      // to their clamped width, so with the name clamp below the row budget holds
      // even for hostile/absurd column strings: what the clamp guarantees is
      // that a row and the header stay within the dialog's content width
      // (hostile values get truncated rather than pushed into wrapping — the
      // 40-char rankless fallback label did exactly that before the name clamp).
      const labels = data.entries.map(
        (entry) =>
          `${entry.rank === null ? "·" : entry.rank}. ${entry.id}${
            entry.fromFallback ? " (fallback)" : ""
          }`,
      )
      const labelOf = new Map(data.entries.map((entry, index) => [entry, labels[index]]))
      const colW = (values: string[], floor: number, cap: number): number =>
        Math.min(cap, Math.max(floor, ...values.map(strWidth)))
      // The host's dialog width presets: medium 60, large 88. The report
      // table needs the large width for the variant column on wide terminals;
      // below 96 columns it falls back to medium and the name column shrinks
      // (the model names truncate, the columns stay aligned). The size is
      // chosen at OPEN time (the host's own dialogs do the same): a resize
      // while the dialog is open re-caps the row area but does not re-size the
      // dialog; reopening picks up the new width class.
      const termW = terminalSize().width
      const dialogSize: "medium" | "large" = termW > 96 ? "large" : "medium"
      // The host dialog panel caps width at termW - 2 (maxWidth).
      const dialogW = Math.min(dialogSize === "large" ? 88 : 60, Math.max(0, termW - 2))
      // A 1-cell gutter + 3 left + 4 right row insets leave the content budget.
      const contentW = Math.max(0, dialogW - 8)
      // Sanitize cell strings at render time (F-20) rather than in
      // toReportEntries so `entry.effort` stays raw for gatewayEffort() below.
      const qualText = (entry: ReportEntry): string => sanitizeCatalogText(entry.quality)
      const effortText = (entry: ReportEntry): string => {
        const effort = sanitizeCatalogText(entry.effort)
        if (effort === "") return "-"
        return entry.effortBasis === "unlabeled" ? `${effort}~` : effort
      }
      const priceText = (entry: ReportEntry): string => sanitizeCatalogText(entry.price)
      // Quality is a one-decimal AA index (max "100.0"); the caps leave the
      // row budget intact (see `fixed` below) while fitting real values:
      // "10.00/100.00" (price).
      const qualW = colW(data.entries.map(qualText), "qual".length, 5)
      // The variant column keeps the 7-column status-line width for ordinary
      // efforts and expands to 8 when "minimal~" is present so the assumed-
      // effort marker is never truncated; hostile catalog strings are capped at
      // 8 display columns (see module-scope cell) so they cannot push the row
      // past budget.
      const variantW = colW(data.entries.map(effortText), "variant".length, 8)
      const priceW = colW(data.entries.map(priceText), "$ in/out".length, 13)
      // The pads match cell's measure, so a truncated wide cell and its
      // padding land on the same column arithmetic (padEnd keeps the
      // prices' flush right edges — see below).
      const padEndW = (value: string, width: number): string =>
        value + " ".repeat(Math.max(0, width - strWidth(value)))
      const padStartW = (value: string, width: number): string =>
        " ".repeat(Math.max(0, width - strWidth(value))) + value
      // Prices use padEnd (not padStart): padded to a common width the
      // right edges stay flush while the fixed 2-space gap between columns
      // stays exactly 2 (padStart pushed each value right by its slack).
      // Column caps keep the budget even for hostile strings: 5+8+13 plus
      // the three 2-char gaps = 32, leaving the rest for the name (the name
      // column shrinks first for real content). The 1-cell gutter + 3 left +
      // 4 right row insets are part of the contentW budget (the -8 above),
      // not of `fixed`.
      const fixed = 2 + qualW + 2 + variantW + 2 + priceW
      // The name column takes the whole remaining budget, so the table fills
      // the dialog width and the columns sit at the right edge (the row boxes
      // already stretch the full width). Long names are clamped to the budget.
      const nameW = Math.max(6, contentW - fixed)
      const trim = (label: string): string => cell(label, nameW)
      const headerLine =
        "    " +
        " ".repeat(nameW) +
        "  " +
        "qual".padStart(qualW) +
        "  " +
        "variant".padEnd(variantW) +
        "  " +
        "$ in/out".padEnd(priceW)
      // Catalog v6 calls this the effort the quality was measured at: the
      // best measured selectable depth, so there is no higher selectable
      // alternative to advertise. The alternative label survives only in the
      // /model-compare text report, for an explicit-effort v6 document served
      // by a user-pointed catalogURL. OpenCode calls the selectable option a
      // VARIANT, so the TUI says "variant" to match the model picker. An
      // unscored model's missing effort renders as "-".
      const rows: ListRow[] = [{ label: "", headerLine }]
      for (const priority of PRIORITIES) {
        const section = data.entries.filter((entry) => entry.priority === priority)
        if (section.length === 0) continue
        rows.push({ heading: priority, label: "" })
        for (const entry of section) {
          rows.push({
            label: padEndW(trim(labelOf.get(entry) ?? ""), nameW),
            columns:
              "  " +
              padStartW(cell(qualText(entry), qualW), qualW) +
              "  " +
              padEndW(cell(effortText(entry), variantW), variantW) +
              "  " +
              padEndW(cell(priceText(entry), priceW), priceW),
            // F-20 id split: the row DISPLAYS the sanitized id (in `label`)
            // but picks `value`, the raw catalog id switchToModel needs. The
            // variant is the gateway-valid effort the column advertises;
            // a blank effort and the catalog's "reasoning" sentinel are not
            // OpenCode variants.
            value: entry.value,
            variant: gatewayEffort(entry.effort) ?? undefined,
            selected: entry.current ? entry.value : undefined,
          })
        }
      }
      // The report dialog's footer: the steering note, omitted when its data
      // is absent — never a placeholder line. The last-response line was
      // removed: it overflowed the dialog's padding and made the picker too
      // tall (the alt+e toast carries the same capture).
      const footerLines: string[] = []
      if (data.steeringNote !== null) {
        const cleanNote = sanitizeCatalogText(data.steeringNote)
        if (cleanNote !== "") footerLines.push(cleanNote)
      }
      if (data.skippedNote !== null) {
        const cleanSkipped = sanitizeCatalogText(data.skippedNote)
        if (cleanSkipped !== "") footerLines.push(cleanSkipped)
      }
      if (
        data.entries.some(
          (entry) => entry.effortBasis === "unlabeled" && sanitizeCatalogText(entry.effort) !== "",
        )
      ) {
        footerLines.push("~ = assumed effort (scored without an effort label)")
      }
      const displayAge = data.age === null ? "unknown" : sanitizeCatalogText(data.age) || "unknown"
      showListDialog(
        `Model Compare — top 5 (data age: ${displayAge})`,
        rows,
        (row) => {
          // The advertisement is only half the contract: bind it when the
          // host's own registry offers that variant, else fall back to the
          // bare model (the toast names the unavailability) — an unknown
          // variant fails model resolution for every later request.
          const advertised = row.variant
          // The registry consulted is the SESSION's directory's (see
          // sessionDirectoryOf): the switch resolves the model THERE, so
          // this location's registry cannot vouch for a worktree session's
          // variant space — checking it would bind a variant the session's
          // own registry does not carry (or drop one it does). The opening
          // screen (no session) and an unknown session location fall back to
          // THIS location's registry: the new session is created here, and
          // an unknown location must not fail open through
          // registryVariants(undefined).
          const pickDirectory =
            data.sessionID === null ? undefined : sessionDirectoryOf(data.sessionID)
          const pickLocation =
            pickDirectory === undefined ? location : { directory: pickDirectory }
          const bound = bindableVariant(
            advertised,
            registryVariants(context.data.location.model.list(pickLocation), row.value),
          )
          const sessionID = data.sessionID
          if (sessionID !== null) {
            void switchToModel(sessionID, row.value, advertised, bound).catch(() => {})
            return
          }
          // The opening screen: the pick becomes a NEW session's model —
          // the same concrete model AND variant the in-session path
          // switches to.
          void createSessionOnModel(
            { providerID: ALIAS_PROVIDER, id: row.value, ...(bound === undefined ? {} : { variant: bound }) },
            pickNotice(row.value, advertised, bound),
          ).catch(() => {})
        },
        footerLines,
        dialogSize,
      )
    }

    // The report dialog rides the /model-compare command's RPC event: ONE
    // command serves both worlds — headless gets the transcript notice, the
    // TUI gets this instant selectable dialog. Scoped ONLY by the currently
    // viewed session: session IDs are globally unique, so a headless run's
    // report never pops a dialog over an unrelated session. The event's
    // LOCATION is deliberately not compared with this plugin's location —
    // a session opened in a tab can live in another directory (a worktree),
    // and dropping its events left alt+shift+m and /model-compare silent
    // there (observed live, 2026-11-08).
    const offReportEvent = context.data.listen(({ details }) => {
      if (disposed) return
      const event = details as {
        type?: unknown
        data?: {
          sessionID?: unknown
          age?: unknown
          entries?: unknown
          steeringNote?: unknown
          skippedNote?: unknown
        }
      }
      if (event.type !== REPORT_EVENT) return
      const data = event.data
      if (typeof data?.sessionID !== "string" || data.sessionID !== currentSessionID()) return
      if (!Array.isArray(data.entries)) return
      const entries = toReportEntries(data.entries)
      const eventSessionID = data.sessionID
      // Ownerless callback: park the report on the signal — the app slot's
      // in-tree effect opens the dialog (see pendingReport above). The
      // steering note rides the payload like the entries (defensively
      // normalized at this trust boundary); the capture is no longer part of
      // the dialog (the alt+e toast owns it).
      setPendingReport({
        sessionID: eventSessionID,
        age: toAge(data.age),
        entries,
        steeringNote: toSteeringNote(data.steeringNote),
        skippedNote: toSkippedNote(data.skippedNote),
      })
    })

    // The cannot-steer fallback (Task 6): the runtime hook emits this event
    // once per session when a steerable alias request finds no steering data
    // (no catalog source). The TUI surfaces it as a toast with the exact
    // fallback copy; headless shows nothing — like every TUI-coupled surface.
    // Scoped exactly like the report listener: only the CURRENTLY viewed
    // session toasts, regardless of the directory it lives in (a worktree
    // tab's session is still the session the user interacts with).
    // Trade-off: a cannotSteer notice for a same-project background session
    // (or a session the user isn't currently viewing) is dropped forever —
    // the emit is once-per-session — but noise from unopened sessions is the
    // worse failure; the notice is about the session the user interacts with.
    const offCannotSteerEvent = context.data.listen(({ details }) => {
      if (disposed) return
      const event = details as {
        type?: unknown
        data?: { sessionID?: unknown }
      }
      if (event.type !== CANNOT_STEER_EVENT) return
      const data = event.data
      if (typeof data?.sessionID !== "string" || data.sessionID !== currentSessionID()) return
      notify(CANNOT_STEER_COPY)
    })

    // The /use-best command's immediate feedback: the server command emits
    // this event with the exact transcript copy and its variant, and the TUI
    // toasts it for the CURRENT session (the same session scope as the report
    // and cannot-steer listeners; the event's location is irrelevant). The
    // palette command and the picks dialog toast directly, so this listener
    // is the slash command's half of the same feedback.
    const offUseBestEvent = context.data.listen(({ details }) => {
      if (disposed) return
      const event = details as {
        type?: unknown
        data?: { sessionID?: unknown; message?: unknown; ok?: unknown; priority?: unknown }
      }
      if (event.type !== USE_BEST_EVENT) return
      const data = event.data
      if (typeof data?.sessionID !== "string" || data.sessionID !== currentSessionID()) return
      if (typeof data.message !== "string") return
      // F-20: the message crosses the data bridge, so the listener flattens
      // and caps it before the toast; the transcript keeps the exact copy.
      notify(sanitizeCatalogText(data.message), data.ok === false ? "error" : "success")
      // The slash command switched the session server-side; run the same
      // masked-switch check the TUI-side switch paths run. Refusals carry no
      // priority (nothing switched), and older emitters omit it — only a
      // successful switch with a recognized target is judged.
      if (data.ok === true) {
        const seq = ++switchCheckSeq
        setPendingWarning(null)
        if (isPriority(data.priority)) {
          void checkMaskedSwitch(
            data.sessionID,
            { providerID: ALIAS_PROVIDER, id: aliasId(data.priority) },
            `Model Compare: ${data.priority}`,
            seq,
          ).catch(() => {})
        }
      }
    })

    createRoot((dispose) => {
      disposeRoot = dispose

      // Keep the data layer fresh: a belt-and-braces re-sync, since the
      // registry also updates reactively. Cleared on unload below.
      void context.data.location.model.sync(location).catch(() => {})
      resyncTimer = setInterval(() => {
        void context.data.location.model.sync(location).catch(() => {})
      }, RESYNC_MS)

      // Hydrate a foreign worktree session's model registry reactively when
      // that session becomes active so the prompt footer status line and
      // shortcuts observe the worktree's own aliases instead of staying cold.
      createEffect(() => {
        const sessionID = currentSessionID()
        if (sessionID === null) return
        const directory = sessionDirectoryOf(sessionID)
        if (directory === undefined || directory === here) return
        if (context.data.location.model.list({ directory }) === undefined) {
          void context.data.location.model.sync({ directory }).catch(() => {})
        }
      })

      // The status line in both footers, in the theme's text color (read
      // inside the render, so a theme switch re-renders). The prompt footer
      // resolves aliases for the active session's directory so worktree tabs
      // show their own instance's pick.
      disposePromptFooter = context.ui.slot({
        append: "prompt.footer.status",
        render: (input) => (
          <StatusLine
            line={() =>
              statusLine(
                aliasesForLocation(
                  locationForSession(
                    (input as { sessionID?: string } | undefined)?.sessionID ?? currentSessionID(),
                  ),
                ),
              )
            }
            fg={context.theme.text.base}
          />
        ),
      })
      disposeHomeFooter = context.ui.slot({
        append: "home.footer.status",
        render: () => <StatusLine line={line} fg={context.theme.text.base} />,
      })

      // Toast when a pick flips (M9): ignore an unloaded registry (`undefined`
      // from model.list) so startup never seeds null and fires 3 spurious flip
      // toasts once the initial sync arrives, and track each priority's last
      // non-null pick so transient null/disabled blips never trigger a false
      // flip when the same pick returns.
      const previousPicks = new Map<Priority, string>()
      createEffect(() => {
        if (rawModels() === undefined) return
        const byPriority = new Map<Priority, AliasView>(
          aliases().map((view) => [view.priority, view]),
        )
        for (const p of PRIORITIES) {
          const view = byPriority.get(p)
          // The pick IDENTITY: the "(fallback)" marker is a name decoration,
          // not part of the pick — compare and toast without it. No
          // observable pick (disabled, or a name with no arrow and no
          // modelID) reads as null and never overwrites the last known pick.
          const pick =
            view === undefined || view.enabled === false
              ? null
              : ((view.modelID ?? pickFromName(view.name))?.replace(/ \(fallback\)$/, "") ?? null)
          if (pick === null) continue
          const before = previousPicks.get(p)
          previousPicks.set(p, pick)
          if (before === undefined || pick === before) continue
          // F-20: the pick is catalog-derived — flattened for the toast.
          notify(`Model Compare: ${p} → ${sanitizeCatalogText(pick)}`)
        }
      })
    })

    // The keymap layers. They CANNOT be registered from setup's scope: the
    // host's layer bridge wraps registration in a createRoot attached to the
    // calling owner, and Solid context does not flow through a created root
    // — `Keymap.createLayer`'s context lookup fails ("Keymap.Provider is
    // missing") whether the call sits inside our own createRoot (v1, the
    // failed load) or at setup scope (v2, silently swallowed: plugin console
    // output reaches no log). The documented pattern is an "app" slot whose
    // render registers the layers — the render runs INSIDE the mounted
    // provider tree, mounts once, and lives for the whole TUI session. Each
    // layer registers in its own try/catch whose failure surfaces as a
    // toast: a registration failure must be visible, and one layer's failure
    // must not take the others down.
    const layerFailure = (what: string, error: unknown) => {
      notify(`${what} failed to register: ${error instanceof Error ? error.message : String(error)}`, "error")
    }

    // The picks dialog's command. No slash: /use-best already covers the
    // switching surface (the server command is slash-routable; the TUI's
    // duplicate of it was removed for exactly that reason). The dialog opens
    // everywhere — with no session it shows the current picks, and only
    // picking one creates a session bound to it (switchToPriority).
    const picksCommand: KeymapCommand = {
      id: "model-compare.picks",
      title: "Model-compare top picks",
      group: "Model Compare",
      bind: "alt+m",
      palette: true,
      run: () => showPicksDialog(),
    }

    // The report command: with a session open it posts the server's
    // /model-compare command, whose RPC event opens the selectable report
    // dialog here (and the transcript keeps the notice). With no session
    // (the opening screen) there is nothing to post to, so the report is
    // fetched straight from the plugin's report RPC — same builder, same
    // entries — and picking a model creates a session bound to it (there is
    // no composer-model setter to change instead; verified against the
    // pinned runtime). The refusal-free opening also keeps the footer's
    // status line honest: the shortcuts always DO something.
    const reportCommand: KeymapCommand = {
      id: "model-compare.report",
      title: "Model-compare report",
      group: "Model Compare",
      bind: "alt+shift+m",
      palette: true,
      run: async () => {
        const sessionID = currentSessionID()
        const seq = ++reportRequestSeq
        if (sessionID !== null) {
          try {
            await context.client.session.command({ sessionID, name: "model-compare", text: "" })
          } catch (error) {
            if (!disposed && seq === reportRequestSeq && currentSessionID() === sessionID) {
              notify(`report failed: ${error instanceof Error ? error.message : String(error)}`, "error")
            }
          }
          return
        }
        try {
          const report: unknown = await context.client.rpc(ModelCompare).report(
            {},
            here === undefined ? undefined : { location: { directory: here } },
          )
          if (disposed || seq !== reportRequestSeq || currentSessionID() !== null) return
          const data = report as
            | {
                age?: unknown
                entries?: unknown
                steeringNote?: unknown
                skippedNote?: unknown
              }
            | undefined
          showReportDialog({
            sessionID: null,
            age: toAge(data?.age),
            entries: toReportEntries(data?.entries),
            steeringNote: toSteeringNote(data?.steeringNote),
            skippedNote: toSkippedNote(data?.skippedNote),
          })
        } catch (error) {
          if (!disposed && seq === reportRequestSeq && currentSessionID() === null) {
            notify(`report failed: ${error instanceof Error ? error.message : String(error)}`, "error")
          }
        }
      },
    }

    // The last-reply toast: alt+e toasts the CURRENT session's most recent
    // primary HTTP reply (model, API provider, served endpoint or `unknown`,
    // optional quantization/effort, and tri-state steering: `in order`,
    // `! NOT in order`, or `unknown`). With no session open, or a session
    // with no captured reply yet, an info toast explains why there is
    // nothing to show instead of failing silently.
    const endpointCommand: KeymapCommand = {
      id: "model-compare.endpoint",
      title: "Last served endpoint",
      group: "Model Compare",
      bind: "alt+e",
      palette: true,
      run: async () => {
        const sessionID = currentSessionID()
        const seq = ++endpointRequestSeq
        if (sessionID === null) {
          notify("no session open - open a session to inspect its last response", "info")
          return
        }
        // The capture lives in the SESSION's directory's plugin instance —
        // the hook records the reply where the session's requests run — and a
        // tab's session can live in a worktree. Routing the lookup to this
        // instance's `here` asks the wrong location's capture state (empty, or
        // another session's stale record). An unknown session location falls
        // back to `here`, this instance's honest default.
        const sessionDirectory = sessionDirectoryOf(sessionID) ?? here
        try {
          const report: unknown = await context.client.rpc(ModelCompare).report(
            { sessionID },
            sessionDirectory === undefined ? undefined : { location: { directory: sessionDirectory } },
          )
          if (disposed || seq !== endpointRequestSeq || currentSessionID() !== sessionID) return
          const payload = report as
            | { capture?: unknown; endpointInfo?: unknown }
            | undefined
          const capture = toCapture(payload?.capture)
          if (capture === null) {
            notify("no response captured for this session yet", "info")
            return
          }
          const info = toEndpointInfo(payload?.endpointInfo)
          // Decoupled from lastResponseLine (which stays transcript-only):
          // toCapture and formatEndpointAttribute already flatten every
          // untrusted string via sanitizeCatalogText (F-20).
          const lines = [
            `last response: ${capture.model}`,
            `provider: ${capture.provider}`,
            `endpoint: ${capture.endpoint ?? "unknown"}`,
          ]
          if (info?.quantization !== null && info?.quantization !== undefined) {
            lines.push(`quantization: ${formatEndpointAttribute(info.quantization)}`)
          }
          if (info?.effort !== null && info?.effort !== undefined) {
            const formatted = formatEndpointAttribute(info.effort)
            const withBasis =
              info.effortBasis === "unlabeled"
                ? formatted.endsWith(")")
                  ? `${formatted.slice(0, -1)}; assumed)`
                  : `${formatted} (assumed)`
                : formatted
            lines.push(`effort: ${withBasis}`)
          }
          lines.push(
            capture.steering === "in-order"
              ? "steering: in order"
              : capture.steering === "not-in-order"
                ? "steering: ! NOT in order"
                : "steering: unknown",
          )
          if (info?.effortMayBeIgnored === true) {
            lines.push("note: served endpoint may ignore reasoning effort")
          }
          notify(lines.join("\n"))
        } catch (error) {
          if (!disposed && seq === endpointRequestSeq && currentSessionID() === sessionID) {
            notify(
              `endpoint lookup failed: ${error instanceof Error ? error.message : String(error)}`,
              "error",
            )
          }
        }
      },
    }

    // The use-best command: the immediate-toast variant, reachable from the
    // palette and the alt+u keybind. The SLASH surface is left to the server
    // command (one entry everywhere); the palette and keybind are TUI-layer
    // territory, where this variant's instant feedback lives.
    const useBestCommand: KeymapCommand = {
      id: "model-compare.use-best",
      title: "Use best model",
      group: "Model Compare",
      bind: "alt+u",
      palette: true,
      run: async (input: string | undefined) => {
        const sessionID = currentSessionID()
        const seq = ++useBestRequestSeq
        const sessionDirectory = sessionID === null ? undefined : sessionDirectoryOf(sessionID)
        const defaultPriority = await readDefaultPriority(sessionDirectory)
        if (disposed || seq !== useBestRequestSeq || currentSessionID() !== sessionID) return
        const targetLocation = locationForSession(sessionID)
        if (
          sessionDirectory !== undefined &&
          sessionDirectory !== here &&
          context.data.location.model.list(targetLocation) === undefined
        ) {
          await context.data.location.model.sync(targetLocation).catch(() => {})
          if (disposed || seq !== useBestRequestSeq || currentSessionID() !== sessionID) return
        }
        const views = aliasesForLocation(targetLocation)
        const decision = useBestDecision({
          argument: input ?? "",
          defaultPriority,
          enabled: (p) => views.some((view) => view.priority === p && view.enabled),
        })
        if (!decision.ok) {
          notify(decision.message, "error")
          return
        }
        await switchToPriority(decision.priority)
      },
    }

    disposeAppSlot = context.ui.slot({
      append: "app",
      render: () => {
        // The in-tree effect that opens the report dialog when the
        // /model-compare event parks data on pendingReport (see the signal
        // above): dialogs mounted from inside the tree get their keyboard;
        // ownerless mounts do not (observed live, 2026-10-11).
        createEffect(() => {
          const pending = pendingReport()
          if (pending === null) return
          setPendingReport(null)
          showReportDialog(pending)
        })
        // The masked-switch warning's hand-off (see pendingWarning): the
        // session and target label are parked by checkMaskedSwitch — which the
        // /use-best RPC event reaches from an ownerless callback — and opened
        // HERE, inside the tree, so its keyboard attaches. The suppression is
        // re-read at open time; the switch may have settled after the
        // preference was toggled in another TUI instance.
        createEffect(() => {
          const pending = pendingWarning()
          if (pending === null) return
          setPendingWarning(null)
          if (disposed || listKeys() !== null) return
          if (pending.sessionID !== currentSessionID()) return
          if (isWarningSuppressed()) return
          showWarningDialog(pending.label)
        })
        // The list dialogs' modal keymap layer (see showListDialog):
        // registered HERE, inside the tree, while a list dialog is open —
        // the render closure is context-less, so registration from there
        // throws "Keymap.Provider is missing" (observed live 2026-10-11).
        createEffect(() => {
          const keys = listKeys()
          try {
            if (keys === null) return
            context.keymap.layer(() => ({
              mode: "modal",
              commands: [
                {
                  id: "model-compare.list.down",
                  title: "Next row",
                  group: "Dialog",
                  bind: "down",
                  run: () => keys.move(1),
                },
                {
                  id: "model-compare.list.up",
                  title: "Previous row",
                  group: "Dialog",
                  bind: "up",
                  run: () => keys.move(-1),
                },
                {
                  id: "model-compare.list.home",
                  title: "First row",
                  group: "Dialog",
                  bind: "home",
                  run: () => keys.first(),
                },
                {
                  id: "model-compare.list.end",
                  title: "Last row",
                  group: "Dialog",
                  bind: "end",
                  run: () => keys.last(),
                },
                {
                  id: "model-compare.list.pageup",
                  title: "Page up",
                  group: "Dialog",
                  bind: "pageup",
                  run: () => keys.page(-1),
                },
                {
                  id: "model-compare.list.pagedown",
                  title: "Page down",
                  group: "Dialog",
                  bind: "pagedown",
                  run: () => keys.page(1),
                },
                {
                  id: "model-compare.list.pick",
                  title: "Select",
                  group: "Dialog",
                  bind: "return",
                  run: () => keys.pick(),
                },
              ],
            }))
          } catch (error) {
            setListKeys(null)
            layerFailure("the list dialog keymap layer", error)
          }
        })
        // The warning dialog's modal layer, registered the same in-tree way.
        // `return` opens the host's model picker, `d` persists the opt-out,
        // `escape` dismisses.
        createEffect(() => {
          const keys = warningKeys()
          try {
            if (keys === null) return
            context.keymap.layer(() => ({
              mode: "modal",
              commands: [
                {
                  id: "model-compare.warning.select",
                  title: "Select model",
                  group: "Dialog",
                  bind: "return",
                  run: () => keys.select(),
                },
                {
                  id: "model-compare.warning.suppress",
                  title: "Don't show again",
                  group: "Dialog",
                  bind: "d",
                  run: () => keys.suppress(),
                },
                {
                  id: "model-compare.warning.dismiss",
                  title: "Dismiss",
                  group: "Dialog",
                  bind: "escape",
                  run: () => keys.dismiss(),
                },
              ],
            }))
          } catch (error) {
            setWarningKeys(null)
            layerFailure("the warning dialog keymap layer", error)
          }
        })
        // The event callbacks (data.listen) run ownerless; the layer
        // registration below carries its own failure toast.
        try {
          context.keymap.layer(() => ({
            mode: "global",
            commands: [useBestCommand, picksCommand, reportCommand, endpointCommand],
          }))
        } catch (error) {
          layerFailure("the model-compare keymap layer", error)
        }
        return null
      },
    })

    return () => {
      disposed = true
      ++switchCheckSeq
      ++picksRequestSeq
      ++reportRequestSeq
      ++endpointRequestSeq
      ++useBestRequestSeq
      if (selectTimer !== undefined) {
        clearTimeout(selectTimer)
        selectTimer = undefined
      }
      // Disarm whatever dialog is still armed FIRST so its pending frame
      // reveal, modal keyboard, and dialog surface do not survive cleanup.
      armedClose?.()
      if (resyncTimer !== undefined) clearInterval(resyncTimer)
      context.renderer.off("resize", onRendererResize)
      offReportEvent()
      offCannotSteerEvent()
      offUseBestEvent()
      disposeRoot()
      disposeAppSlot()
      disposeHomeFooter()
      disposePromptFooter()
    }
  },
})
