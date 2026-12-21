import assert from "node:assert/strict"
import { test } from "node:test"
import { history, type HistoryFact } from "../src/history.ts"

test("history 单版本返回该版本自身", () => {
  const facts: HistoryFact[] = [
    {
      id: "fact-1",
      subject: "用户",
      predicate: "城市",
      value: "上海",
    },
  ]

  const chain = history(facts, "fact-1")

  assert.deepEqual(
    chain.map((fact) => fact.id),
    ["fact-1"],
  )
})

test("history 三版本链按从旧到新返回", () => {
  const facts: HistoryFact[] = [
    { id: "v1", value: "上海" },
    { id: "v2", prevId: "v1", value: "北京" },
    { id: "v3", prevId: "v2", value: "深圳" },
  ]

  const chain = history(facts, "v3")

  assert.deepEqual(
    chain.map((fact) => fact.id),
    ["v1", "v2", "v3"],
  )
  assert.deepEqual(
    chain.map((fact) => fact.value),
    ["上海", "北京", "深圳"],
  )
})

test("history 未知 id 返回空数组", () => {
  const facts: HistoryFact[] = [
    { id: "v1", value: "上海" },
    { id: "v2", prevId: "v1", value: "北京" },
  ]

  assert.deepEqual(history(facts, "missing-id"), [])
})
