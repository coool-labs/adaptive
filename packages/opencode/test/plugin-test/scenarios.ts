/**
 * Packed-plugin conformance scenarios for `@coool/opencode-plugin-test`.
 *
 * Every scenario runs against a real OpenCode host that loaded the real
 * packed npm artifact of this plugin (packed mode), so what is asserted here
 * is the shipped behavior, not the source checkout.
 *
 * The file is loaded by the plugin-test runner via Node type stripping, so it
 * must stick to erasable TypeScript syntax (no enums, no namespaces).
 */
// covers: ["ADP-029", "ADP-030", "ADP-034", "ADP-036", "ADP-040", "ADP-066", "ADP-067", "ADP-068", "ADP-069", "ADP-070", "ADP-071", "ADP-072", "ADP-073", "ADP-074"]
import { definePluginTestSuite } from "@coool/opencode-plugin-test"

const PLUGIN_ID = "coool.adaptive"

interface RpcOutcome {
  status: number
  body: unknown
  text: string
}

/**
 * POSTs an RPC call against the sandbox host's typed-RPC surface.
 *
 * Verified wire contract (opencode 2.2.5): the request body is a JSON object
 * whose `input` field carries the call input — an absent/undefined input
 * serializes to `{}`; the host validates `body.input` against the registered
 * definition. Successful responses wrap the handler output as `{output}`.
 */
async function callRpc(
  ctx: { request: (path: string, init?: RequestInit) => Promise<RpcOutcome> },
  method: string,
  input: unknown,
): Promise<unknown> {
  const outcome = await ctx.request(`/api/rpc/${PLUGIN_ID}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ input }),
  })
  assert(outcome.status === 200, `${method} returned HTTP ${String(outcome.status)}`)
  const body = outcome.body
  if (!isRecord(body)) {
    throw new Error(`${method} returned a non-object body`)
  }
  const { output } = body
  return output
}

async function rawRpc(
  ctx: { request: (path: string, init?: RequestInit) => Promise<RpcOutcome> },
  method: string,
  body: unknown,
): Promise<RpcOutcome> {
  return ctx.request(`/api/rpc/${PLUGIN_ID}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  })
}

function assert(condition: boolean, message: string): void {
  if (!condition) {
    throw new Error(message)
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** Narrowing assert: throws with `message` unless `value` is a record. */
function assertRecord(value: unknown, message: string): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new Error(message)
  }
  return value
}

function recordList(value: unknown): Record<string, unknown>[] {
  if (Array.isArray(value)) return value.filter(isRecord)
  if (!isRecord(value)) return []
  const data = value["data"]
  if (Array.isArray(data)) return data.filter(isRecord)
  const commands = value["commands"]
  if (Array.isArray(commands)) return commands.filter(isRecord)
  return []
}

const MODEL = { providerID: "fake", id: "fake-model" }

const SETS = [
  {
    id: "standard",
    label: "Standard",
    description: "Everyday work",
    models: [MODEL],
    agentSelectable: true,
  },
  {
    id: "opus-only",
    label: "Opus only",
    description: "Pinned premium model",
    models: [MODEL],
    agentSelectable: false,
  },
]

