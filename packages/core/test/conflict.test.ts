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
