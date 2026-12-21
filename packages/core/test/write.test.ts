import assert from "node:assert/strict"
import { test } from "node:test"
import { writeFact, type WritableFact } from "../src/write.ts"

function baseFacts(): WritableFact[] {
  return []
}

test("writeFact 新写入一条 active 记忆", () => {
  const facts = baseFacts()

  const result = writeFact(facts, {
    subject: "用户",
    predicate: "城市",
    value: "上海",
  })

  assert.equal(result.created, true)
  assert.equal(facts.length, 1)
  if (!result.created) return

  assert.equal(result.fact.subject, "用户")
  assert.equal(result.fact.predicate, "城市")
  assert.equal(result.fact.value, "上海")
  assert.equal(result.fact.status, "active")
  assert.equal(typeof result.fact.id, "string")
  assert.ok(result.fact.id.length > 0)
  assert.ok(!Number.isNaN(Date.parse(String(result.fact.updatedAt))))
  assert.deepEqual(facts[0], result.fact)
})

test("writeFact 同 subject+predicate+value 且 active 已存在时去重", () => {
  const facts = baseFacts()
  writeFact(facts, { subject: "用户", predicate: "城市", value: "上海" })

  const result = writeFact(facts, {
    subject: "用户",
    predicate: "城市",
    value: "上海",
  })

  assert.deepEqual(result, { created: false, deduped: true })
  assert.equal(facts.length, 1)
})

test("writeFact 不同 value 不互斥，可分别写入", () => {
  const facts = baseFacts()
  const first = writeFact(facts, {
    subject: "用户",
    predicate: "城市",
    value: "上海",
  })
  const second = writeFact(facts, {
    subject: "用户",
    predicate: "城市",
    value: "北京",
  })

  assert.equal(first.created, true)
  assert.equal(second.created, true)
  assert.equal(facts.length, 2)
  assert.deepEqual(
    facts.map((fact) => fact.value),
    ["上海", "北京"],
  )
})
