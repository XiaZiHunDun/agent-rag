import assert from "node:assert/strict"
import { test } from "node:test"
import {
  createMemoryRecord,
  listForgotten,
  restoreRecords,
  type MemoryRecord,
} from "../src/index.ts"

const now = "2026-12-22T00:00:00.000Z"

function fact(
  id: string,
  status: MemoryRecord["status"],
  reason?: string,
): MemoryRecord & { readonly reason?: string } {
  const record = createMemoryRecord({
    id,
    scope: "user",
    ownerId: "user-1",
    kind: "preference",
    title: `标题 ${id}`,
    text: `内容 ${id}`,
    source: { kind: "manual", ref: id },
    status,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  })
  return reason === undefined ? record : { ...record, reason }
}

test("恢复过期记录", () => {
  const records = [fact("old", "superseded", "expired")]

  assert.deepEqual(listForgotten(records), [
    { id: "old", title: "标题 old", reason: "expired" },
  ])

  const result = restoreRecords(records, ["old"], now)
  assert.deepEqual(result.restored, ["old"])
  assert.equal(result.records[0]?.status, "confirmed")
  assert.equal(result.records[0]?.updatedAt, now)
})

test("revised 的不恢复", () => {
  const records = [fact("old", "superseded", "revised:new-id")]

  assert.deepEqual(listForgotten(records), [])

  const result = restoreRecords(records, ["old"], now)
  assert.deepEqual(result.restored, [])
  assert.equal(result.records[0]?.status, "superseded")
  assert.equal(result.records[0]?.updatedAt, "2026-01-01T00:00:00.000Z")
})

test("未知 id 跳过", () => {
  const records = [fact("old", "superseded", "expired")]

  const result = restoreRecords(records, ["missing"], now)
  assert.deepEqual(result.restored, [])
  assert.deepEqual(result.records, records)
})

test("输入数组不变", () => {
  const records = [fact("old", "superseded", "expired")]
  const snapshot = structuredClone(records)

  const result = restoreRecords(records, ["old"], now)

  assert.notEqual(result.records, records)
  assert.deepEqual(records, snapshot)
  assert.equal(records[0]?.status, "superseded")
  assert.equal(records[0]?.updatedAt, "2026-01-01T00:00:00.000Z")
})
