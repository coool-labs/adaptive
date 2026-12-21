import { connect, type Socket } from "node:net"

/** One element of Rune's inspect-socket element tree. */
export interface InspectElement {
  readonly path: string
  readonly role?: string
  readonly key?: string
  readonly label?: string
  readonly text?: string
  readonly rect?: readonly [number, number, number, number]
}

export interface InspectTree {
  readonly revision: number
  readonly frame: number
  readonly idle: boolean
  readonly window: string
  readonly tree: {
    readonly viewport: readonly [number, number]
    readonly elements: readonly InspectElement[]
  }
}

interface Pending {
  resolve: (value: unknown) => void
  reject: (reason: Error) => void
}

/** Newline-delimited JSON-RPC client for OpenCode Desktop's `--inspect-socket`. */
export class InspectClient {
  private buffer = ""
  private nextId = 1
  private readonly pending = new Map<number, Pending>()
  private readonly socket: Socket
  private readonly ready: Promise<void>

  constructor(socketPath: string) {
    this.socket = connect(socketPath)
    this.ready = new Promise((resolve, reject) => {
      this.socket.once("connect", resolve)
      this.socket.once("error", reject)
    })
    this.socket.on("data", (chunk: Buffer) => {
      this.buffer += chunk.toString("utf8")
      for (;;) {
        const newline = this.buffer.indexOf("\n")
        if (newline < 0) break
        const line = this.buffer.slice(0, newline)
        this.buffer = this.buffer.slice(newline + 1)
        if (line.trim() === "") continue
        this.receive(line)
      }
    })
    this.socket.on("error", (error) => {
      for (const entry of this.pending.values()) entry.reject(error)
      this.pending.clear()
    })
  }

  private receive(line: string): void {
    const message = JSON.parse(line) as {
      id?: number
      result?: unknown
      error?: { message?: string }
    }
    if (typeof message.id !== "number") return
    const entry = this.pending.get(message.id)
    if (entry === undefined) return
    this.pending.delete(message.id)
    if (message.error !== undefined) {
      entry.reject(new Error(message.error.message ?? "inspect request failed"))
    } else {
      entry.resolve(message.result)
    }
  }

  async call(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    await this.ready
    const id = this.nextId
    this.nextId += 1
    const result = new Promise<unknown>((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
    })
    this.socket.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`)
    return result
  }

  async tree(): Promise<InspectTree> {
    return (await this.call("tree")) as InspectTree
  }

  async elements(): Promise<readonly InspectElement[]> {
    return (await this.tree()).tree.elements
  }

  async waitFor(
    predicate: (elements: readonly InspectElement[], tree: InspectTree) => boolean,
    timeoutMs = 20_000,
  ): Promise<InspectTree> {
    const deadline = Date.now() + timeoutMs
    let last: InspectTree | undefined
    while (Date.now() < deadline) {
      last = await this.tree()
      if (predicate(last.tree.elements, last)) return last
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    const summary = (last?.tree.elements ?? [])
      .filter((element) => element.label ?? element.text)
      .map((element) => `${element.role ?? ""}:${element.label ?? element.text ?? ""}`)
      .slice(0, 60)
      .join(" | ")
    throw new Error(`inspect wait timed out; visible: ${summary}`)
  }

  async waitForText(text: string, timeoutMs = 20_000): Promise<InspectTree> {
    return this.waitFor(
      (elements) => elements.some((element) => element.text === text || element.label === text),
      timeoutMs,
    )
  }

  async waitForGone(key: string, timeoutMs = 20_000): Promise<InspectTree> {
    return this.waitFor((elements) => !elements.some((element) => element.key === key), timeoutMs)
  }

  async tap(key: string): Promise<void> {
    await this.call("input", {
      key,
      type: "tap",
      awaitFrame: true,
      timeout: 10,
    })
  }

  async tapAt(x: number, y: number): Promise<void> {
    await this.call("input", {
      x,
      y,
      type: "tap",
      awaitFrame: true,
      timeout: 10,
    })
  }

  async key(name: string): Promise<void> {
    await this.call("input", {
      type: "key",
      name,
      awaitFrame: true,
      timeout: 10,
    })
  }

  async wheel(key: string, dy: number): Promise<void> {
    await this.call("input", {
      key,
      type: "wheel",
      dy,
      awaitFrame: true,
      timeout: 10,
    })
  }

  close(): void {
    this.socket.destroy()
  }
}
