import type { HostCopy, HostDeferReason } from "@coool/adaptive-core/flow/host-copy"
import type { ParkReason } from "@coool/adaptive-core/routing/scheduler/types"

const defer: Record<HostDeferReason, string> = {
  "routing-defer":
    "No routing rule applied. Pi keeps the manual model; an Adaptive model needs a model set with a compatible model.",
  "adaptive-off": "Adaptive is off. Pi keeps your selected model.",
  "pin-unverifiable":
    "The pinned resource is not available in Pi. Check credentials or change the pin in /adaptive.",
  "pin-incompatible":
    "The pinned resource cannot handle this request. Change the pin or model set in /adaptive.",
}
const park: Record<ParkReason, string> = {
  "all-blocked":
    "Every model in the required model set is unavailable. Work waits for recovery; /adaptive resume or cancel manages the wait.",
  "no-candidates": "This model set has no configured models. Open /adaptive Model sets to add one.",
  "no-compatible-resource":
    "No configured model fits this request. Check context, inputs and tool capabilities with /adaptive doctor.",
  "broken-pin":
    "The pinned model set is missing or has no models. Adaptive holds the work instead of rerouting; fix the set or change the pin in /adaptive.",
}

export const PI_COPY: HostCopy = {
  inviteTitle: "Pi Adaptive",
  modelSearchPlaceholder: "Search Pi models",
  receiptExplanation: (reason) => defer[reason],
  parkExplanation: (reason) => park[reason],
}
