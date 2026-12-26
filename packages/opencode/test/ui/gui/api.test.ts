// covers: ["ADP-034", "ADP-036", "ADP-066", "ADP-067"]
import { describe, expect, it } from "vitest"

import {
  adaptiveGuiApi,
  createAdaptiveActions,
  createAdaptiveApi,
} from "../../../src/ui/gui/api.js"
import {
  createRpcClient,
  type DesktopResponse,
  type DesktopRpcServer,
  type RpcClient,
} from "../../../src/ui/gui/rpc.js"
import type { RouteRef } from "@coool/adaptive-core/routing/tier-policy/types"
import { defaultSettings } from "@coool/adaptive-core/state/settings/index"
import type { StatusSnapshot } from "@coool/adaptive-core/status"

interface RpcCall {
  readonly method: string
  readonly input: unknown
  readonly directory: string | undefined
}

function fakeRpc(
  handlers: Record<string, (input: unknown, directory: string | undefined) => unknown> = {},
): { rpc: RpcClient; calls: RpcCall[] } {
  const calls: RpcCall[] = []
  const rpc: RpcClient = {
    call<T>(method: string, input?: unknown, directory?: string): Promise<T> {
      calls.push({ method, input, directory })
      const handler = handlers[method]
      if (handler === undefined) return Promise.resolve(undefined as T)
      try {
        return Promise.resolve(handler(input, directory) as T)
      } catch (error: unknown) {
        return Promise.reject(error instanceof Error ? error : new Error(String(error)))
      }
    },
  }
  return { rpc, calls }
}

const SNAPSHOT: StatusSnapshot = {
  mode: "observe",
  pin: null,
  tiers: { quick: [], standard: [], advanced: [] },
  sets: [],
  parked: 0,
  waiting: [{ sessionID: "ses_1", route: { kind: "tier", tier: "standard" }, resumeAt: 5 }],
  held: [],
  receipts: 0,
}

describe("createRpcClient", () => {
  function fakeServer(response: DesktopResponse | (() => Promise<DesktopResponse>)): {
    server: DesktopRpcServer
    calls: {
      rpcId: string
      method: string
      input?: unknown
      options?: { directory?: string }
    }[]
  } {
    const calls: {
      rpcId: string
      method: string
      input?: unknown
      options?: { directory?: string }
    }[] = []
    const server: DesktopRpcServer = {
      RpcAsync(rpcId, method, input, options) {
        calls.push({
          rpcId,
          method,
          ...(input === undefined ? {} : { input }),
          ...(options === undefined ? {} : { options }),
        })
        return typeof response === "function" ? response() : Promise.resolve(response)
      },
    }
    return { server, calls }
  }

  it("routes raw input and the location options through Desktop RpcAsync", async () => {
    const { server, calls } = fakeServer({
      ok: true,
      status: 200,
      json: { output: { ok: true } },
    })
    const rpc = createRpcClient(server)
    await expect(rpc.call("settings.set", { mode: "active" }, "/work/app")).resolves.toEqual({
      ok: true,
    })
    expect(calls).toEqual([
      {
        rpcId: "coool.adaptive",
        method: "settings.set",
        input: { mode: "active" },
        options: { directory: "/work/app" },
      },
    ])
  })

  it("omits the input and options for a void call without a location", async () => {
    const { server, calls } = fakeServer({ ok: true, status: 200, json: { output: [] } })
    const rpc = createRpcClient(server)
    await expect(rpc.call("receipts.list")).resolves.toEqual([])
    expect(calls).toEqual([{ rpcId: "coool.adaptive", method: "receipts.list" }])
  })

  it("unwraps void outputs represented as an empty envelope", async () => {
    const { server } = fakeServer({ ok: true, status: 200, json: {} })
    const rpc = createRpcClient(server)
    await expect(rpc.call("health.reset")).resolves.toBeUndefined()
  })

  it("turns HTTP failures into errors using the most specific wire detail", async () => {
    const withError = createRpcClient(
      fakeServer({ ok: false, status: 500, error: "status down", text: "raw text", json: null })
        .server,
    )
    await expect(withError.call("status.get")).rejects.toThrow("status down")

    const withText = createRpcClient(
      fakeServer({ ok: false, status: 400, error: "", text: "bad request", json: null }).server,
    )
    await expect(withText.call("status.get")).rejects.toThrow("bad request")

    const bare = createRpcClient(fakeServer({ ok: false, status: 503 }).server)
    await expect(bare.call("status.get")).rejects.toThrow("Adaptive RPC failed (503)")
  })

  it("rejects replies that carry neither an output envelope nor a void body", async () => {
    await expect(
      createRpcClient(fakeServer({ ok: true, status: 200, json: "text" }).server).call(
        "status.get",
      ),
    ).rejects.toThrow("unexpected reply")
    await expect(
      createRpcClient(fakeServer({ ok: true, status: 200, json: null }).server).call("status.get"),
    ).rejects.toThrow("unexpected reply")
    await expect(
      createRpcClient(fakeServer({ ok: true, status: 200, json: { stray: true } }).server).call(
        "status.get",
      ),
    ).rejects.toThrow("unexpected reply")
  })

  it("propagates a transport rejection", async () => {
    const { server } = fakeServer(() => Promise.reject(new Error("offline")))
    await expect(createRpcClient(server).call("status.get")).rejects.toThrow("offline")
  })
})

