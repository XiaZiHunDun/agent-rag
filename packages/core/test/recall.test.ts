import assert from "node:assert/strict"
import { test } from "node:test"
import { rankFacts } from "../src/recall.ts"

const facts = [
  { id: "city", subject: "用户", predicate: "城市", value: "上海" },
  { id: "job", subject: "用户", predicate: "职业", value: "工程师" },
  { id: "port", subject: "项目", predicate: "端口", value: 8080 },
]

test("rankFacts 按 query 与 subject/predicate/value 的词重合度降序排序", () => {
  const ranked = rankFacts(facts, "用户 上海")

  assert.deepEqual(
    ranked.map(({ fact }) => fact.id),
    ["city", "job", "port"],
  )
  assert.ok(ranked[0]!.score > ranked[1]!.score)
  assert.ok(ranked[1]!.score > ranked[2]!.score)
  assert.equal(ranked[2]!.score, 0)
})

test("rankFacts 空 query 返回原顺序且 score 全为 0", () => {
  const ranked = rankFacts(facts, "   ")

  assert.deepEqual(
    ranked.map(({ fact }) => fact.id),
    ["city", "job", "port"],
  )
  assert.ok(ranked.every(({ score }) => score === 0))
})

test("rankFacts 忽略大小写、匹配数字 value 且并列时保持输入顺序", () => {
  const english = [
    { id: "a", subject: "User", predicate: "City", value: "Shanghai" },
    { id: "b", subject: "user", predicate: "role", value: "Engineer" },
  ]
  assert.deepEqual(
    rankFacts(english, "SHANGHAI").map(({ fact, score }) => ({ id: fact.id, score })),
    [
      { id: "a", score: 1 },
      { id: "b", score: 0 },
    ],
  )
  assert.deepEqual(
    rankFacts(facts, "8080").map(({ fact }) => fact.id),
    ["port", "city", "job"],
  )
  assert.deepEqual(
    rankFacts(facts, "不存在的词").map(({ fact, score }) => ({ id: fact.id, score })),
    [
      { id: "city", score: 0 },
      { id: "job", score: 0 },
      { id: "port", score: 0 },
    ],
  )
})
