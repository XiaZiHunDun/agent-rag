import assert from "node:assert/strict"
import { test } from "node:test"
import { createMemoryRecord, forgetExpired, type MemoryRecord } from "../src/index.ts"

function fact(id: string, updatedAt: string): MemoryRecord {
  return createMemoryRecord({
    id,
    scope: "user",
    ownerId: "user-1",
    kind: "preference",
    title: "偏好",
    text: `内容 ${id}`,
    source: { kind: "manual", ref: id },
    createdAt: updatedAt,
    updatedAt,
  })
}

const updatedAt = "2026-01-01T00:00:00.000Z"
const ttlDays = 10

test("未到期的 fact 保留且状态不变", () => {
  const record = fact("fresh", updatedAt)
  const result = forgetExpired([record], "2026-01-11T00:00:00.000Z", ttlDays)

  assert.deepEqual(result.forgotten, [])
  assert.deepEqual(result.kept, [record])
  assert.equal(result.kept[0]?.status, undefined)
})

test("超过 ttlDays 的 fact 被遗忘并标记 superseded", () => {
  const record = fact("stale", updatedAt)
  const result = forgetExpired([record], "2026-01-12T00:00:00.000Z", ttlDays)

  assert.deepEqual(result.forgotten, [{ id: "stale", reason: "expired" }])
  assert.equal(result.kept.length, 1)
  assert.equal(result.kept[0]?.id, "stale")
  assert.equal(result.kept[0]?.status, "superseded")
  assert.equal(record.status, undefined, "输入 fact 不应被原地修改")
})

test("重复调用幂等", () => {
  const stale = fact("stale", updatedAt)
  const fresh = fact("fresh", "2026-01-09T00:00:00.000Z")
  const now = "2026-01-12T00:00:00.000Z"

  const first = forgetExpired([stale, fresh], now, ttlDays)
  const second = forgetExpired(first.kept, now, ttlDays)
  const repeat = forgetExpired([stale, fresh], now, ttlDays)

  assert.deepEqual(second.forgotten, [])
  assert.deepEqual(second.kept, first.kept)
  assert.deepEqual(repeat, first)
})
