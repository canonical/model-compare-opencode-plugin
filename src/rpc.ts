// src/rpc.ts
// The plugin's RPC surface (V2 plugins RPC): methods the TUI half and other
// clients can call on the server plugin, plus the event the /model-compare
// command emits. The report method returns the SAME text the command
// synthesizes — one builder in src/index.ts serves both, so the two can
// never drift. The report EVENT carries the structured entries (the TUI's
// selectable report dialog), because the transcript notice itself only
// surfaces at the session's next turn.
import { Rpc } from "@opencode/plugin/rpc"

// The capture record the report payload carries (the transcript footer's
// last-response line and the alt+e toast's data): the API provider id, the
// served endpoint verbatim (null when unreported), the concrete or requested
// model id, and the tri-state steering verdict. Null when nothing was captured
// for the session.
const captureSchema = {
  type: ["object", "null"],
  properties: {
    provider: { type: "string" },
    endpoint: { type: ["string", "null"] },
    model: { type: "string" },
    steering: { type: "string" },
  },
  required: ["provider", "endpoint", "model", "steering"],
  additionalProperties: false,
} as const

// One served-endpoint attribute (quantization or reasoning effort): the value
// the catalog reports, its relation to the model's default, and that default
// (null when the catalog does not publish one). The relation is a closed set
// the TUI validates again at its trust boundary.
const endpointAttributeSchema = {
  type: ["object", "null"],
  properties: {
    value: { type: "string" },
    relation: { type: "string" },
    default: { type: ["string", "null"] },
  },
  required: ["value", "relation", "default"],
  additionalProperties: false,
} as const

const endpointInfoSchema = {
  type: ["object", "null"],
  properties: {
    quantization: endpointAttributeSchema,
    effort: endpointAttributeSchema,
    effortBasis: { type: ["string", "null"], enum: ["measured", "unlabeled", null] },
    effortMayBeIgnored: { type: "boolean" },
  },
  required: ["quantization", "effort"],
  additionalProperties: false,
} as const

export const ModelCompare = Rpc.define({
  id: "model-compare",
  methods: {
    report: {
      // The session whose capture the footer fields report: the TUI passes
      // the CURRENT session's id (null on the opening screen — no capture
      // can belong to no session). Optional for the opening screen's
      // existing `{}` calls.
      input: {
        type: "object",
        properties: { sessionID: { type: ["string", "null"] } },
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          text: { type: "string" },
          age: { type: ["string", "null"] },
          capture: captureSchema,
          endpointInfo: endpointInfoSchema,
          steeringNote: { type: ["string", "null"] },
          skippedNote: { type: ["string", "null"] },
          entries: {
            type: "array",
            items: {
              type: "object",
              properties: {
                priority: { type: "string" },
                rank: { type: ["integer", "null"] },
                id: { type: "string" },
                value: { type: "string" },
                score: { type: "string" },
                quality: { type: "string" },
                effort: { type: "string" },
                effortBasis: { type: ["string", "null"], enum: ["measured", "unlabeled", null] },
                alternative: { type: "string" },
                price: { type: "string" },
                current: { type: "boolean" },
                fromFallback: { type: "boolean" },
              },
              required: [
                "priority",
                "rank",
                "id",
                "value",
                "score",
                "quality",
                "effort",
                "alternative",
                "price",
                "current",
                "fromFallback",
              ],
              additionalProperties: false,
            },
          },
        },
        required: ["text", "age", "capture", "endpointInfo", "steeringNote", "skippedNote", "entries"],
        additionalProperties: false,
      },
    },
  },
  events: {
    report: {
      schema: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          age: { type: ["string", "null"] },
          capture: captureSchema,
          steeringNote: { type: ["string", "null"] },
          skippedNote: { type: ["string", "null"] },
          entries: {
            type: "array",
            items: {
              type: "object",
              properties: {
                priority: { type: "string" },
                rank: { type: ["integer", "null"] },
                id: { type: "string" },
                value: { type: "string" },
                score: { type: "string" },
                quality: { type: "string" },
                effort: { type: "string" },
                effortBasis: { type: ["string", "null"], enum: ["measured", "unlabeled", null] },
                alternative: { type: "string" },
                price: { type: "string" },
                current: { type: "boolean" },
                fromFallback: { type: "boolean" },
              },
              required: [
                "priority",
                "rank",
                "id",
                "value",
                "score",
                "quality",
                "effort",
                "alternative",
                "price",
                "current",
                "fromFallback",
              ],
              additionalProperties: false,
            },
          },
        },
        required: ["sessionID", "age", "capture", "steeringNote", "skippedNote", "entries"],
        additionalProperties: false,
      },
    },
    // The Q2 fallback's cannot-steer notification (the runtime hook emits it
    // once per session when a steerable alias request finds no steering
    // data): the TUI's toast listens for `rpc.model-compare.cannotSteer`.
    // Declared here like every other event — the host fails emits of
    // undeclared names with "Unknown RPC event".
    cannotSteer: {
      schema: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
        },
        required: ["sessionID"],
        additionalProperties: false,
      },
    },
    // The /use-best command's immediate feedback: the server command switches
    // the session and writes a synthetic transcript notice (visible only at
    // the next turn), so it emits this event for the TUI half to toast. The
    // message is the exact copy the transcript carries; `ok` picks the toast
    // variant (success or error). Headless clients ignore the event.
    useBest: {
      schema: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          message: { type: "string" },
          ok: { type: "boolean" },
          // The priority a SUCCESSFUL switch moved to. Refusals carry no
          // target (nothing was switched), so the field is optional; the TUI
          // uses it to check whether its prompt selection followed the
          // switch (OpenCode bug #57771).
          priority: { type: "string", enum: ["balanced", "price", "quality"] },
        },
        required: ["sessionID", "message", "ok"],
        additionalProperties: false,
      },
    },
  },
})
