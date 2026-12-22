import assert from "node:assert/strict"
import { test } from "node:test"
import { resolveConflicts, type ConflictFact } from "../src/conflict.ts"

function fact(overrides: Partial<ConflictFact> & { id: string }): ConflictFact {
  return {
    subject: "user",
    predicate: "editor",
    value: "vim",
    source: "user",
    updatedAt: "2026-01-01T00:00:00.000Z",
    confidence: 0.8,
    status: "active",
    ...overrides,
  }
}

test("无冲突时原样返回且不产生裁决", () => {
  const facts = [
    fact({ id: "a", value: "vim" }),
    fact({ id: "b", value: "vim", source: "doc" }),
    fact({ id: "c", subject: "project", predicate: "runtime", value: "sqlite" }),
  ]

  const result = resolveConflicts(facts)

  assert.deepEqual(result.resolved, facts)
  assert.deepEqual(result.decisions, [])
})

test("冲突时按 source 权威度、updatedAt、confidence 裁决", () => {
  const facts = [
    fact({ id: "inferred-new", source: "inferred", updatedAt: "2026-03-01T00:00:00.000Z", value: "emacs" }),
    fact({ id: "doc-new", source: "doc", updatedAt: "2026-02-01T00:00:00.000Z", value: "nano" }),
    fact({ id: "user-old", source: "user", updatedAt: "2026-01-01T00:00:00.000Z", value: "vim" }),
    fact({ id: "doc-older", source: "doc", updatedAt: "2025-12-01T00:00:00.000Z", value: "ed" }),
  ]

  const result = resolveConflicts(facts)

  const byId = new Map(result.resolved.map((item) => [item.id, item]))
  assert.equal(byId.get("user-old")?.status, "active")
  assert.equal(byId.get("user-old")?.reason, undefined)
  for (const id of ["inferred-new", "doc-new", "doc-older"]) {
    assert.equal(byId.get(id)?.status, "superseded")
    assert.equal(byId.get(id)?.reason, "conflict:user-old")
  }
  assert.equal(result.resolved.length, 4)
  assert.equal(result.decisions.length, 3)
  assert.deepEqual(
    result.decisions.map((decision) => [decision.id, decision.winnerId]),
    [
      ["inferred-new", "user-old"],
      ["doc-new", "user-old"],
      ["doc-older", "user-old"],
    ],
  )

  // Same source authority: newer updatedAt wins; same time: higher confidence wins.
  const sameAuthority = resolveConflicts([
    fact({ id: "doc-old", source: "doc", updatedAt: "2026-01-01T00:00:00.000Z", value: "a" }),
    fact({ id: "doc-new", source: "doc", updatedAt: "2026-02-01T00:00:00.000Z", value: "b" }),
  ])
  assert.equal(sameAuthority.resolved.find((item) => item.id === "doc-new")?.status, "active")
  assert.equal(sameAuthority.resolved.find((item) => item.id === "doc-old")?.status, "superseded")

  const confidenceTie = resolveConflicts([
    fact({ id: "low", source: "doc", value: "a", confidence: 0.4 }),
    fact({ id: "high", source: "doc", value: "b", confidence: 0.9 }),
  ])
  assert.equal(confidenceTie.resolved.find((item) => item.id === "high")?.status, "active")
  assert.equal(confidenceTie.resolved.find((item) => item.id === "low")?.reason, "conflict:high")
})

test("strategy=prefer-user 优先 user 来源，不传 strategy 行为不变", () => {
  const facts = [
    fact({ id: "user-old", source: "user", updatedAt: "2026-01-01T00:00:00.000Z", confidence: 0.1, value: "vim" }),
    fact({ id: "doc-new", source: "doc", updatedAt: "2026-03-01T00:00:00.000Z", confidence: 0.99, value: "emacs" }),
    fact({ id: "inferred-newer", source: "inferred", updatedAt: "2026-04-01T00:00:00.000Z", confidence: 0.99, value: "nano" }),
  ]

  const preferred = resolveConflicts(facts, "prefer-user")
  const preferredById = new Map(preferred.resolved.map((item) => [item.id, item]))
  assert.equal(preferredById.get("user-old")?.status, "active")
  assert.equal(preferredById.get("doc-new")?.reason, "conflict:user-old")
  assert.equal(preferredById.get("inferred-newer")?.reason, "conflict:user-old")

  const fallback = resolveConflicts(facts)
  const fallbackById = new Map(fallback.resolved.map((item) => [item.id, item]))
  assert.equal(fallbackById.get("user-old")?.status, "active")
  assert.equal(fallbackById.get("doc-new")?.reason, "conflict:user-old")
  assert.equal(fallbackById.get("inferred-newer")?.reason, "conflict:user-old")
  assert.deepEqual(
    fallback.decisions.map((decision) => [decision.id, decision.winnerId]),
    [
      ["doc-new", "user-old"],
      ["inferred-newer", "user-old"],
    ],
  )
})

