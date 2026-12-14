import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  decideAnchorUpdate,
  readSmallModelFromConfigs,
  strongerOutcome,
  type AnchorLike,
} from "../plugins/focus-recap/lib.ts"

test("strongerOutcome: failed > interrupted > succeeded, order independent", () => {
  assert.equal(strongerOutcome(undefined, "succeeded"), "succeeded")
  assert.equal(strongerOutcome("succeeded", "failed"), "failed")
  assert.equal(strongerOutcome("failed", "succeeded"), "failed")
  assert.equal(strongerOutcome("interrupted", "succeeded"), "interrupted")
  assert.equal(strongerOutcome("interrupted", "failed"), "failed")
})

test("readSmallModelFromConfigs: project config wins, malformed/missing skipped", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fr-"))
  const bad = path.join(dir, "bad.json")
  const proj = path.join(dir, "proj.json")
  const glob = path.join(dir, "global.json")
  fs.writeFileSync(bad, "{not json")
  fs.writeFileSync(proj, JSON.stringify({ small_model: "llm/flash-mini" }))
  fs.writeFileSync(glob, JSON.stringify({ small_model: "other/x" }))
  assert.deepEqual(readSmallModelFromConfigs([path.join(dir, "none.json"), bad, proj, glob]), {
    providerID: "llm",
    id: "flash-mini",
  })
  assert.equal(readSmallModelFromConfigs([bad]), undefined)
})

const auto: AnchorLike = { topic: "修复 ab-mode 轮数", constraints: [], outOfScope: [], locked: false, source: "auto" }
const plan: AnchorLike = { ...auto, source: "plan" }

test("decideAnchorUpdate: keep is honored so the anchor entry stays byte-identical", () => {
  assert.deepEqual(decideAnchorUpdate(auto, { keep: true }, false), { action: "keep" })
  assert.deepEqual(decideAnchorUpdate(auto, null, false), { action: "keep" })
  assert.deepEqual(decideAnchorUpdate(auto, { pivot: false }, false), { action: "keep" })
})

test("decideAnchorUpdate: plan anchors are sticky unless the user pivots", () => {
  assert.deepEqual(decideAnchorUpdate(plan, { pivot: false, topic: "改写措辞" }, false), { action: "keep" })
  assert.equal(decideAnchorUpdate(plan, { pivot: true, topic: "新任务" }, false).action, "replace")
})

test("decideAnchorUpdate: force refresh and first anchor always replace", () => {
  assert.equal(decideAnchorUpdate(plan, { keep: true, topic: "x" }, true).action, "replace")
  assert.equal(decideAnchorUpdate(null, { topic: "首个主题" }, false).action, "replace")
  assert.equal(decideAnchorUpdate(auto, { pivot: false, topic: "补充约束" }, false).action, "replace")
})
