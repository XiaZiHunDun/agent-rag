import assert from "node:assert/strict"
import { test } from "node:test"
import { updateFact, type RevisionFact } from "../src/revision.ts"

function baseFacts(): RevisionFact[] {
  return [
    {
      id: "fact-1",
      subject: "用户",
      predicate: "城市",
      value: "上海",
      status: "active",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
  ]
}

test("updateFact 正常更新生成新版本并标记旧版本 superseded", () => {
  const facts = baseFacts()
  const old = facts[0]!

  const updated = updateFact(facts, old.id, { value: "北京" })

  assert.equal(updated.length, 2)
  const superseded = updated.find((fact) => fact.id === old.id)!
  const revision = updated.find((fact) => fact.id !== old.id)!
  assert.notEqual(revision.id, old.id)
  assert.equal(revision.value, "北京")
  assert.equal(revision.subject, "用户")
  assert.equal(revision.predicate, "城市")
  assert.equal(revision.prevId, old.id)
  assert.equal(revision.status, "active")
  assert.equal(typeof revision.updatedAt, "string")
  assert.ok(!Number.isNaN(Date.parse(String(revision.updatedAt))))
  assert.equal(superseded.status, "superseded")
  assert.equal(superseded.reason, `revised:${revision.id}`)
  assert.equal(old.status, "active", "输入事实不应被原地修改")
})

test("updateFact 未知 id 原样返回", () => {
  const facts = baseFacts()

  const result = updateFact(facts, "missing-id", { value: "北京" })

  assert.equal(result, facts)
  assert.deepEqual(result, facts)
})

test("updateFact 连续两次更新形成 prevId 链", () => {
  const facts = baseFacts()
  const first = facts[0]!

  const afterFirst = updateFact(facts, first.id, { value: "北京" })
  const second = afterFirst.find((fact) => fact.status === "active")!
  const afterSecond = updateFact(afterFirst, second.id, { value: "深圳" })

  const newest = afterSecond.find((fact) => fact.status === "active")!
  const firstRevision = afterSecond.find((fact) => fact.id === second.id)!
  const original = afterSecond.find((fact) => fact.id === first.id)!

  assert.equal(newest.value, "深圳")
  assert.equal(newest.prevId, second.id)
  assert.equal(firstRevision.prevId, first.id)
  assert.equal(firstRevision.status, "superseded")
  assert.equal(firstRevision.reason, `revised:${newest.id}`)
  assert.equal(original.status, "superseded")
  assert.equal(original.reason, `revised:${second.id}`)
})