test("strategy=prefer-newer 取 updatedAt 较新者，平局退回现有规则", () => {
  const facts = [
    fact({ id: "user-old", source: "user", updatedAt: "2026-01-01T00:00:00.000Z", value: "vim" }),
    fact({ id: "doc-new", source: "doc", updatedAt: "2026-03-01T00:00:00.000Z", value: "emacs" }),
  ]

  const preferred = resolveConflicts(facts, "prefer-newer")
  const preferredById = new Map(preferred.resolved.map((item) => [item.id, item]))
  assert.equal(preferredById.get("doc-new")?.status, "active")
  assert.equal(preferredById.get("user-old")?.reason, "conflict:doc-new")

  // 不传 strategy 时仍按原有权威度规则，user 胜出。
  const fallback = resolveConflicts(facts)
  const fallbackById = new Map(fallback.resolved.map((item) => [item.id, item]))
  assert.equal(fallbackById.get("user-old")?.status, "active")
  assert.equal(fallbackById.get("doc-new")?.reason, "conflict:user-old")

  // updatedAt 相同时退回原有规则：source 权威度更高的 user 胜出。
  const tie = resolveConflicts(
    [
      fact({ id: "doc-tie", source: "doc", updatedAt: "2026-02-01T00:00:00.000Z", value: "emacs" }),
      fact({ id: "user-tie", source: "user", updatedAt: "2026-02-01T00:00:00.000Z", value: "vim" }),
    ],
    "prefer-newer",
  )
  const tieById = new Map(tie.resolved.map((item) => [item.id, item]))
  assert.equal(tieById.get("user-tie")?.status, "active")
  assert.equal(tieById.get("doc-tie")?.reason, "conflict:user-tie")
})

test("strategy=prefer-confidence 取 confidence 较高者，平局退回现有规则", () => {
  const facts = [
    fact({ id: "user-low", source: "user", confidence: 0.2, value: "vim" }),
    fact({ id: "doc-high", source: "doc", confidence: 0.9, value: "emacs" }),
  ]

  const preferred = resolveConflicts(facts, "prefer-confidence")
  const preferredById = new Map(preferred.resolved.map((item) => [item.id, item]))
  assert.equal(preferredById.get("doc-high")?.status, "active")
  assert.equal(preferredById.get("user-low")?.reason, "conflict:doc-high")

  // 不传 strategy 时仍按原有权威度规则，user 胜出。
  const fallback = resolveConflicts(facts)
  const fallbackById = new Map(fallback.resolved.map((item) => [item.id, item]))
  assert.equal(fallbackById.get("user-low")?.status, "active")
  assert.equal(fallbackById.get("doc-high")?.reason, "conflict:user-low")

  // confidence 相同时退回原有规则：source 权威度更高的 user 胜出。
  const tie = resolveConflicts(
    [
      fact({ id: "doc-tie", source: "doc", confidence: 0.5, value: "emacs" }),
      fact({ id: "user-tie", source: "user", confidence: 0.5, value: "vim" }),
    ],
    "prefer-confidence",
  )
  const tieById = new Map(tie.resolved.map((item) => [item.id, item]))
  assert.equal(tieById.get("user-tie")?.status, "active")
  assert.equal(tieById.get("doc-tie")?.reason, "conflict:user-tie")
})

test("重复调用幂等且不修改输入", () => {
  const facts = [
    fact({ id: "user", source: "user", value: "vim" }),
    fact({ id: "doc", source: "doc", value: "emacs" }),
  ]

  const first = resolveConflicts(facts)
  const second = resolveConflicts(first.resolved)

  assert.equal(first.resolved.find((item) => item.id === "doc")?.status, "superseded")
  assert.equal(facts.find((item) => item.id === "doc")?.status, "active", "输入 fact 不应被原地修改")
  assert.deepEqual(second.resolved, first.resolved)
  assert.deepEqual(second.decisions, [])
})