describe("adaptiveGuiApi", () => {
  it("carries the session directory on every call", async () => {
    const { rpc, calls } = fakeRpc({
      "status.get": () => SNAPSHOT,
      "receipts.list": () => [],
      "settings.set": () => ({ ok: true, errors: [] }),
    })
    const api = adaptiveGuiApi(rpc, () => "/work/app")
    await expect(api.status()).resolves.toEqual(SNAPSHOT)
    await expect(api.receipts()).resolves.toEqual([])
    await expect(api.update({ mode: "active" })).resolves.toBe(true)
    expect(calls.map((call) => [call.method, call.directory])).toEqual([
      ["status.get", "/work/app"],
      ["receipts.list", "/work/app"],
      ["settings.set", "/work/app"],
    ])
  })

  it("resolves disconnect-safe defaults when reads reject or the snapshot predates waiting sessions", async () => {
    const failure = (): never => {
      throw new Error("unreachable")
    }
    const { rpc } = fakeRpc({
      "status.get": failure,
      "receipts.list": failure,
    })
    const api = adaptiveGuiApi(rpc, () => undefined)
    await expect(api.status()).resolves.toBeUndefined()
    await expect(api.receipts()).resolves.toBeUndefined()
  })

  it("reports write success and maps failures to false", async () => {
    const rejected = adaptiveGuiApi(
      fakeRpc({ "settings.set": () => ({ ok: false, errors: ["bad"] }) }).rpc,
      () => undefined,
    )
    await expect(rejected.update({ mode: "active" })).resolves.toBe(false)

    const offline = adaptiveGuiApi(
      fakeRpc({
        "settings.set": () => {
          throw new Error("unreachable")
        },
      }).rpc,
      () => undefined,
    )
    await expect(offline.update({ mode: "active" })).resolves.toBe(false)
  })
})

