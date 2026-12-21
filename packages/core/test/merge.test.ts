import assert from "node:assert/strict"
import { test } from "node:test"
import { mergeFacts, type MergeFact } from "../src/merge.ts"

function fact(overrides: Partial<MergeFact> & { id: string }): MergeFact {
  return {
    subject: "user",
    predicate: "editor",
    value: "vim",
    updatedAt: "2026-01-01T00:00:00.000Z",
    status: "active",
    ...overrides,
  }
}

test("无可归并时原样返回且不产生合并", () => {
  const facts = [
    fact({ id: "a", value: "vim" }),
    fact({ id: "b", value: "emacs" }),
    fact({ id: "c", subject: "project", predicate: "runtime", value: "vim" }),
  ]

  const result = mergeFacts(facts)

  assert.deepEqual(result.kept, facts)
  assert.deepEqual(result.merged, [])
})

test("多条归并：保留 updatedAt 最新的一条，其余标记 superseded", () => {
  const facts = [
    fact({ id: "old", value: "Vim", updatedAt: "2026-01-01T00:00:00.000Z" }),
    fact({ id: "newest", value: " vim ", updatedAt: "2026-03-01T00:00:00.000Z" }),
    fact({ id: "middle", value: "VIM", updatedAt: "2026-02-01T00:00:00.000Z" }),
    fact({ id: "other", value: "emacs", updatedAt: "2026-01-01T00:00:00.000Z" }),
  ]

  const result = mergeFacts(facts)
  const byId = new Map(result.kept.map((item) => [item.id, item]))

  assert.equal(result.kept.length, 4)
  assert.equal(byId.get("newest")?.status, "active")
  assert.equal(byId.get("newest")?.reason, undefined)
  for (const id of ["old", "middle"]) {
    assert.equal(byId.get(id)?.status, "superseded")
    assert.equal(byId.get(id)?.reason, "merged:newest")
  }
  assert.equal(byId.get("other")?.status, "active")
  assert.equal(byId.get("other")?.reason, undefined)

  assert.deepEqual(result.merged, [
    { id: "old", keptId: "newest", reason: "merged:newest" },
    { id: "middle", keptId: "newest", reason: "merged:newest" },
  ])
  assert.equal(facts[0]?.status, "active", "输入 fact 不应被原地修改")
})

test("重复调用幂等且不修改输入", () => {
  const facts = [
    fact({ id: "old", value: "vim", updatedAt: "2026-01-01T00:00:00.000Z" }),
    fact({ id: "newest", value: "ViM", updatedAt: "2026-02-01T00:00:00.000Z" }),
  ]

  const first = mergeFacts(facts)
  const second = mergeFacts(first.kept)
  const repeat = mergeFacts(facts)

  assert.equal(first.merged.length, 1)
  assert.deepEqual(second.merged, [])
  assert.deepEqual(second.kept, first.kept)
  assert.deepEqual(repeat, first)
})
