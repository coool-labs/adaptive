/** Typed-RPC transport over the Desktop window's Server service (contract 1.22). */
import { PLUGIN_ID } from "../../plugin-id.js"

/** The subset of Desktop's ServerResponse the GUI relies on. */
export interface DesktopResponse {
  readonly ok: boolean
  readonly status: number
  readonly json?: unknown
  readonly text?: string
  readonly error?: string
}

/** The subset of Desktop's Server service used to call plugin RPC. */
export interface DesktopRpcServer {
  RpcAsync(
    rpcId: string,
    method: string,
    input?: unknown,
    options?: { readonly directory?: string },
  ): Promise<DesktopResponse>
}

export interface RpcClient {
  call<T>(method: string, input?: unknown, directory?: string): Promise<T>
}

function rpcError(response: DesktopResponse): Error {
  if (response.error !== undefined && response.error.length > 0) {
    return new Error(response.error)
  }
  if (response.text !== undefined && response.text.length > 0) return new Error(response.text)
  return new Error(`Adaptive RPC failed (${String(response.status)})`)
}

/**
 * Calls the plugin's server RPC methods through Desktop's `Server.RpcAsync`
 * (which requires the manifest's `server-rpc` capability) and unwraps the
 * server's `{ output }` envelope. Void methods answer `{}` (no output key).
 */
export function createRpcClient(server: DesktopRpcServer): RpcClient {
  return {
    async call<T>(method: string, input?: unknown, directory?: string): Promise<T> {
      const response = await server.RpcAsync(
        PLUGIN_ID,
        method,
        input,
        directory === undefined ? undefined : { directory },
      )
      if (!response.ok) throw rpcError(response)
      const json = response.json
      if (typeof json === "object" && json !== null) {
        if ("output" in json) return (json as { readonly output: T }).output
        if (Object.keys(json).length === 0) return undefined as T
      }
      throw new Error("Adaptive returned an unexpected reply")
    },
  }
}
