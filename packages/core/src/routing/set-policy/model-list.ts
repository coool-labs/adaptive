/**
 * Ordered model-list normalization (ADP-005/069): list order is user policy
 * and is never reordered. Normalization only removes empty refs and exact
 * duplicates; similar names across providers remain distinct.
 */
import { sameModelRef, type ModelRef } from "../work-unit/types.js"

export function normalizeModelList(models: readonly ModelRef[]): ModelRef[] {
  const kept: ModelRef[] = []
  for (const model of models) {
    if (model.providerID.length === 0 || model.id.length === 0) continue
    if (kept.some((existing) => sameModelRef(existing, model))) continue
    kept.push(model)
  }
  return kept
}
