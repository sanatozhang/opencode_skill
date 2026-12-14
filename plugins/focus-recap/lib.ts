/**
 * Pure, host-independent helpers for the focus-recap plugin (unit-testable with `node --test`).
 */
import fs from "node:fs"

export type RecapOutcome = "succeeded" | "failed" | "interrupted"

const OUTCOME_RANK: Record<RecapOutcome, number> = { succeeded: 0, interrupted: 1, failed: 2 }

/** When several terminal events arrive for one execution, the most severe one wins. */
export function strongerOutcome(a: RecapOutcome | undefined, b: RecapOutcome): RecapOutcome {
  if (!a) return b
  return OUTCOME_RANK[b] > OUTCOME_RANK[a] ? b : a
}

export function parseModelRef(spec: unknown): { providerID: string; id: string } | undefined {
  if (typeof spec !== "string") return undefined
  const trimmed = spec.trim()
  if (!trimmed) return undefined
  const idx = trimmed.indexOf("/")
  if (idx <= 0 || idx === trimmed.length - 1) return undefined
  return { providerID: trimmed.slice(0, idx), id: trimmed.slice(idx + 1) }
}

/** First `small_model` found in the given opencode.json files (project config first, then global). */
export function readSmallModelFromConfigs(
  configPaths: string[],
): { providerID: string; id: string } | undefined {
  for (const p of configPaths) {
    try {
      if (!fs.existsSync(p)) continue
      const raw = JSON.parse(fs.readFileSync(p, "utf8")) as Record<string, unknown>
      const ref = parseModelRef(raw?.small_model)
      if (ref) return ref
    } catch {
      // Ignore malformed configs.
    }
  }
  return undefined
}

export interface AnchorLike {
  topic: string
  constraints: string[]
  outOfScope: string[]
  locked: boolean
  source: "auto" | "manual" | "plan"
}

export type AnchorDecision = { action: "keep" } | { action: "replace"; topic: string; constraints: unknown; outOfScope: unknown }

/**
 * Decide whether a helper-model response should replace the stored Focus Anchor.
 *
 * KV-cache rationale: the anchor is rendered into a session instruction entry, so every rewrite
 * invalidates the cached prompt from that entry onward. Re-extracting on every user message made the
 * LLM re-word constraints constantly; now the anchor is only replaced on a real change:
 *  - `{"keep": true}` from the helper keeps the previous anchor byte-identical;
 *  - a plan-sourced anchor (approved A/B plan) is sticky unless the user explicitly pivots;
 *  - an explicit `/focus refresh` (force) always replaces.
 */
export function decideAnchorUpdate(
  prev: AnchorLike | null,
  parsed: Record<string, any> | null,
  force: boolean,
): AnchorDecision {
  if (!parsed) return { action: "keep" }
  const hasTopic = typeof parsed.topic === "string" && parsed.topic.trim().length > 0
  if (!force && prev) {
    if (parsed.keep === true) return { action: "keep" }
    if (prev.source === "plan" && parsed.pivot !== true) return { action: "keep" }
  }
  if (!hasTopic) return { action: "keep" }
  return {
    action: "replace",
    topic: parsed.topic,
    constraints: parsed.constraints,
    outOfScope: parsed.outOfScope,
  }
}
