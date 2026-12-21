import assert from "node:assert/strict"
import { test } from "node:test"
import { compactFacts, type CompactFact } from "../src/compact.ts"

function fact(overrides: Partial<CompactFact> & Pick<CompactFact, "subject" | "predicate" | "value">): CompactFact {
  return {
    status: "active",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  }
}

test("compactFacts 全保留", () => {
  const facts = [
    fact({ subject: "用户", predicate: "城市", value: "上海", updatedAt: "2026-01-01T00:00:00.000Z" }),
    fact({ subject: "用户", predicate: "职业", value: "工程师", updatedAt: "2026-01-02T00:00:00.000Z" }),
  ]

  const result = compactFacts(facts, 100)

  assert.equal(result.kept.length, 2)
  assert.equal(result.dropped.length, 0)
  assert.deepEqual(result.kept, [facts[1], facts[0]])
  assert.equal(result.summary, "用户 职业 工程师; 用户 城市 上海")
})

test("compactFacts 超限裁剪", () => {
  const facts = [
    fact({ subject: "用户", predicate: "旧城市", value: "上海", updatedAt: "2026-01-01T00:00:00.000Z" }),
    fact({ subject: "用户", predicate: "新城市", value: "北京", updatedAt: "2026-01-03T00:00:00.000Z" }),
    fact({ subject: "用户", predicate: "旧职业", value: "设计师", status: "superseded", updatedAt: "2026-01-04T00:00:00.000Z" }),
  ]

  const result = compactFacts(facts, 4)

  assert.deepEqual(result.kept.map((item) => item.predicate), ["新城市", "旧城市"])
  assert.deepEqual(result.dropped.map((item) => item.predicate), ["旧职业"])
  assert.equal(result.summary, "用户 新城市 北京; 用户 旧城市 上海")
})

test("compactFacts 顺序稳定", () => {
  const facts = [
    fact({ subject: "用户", predicate: "a", value: "1", updatedAt: "2026-01-01T00:00:00.000Z" }),
    fact({ subject: "用户", predicate: "b", value: "2", updatedAt: "2026-01-01T00:00:00.000Z" }),
    fact({ subject: "用户", predicate: "c", value: "3", updatedAt: "2026-01-02T00:00:00.000Z" }),
  ]

  const first = compactFacts(facts, 2)
  const second = compactFacts(facts, 2)

  assert.deepEqual(first.kept.map((item) => item.predicate), ["c", "a"])
  assert.deepEqual(first.dropped.map((item) => item.predicate), ["b"])
  assert.deepEqual(second, first)
  assert.deepEqual(facts.map((item) => item.predicate), ["a", "b", "c"], "输入顺序不应被修改")
})
