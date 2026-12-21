import assert from "node:assert/strict"
import { test } from "node:test"
import { extractFacts } from "../src/extract.ts"

test("extractFacts extracts first-person and user attribute facts", () => {
  const facts = extractFacts("我的城市是上海。用户的职业是工程师。")
  assert.deepEqual(
    facts.map(({ subject, predicate, value }) => ({
      subject,
      predicate,
      value,
    })),
    [
      { subject: "用户", predicate: "城市", value: "上海" },
      { subject: "用户", predicate: "职业", value: "工程师" },
    ],
  )
  assert.ok(facts.every((fact) => fact.confidence > 0 && fact.confidence <= 1))
})

test("extractFacts extracts X's Y is Z facts", () => {
  assert.deepEqual(
    extractFacts("项目的负责人是张三").map(
      ({ subject, predicate, value }) => ({ subject, predicate, value }),
    ),
    [{ subject: "项目", predicate: "负责人", value: "张三" }],
  )
})

test("extractFacts returns an empty array when nothing matches", () => {
  assert.deepEqual(extractFacts("今天天气不错，我们出去走走吧。"), [])
  assert.deepEqual(extractFacts(""), [])
})