describe("createAdaptiveApi and createAdaptiveActions", () => {
  it("maps every flow RPC onto the plugin RPC id with the current location", async () => {
    const { rpc, calls } = fakeRpc({
      "settings.get": () => defaultSettings(),
      "settings.set": () => ({ ok: true, settings: defaultSettings() }),
      "status.get": () => SNAPSHOT,
      "receipts.list": () => [],
      "session-mode.get": () => ({ mode: "active" }),
      "session-mode.set": () => ({ ok: true }),
      "route-request.get": () => ({ route: { kind: "tier", tier: "advanced" } }),
      "route-request.set": () => ({ ok: true }),
      "health.reset": () => undefined,
      "parked.resume": () => "resumed",
      "parked.cancel": () => "cancelled",
      "doctor.run": () => [],
    })
    const api = createAdaptiveApi(rpc, () => "/work/app")
    const actions = createAdaptiveActions(rpc, () => "/work/app")
    await expect(api.settings()).resolves.toEqual(defaultSettings())
    await api.setSettings({ mode: "active" })
    await expect(api.status()).resolves.toEqual(SNAPSHOT)
    await expect(api.receipts()).resolves.toEqual([])
    await expect(api.sessionMode("ses_1")).resolves.toBe("active")
    await api.setSessionMode("ses_1", "off")
    await expect(api.routeRequest("ses_1")).resolves.toEqual({ kind: "tier", tier: "advanced" })
    await api.setRouteRequest("ses_1", null)
    if (
      actions.resetHealth === undefined ||
      actions.resume === undefined ||
      actions.cancel === undefined ||
      actions.doctor === undefined
    )
      throw new Error("actions missing")
    await expect(actions.resetHealth({ providerID: "prov", id: "a" })).resolves.toBeUndefined()
    await expect(actions.resume("ses_1")).resolves.toBe("resumed")
    await expect(actions.cancel("ses_1")).resolves.toBe("cancelled")
    await expect(actions.doctor()).resolves.toEqual([])
    expect(calls.map((call) => [call.method, call.input, call.directory])).toEqual([
      ["settings.get", undefined, "/work/app"],
      ["settings.set", { mode: "active" }, "/work/app"],
      ["status.get", undefined, "/work/app"],
      ["receipts.list", undefined, "/work/app"],
      ["session-mode.get", { sessionID: "ses_1" }, "/work/app"],
      ["session-mode.set", { sessionID: "ses_1", mode: "off" }, "/work/app"],
      ["route-request.get", { sessionID: "ses_1" }, "/work/app"],
      ["route-request.set", { sessionID: "ses_1", route: null }, "/work/app"],
      ["health.reset", { providerID: "prov", id: "a" }, "/work/app"],
      ["parked.resume", { sessionID: "ses_1" }, "/work/app"],
      ["parked.cancel", { sessionID: "ses_1" }, "/work/app"],
      ["doctor.run", undefined, "/work/app"],
    ])
  })

  it("resolves home-side calls without a location", async () => {
    const { rpc, calls } = fakeRpc()
    await createAdaptiveApi(rpc, () => undefined).settings()
    const actions = createAdaptiveActions(rpc, () => undefined)
    if (actions.doctor === undefined) throw new Error("doctor missing")
    await actions.doctor()
    expect(calls.map((call) => call.directory)).toEqual([undefined, undefined])
  })

  it("reads and writes a session route request at the current location", async () => {
    const { rpc, calls } = fakeRpc({
      "route-request.get": () => ({ route: { kind: "tier", tier: "quick" } }),
      "route-request.set": () => ({ ok: true }),
    })
    const api = createAdaptiveApi(rpc, () => "/work/app")
    const tierRoute: RouteRef = { kind: "tier", tier: "quick" }
    await expect(api.routeRequest("ses_7")).resolves.toEqual(tierRoute)
    await api.setRouteRequest("ses_7", tierRoute)
    expect(calls).toEqual([
      { method: "route-request.get", input: { sessionID: "ses_7" }, directory: "/work/app" },
      {
        method: "route-request.set",
        input: { sessionID: "ses_7", route: { kind: "tier", tier: "quick" } },
        directory: "/work/app",
      },
    ])
  })

  it("round-trips a manual model set route through the GUI API", async () => {
    const route: RouteRef = { kind: "set", id: "opus-only" }
    const { rpc, calls } = fakeRpc({
      "route-request.get": () => ({ route }),
      "route-request.set": () => ({ ok: true }),
    })
    const api = createAdaptiveApi(rpc, () => "/work/app")
    await expect(api.routeRequest("ses_8")).resolves.toEqual({ kind: "set", id: "opus-only" })
    await api.setRouteRequest("ses_8", route)
    expect(calls.map((call) => [call.method, call.input, call.directory])).toEqual([
      ["route-request.get", { sessionID: "ses_8" }, "/work/app"],
      [
        "route-request.set",
        { sessionID: "ses_8", route: { kind: "set", id: "opus-only" } },
        "/work/app",
      ],
    ])
  })
})