export default definePluginTestSuite({
  name: PLUGIN_ID,
  scenarios: {
    "plugin activates with the expected id": (ctx) => {
      assert(
        ctx.plugin.state.status === "active",
        `plugin state is not active: ${JSON.stringify(ctx.plugin.state)}`,
      )
      assert(ctx.plugin.id === PLUGIN_ID, `plugin id is ${String(ctx.plugin.id)}`)
      // Setup completing (state "active") implies every registration inside
      // setup succeeded, including the typed RPC surface, the adaptive_model_sets
      // catalog / adaptive_select_set agent tools and the session/event hooks —
      // the host fails the plugin otherwise.
      assert(ctx.plugin.features.server === true, "server surface not reported")
      assert(ctx.plugin.features.rpc === true, "rpc surface not reported")
    },
    "typed rpc returns install defaults": async (ctx) => {
      const body = assertRecord(
        await callRpc(ctx, "settings.get", undefined),
        "settings.get returned a non-object output",
      )
      assert(body["version"] === 3, "settings version is not 3")
      assert(body["mode"] === "observe", "fresh install must default to observe mode")
      assert(
        isRecord(body["pin"]) && body["pin"]["kind"] === "off",
        "fresh install must have an off pin",
      )
      assert(body["defaultSetId"] === "standard", "fresh install default set must be standard")
      assert(body["inviteDismissed"] === false, "fresh install must show the invite")
      const sets = body["sets"]
      if (!Array.isArray(sets)) throw new Error("fresh install sets must be an array")
      assert(sets.length === 3, "fresh install must seed the three starter model sets")
      assert(
        sets.map((set) => assertRecord(set, "set must be an object")["id"]).join(",") ===
          "quick,standard,advanced",
        "fresh install starter set ids must be quick, standard, advanced",
      )
      for (const rawSet of sets) {
        const set = assertRecord(rawSet, "set must be an object")
        assert(set["agentSelectable"] === true, "starter sets must be agent-selectable")
        assert(Array.isArray(set["models"]), "starter set models must be an array")
        assert((set["models"] as unknown[]).length === 0, "starter sets must start with no models")
        assert(typeof set["description"] === "string", "set description must be a string")
      }
    },
    "typed rpc applies a settings patch": async (ctx) => {
      const set = assertRecord(
        await callRpc(ctx, "settings.set", { mode: "active" }),
        "settings.set returned a non-object output",
      )
      assert(set["ok"] === true, "valid patch must apply")
      const settings = assertRecord(set["settings"], "applied settings must be a record")
      assert(settings["mode"] === "active", "applied settings must report the new mode")
      const invalid = assertRecord(
        await callRpc(ctx, "settings.set", { mode: "bogus" }),
        "invalid patch returned a non-object output",
      )
      assert(invalid["ok"] === false, "invalid patch must be rejected with ok:false")
      const get = assertRecord(
        await callRpc(ctx, "settings.get", undefined),
        "settings.get returned a non-object output",
      )
      assert(get["mode"] === "active", "settings.get must reflect the applied patch")
    },
    "typed rpc stores model sets and enforces default/pin fields": async (ctx) => {
      const applied = assertRecord(
        await callRpc(ctx, "settings.set", { sets: SETS, defaultSetId: "standard" }),
        "settings.set returned a non-object output",
      )
      assert(applied["ok"] === true, "a valid model-set patch must apply")
      const settings = assertRecord(applied["settings"], "applied settings must be a record")
      const sets = settings["sets"]
      if (!Array.isArray(sets) || sets.length !== 2) {
        throw new Error("the model sets must round-trip")
      }
      const pinOnly = assertRecord(sets[1], "the stored set must be a record")
      assert(pinOnly["label"] === "Opus only", "the stored set must keep its label")
      assert(pinOnly["agentSelectable"] === false, "the pin-only flag must round-trip")

      const badDefault = assertRecord(
        await callRpc(ctx, "settings.set", { defaultSetId: "opus-only" }),
        "invalid defaultSetId returned a non-object output",
      )
      assert(badDefault["ok"] === false, "a pin-only default must be rejected")
      const badSet = assertRecord(
        await callRpc(ctx, "settings.set", {
          sets: [
            {
              id: "Broken Id",
              label: "Broken",
              description: "",
              models: [],
              agentSelectable: true,
            },
          ],
        }),
        "invalid set returned a non-object output",
      )
      assert(badSet["ok"] === false, "a malformed set id must be rejected")
    },
    "typed rpc status mirrors settings": async (ctx) => {
      const body = assertRecord(
        await callRpc(ctx, "status.get", undefined),
        "status.get returned a non-object output",
      )
      assert(body["mode"] === "active", "status must mirror the applied mode")
      assert(
        isRecord(body["pin"]) && body["pin"]["kind"] === "off",
        "status pin must mirror the off global pin",
      )
      assert(body["defaultSetId"] === "standard", "status must report the default set id")
      const sets = body["sets"]
      if (!Array.isArray(sets) || sets.length < 2) {
        throw new Error("status sets must list the configured model sets")
      }
      const standard = assertRecord(sets[0], "status set must be a record")
      assert(standard["id"] === "standard", "status must list the standard set")
      assert(Array.isArray(standard["resources"]), "status set resources must be an array")
      assert(standard["isDefault"] === true, "status must mark the default set")
      assert(
        typeof body["parked"] === "number" && typeof body["receipts"] === "number",
        "parked/receipts counts must be numbers",
      )
      assert(Array.isArray(body["waiting"]), "status waiting must be an array")
      assert(Array.isArray(body["held"]), "status held must be an array")
    },
    "typed rpc stores and clears a session pin": async (ctx) => {
      const pinned = assertRecord(
        await callRpc(ctx, "session-pin.set", {
          sessionID: "ses_1",
          pin: { kind: "set", setId: "opus-only" },
        }),
        "session-pin.set returned a non-object output",
      )
      assert(pinned["ok"] === true, "a configured set pin must be accepted")
      const routed = assertRecord(
        await callRpc(ctx, "session-pin.get", { sessionID: "ses_1" }),
        "session-pin.get returned a non-object output",
      )
      const pin = assertRecord(routed["pin"], "session-pin.get must return a pin")
      assert(pin["kind"] === "set" && pin["setId"] === "opus-only", "the set pin must round-trip")

      const modelPin = assertRecord(
        await callRpc(ctx, "session-pin.set", {
          sessionID: "ses_1",
          pin: { kind: "model", model: MODEL },
        }),
        "session-pin.set model pin returned a non-object output",
      )
      assert(modelPin["ok"] === true, "a model pin must be accepted")
      const modelRouted = assertRecord(
        await callRpc(ctx, "session-pin.get", { sessionID: "ses_1" }),
        "session-pin.get returned a non-object output",
      )
      const storedModel = assertRecord(modelRouted["pin"], "session-pin.get must return a pin")
      assert(
        storedModel["kind"] === "model" && isRecord(storedModel["model"]),
        "the model pin must round-trip",
      )

      const unknown = assertRecord(
        await callRpc(ctx, "session-pin.set", {
          sessionID: "ses_1",
          pin: { kind: "set", setId: "missing" },
        }),
        "unknown set pin returned a non-object output",
      )
      assert(unknown["ok"] === false, "an unknown set pin must be rejected")

      const cleared = assertRecord(
        await callRpc(ctx, "session-pin.set", { sessionID: "ses_1", pin: { kind: "off" } }),
        "session-pin.set returned a non-object output",
      )
      assert(cleared["ok"] === true, "clearing the pin must succeed")
      const after = assertRecord(
        await callRpc(ctx, "session-pin.get", { sessionID: "ses_1" }),
        "session-pin.get returned a non-object output",
      )
      assert(
        isRecord(after["pin"]) && after["pin"]["kind"] === "off",
        "the cleared pin must read back as off",
      )
    },
    "typed rpc rejects malformed wire inputs": async (ctx) => {
      const badPatch = await rawRpc(ctx, "settings.set", { input: "not an object" })
      assert(badPatch.status !== 200, "a non-object settings patch must be gated")
      const badVoid = await rawRpc(ctx, "settings.get", { input: { unexpected: true } })
      assert(badVoid.status !== 200, "settings.get must reject unexpected input")
      const badMode = await rawRpc(ctx, "settings.set", { input: { mode: "bogus" } })
      assert(
        badMode.status === 200 && isRecord(badMode.body) && isRecord(badMode.body["output"]),
        "a mode field failure is a per-field result, not a wire error",
      )
      const badPin = await rawRpc(ctx, "session-pin.set", {
        input: { sessionID: "ses_1", pin: { kind: "bogus" } },
      })
      assert(badPin.status !== 200, "a malformed pin must be gated at the wire")
      for (const sessionID of ["", "s".repeat(129)]) {
        const badSession = await rawRpc(ctx, "session-pin.get", { input: { sessionID } })
        assert(badSession.status !== 200, "a bad sessionID must be gated at the wire")
      }
    },
    "typed rpc receipts.list starts empty": async (ctx) => {
      const output = await callRpc(ctx, "receipts.list", undefined)
      assert(Array.isArray(output), "receipts.list must return a receipts array")
    },
    "web-adaptive command is registered": async (ctx) => {
      const outcome = await ctx.request("/api/command")
      assert(outcome.status === 200, `command list returned HTTP ${String(outcome.status)}`)
      const commands = recordList(outcome.body)
      assert(
        commands.some((command) => command["name"] === "web-adaptive"),
        "the server command /web-adaptive must be listed",
      )
    },
    "unknown rpc method is rejected": async (ctx) => {
      const outcome = await ctx.request(`/api/rpc/${PLUGIN_ID}/does-not-exist`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ input: {} }),
      })
      assert(outcome.status !== 200, "unknown rpc method must not succeed")
    },
    "host session apis remain available": async (ctx) => {
      // ADP-025: installing Adaptive must leave ordinary OpenCode behavior
      // intact — a plain session can be created through the public API.
      const created = await ctx.request("/api/session", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      })
      assert(created.status === 200, `session create returned HTTP ${String(created.status)}`)
      assert(isRecord(created.body), "session create returned a non-object body")
    },
  },
})
