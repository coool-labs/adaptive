import type { ImageContent } from "@earendil-works/pi-ai"
import { MAX_WAKES, PARK_ENTRY, type Parked } from "../parking.js"
import { parseTaskState, type TaskState } from "../task.js"
import type { RouteContext } from "./routing.js"

export interface ParkedInput {
  readonly text: string
  readonly images?: ImageContent[]
}
export interface ParkPayload {
  readonly token: string
  readonly state: TaskState
  readonly input?: ParkedInput
}

function field(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null
    ? Object.getOwnPropertyDescriptor(value, key)?.value
    : undefined
}

/** Only the host session, not the global parked index, holds user input. */
export function parkedPayload(ctx: RouteContext, token: string): ParkPayload | undefined {
  const data = ctx.sessionManager
    .getBranch()
    .findLast(
      (entry) =>
        entry.type === "custom" &&
        entry.customType === PARK_ENTRY &&
        field(entry.data, "token") === token,
    )?.data
  if (data === undefined) return undefined
  const state = parseTaskState(field(data, "state"))
  if (state === undefined) throw new Error("Adaptive parked: state missing")
  const input = field(data, "input")
  if (input === undefined) return { token, state }
  const text = field(input, "text")
  if (typeof text !== "string") throw new Error("Adaptive parked: input.text must be a string")
  const images = field(input, "images")
  if (images === undefined) return { token, state, input: { text } }
  if (!Array.isArray(images)) throw new Error("Adaptive parked: input.images must be an array")
  const parsed: ImageContent[] = images.map((image: unknown) => {
    const data = field(image, "data")
    const mimeType = field(image, "mimeType")
    if (
      field(image, "type") !== "image" ||
      typeof data !== "string" ||
      typeof mimeType !== "string"
    )
      throw new Error("Adaptive parked: input.images entry must be an image")
    return { type: "image", data, mimeType }
  })
  return { token, state, input: { text, images: parsed } }
}

export function clearParked(ctx: RouteContext): void {
  ctx.ui?.setStatus("adaptive", undefined)
  ctx.ui?.setWidget("adaptive", undefined)
  ctx.ui?.setWorkingMessage()
}

export function showParked(
  ctx: RouteContext,
  record: Parked,
  held = record.reason === "broken-pin",
): void {
  if (!ctx.hasUI) return
  const when = new Date(record.due).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
  const exhausted = record.wakes >= MAX_WAKES
  const setId = record.route.id
  const broken = record.reason === "broken-pin"
  let status: string
  if (held) status = broken ? `${setId} held · broken pin` : `${setId} held · set unavailable`
  else status = `${setId} parked · ${exhausted ? "needs your input" : `resumes ${when}`}`
  ctx.ui?.setStatus("adaptive", status)
  let headline: string
  if (held) {
    headline = broken
      ? `Held: broken pin — set ${setId} is missing or has no models`
      : `Held: set ${setId} is unavailable or has no models`
  } else headline = `Parked: no available model in set ${setId}`
  let hint: string
  if (held) hint = "Fix the set or change the pin in /adaptive · /adaptive cancel drops the wait"
  else if (exhausted) hint = "Automatic retries used up · /adaptive resume tries now"
  else hint = `Resumes ${when} · /adaptive resume tries now`
  ctx.ui?.setWidget("adaptive", [headline, hint, "Send a message or pick a model to cancel."])
}
