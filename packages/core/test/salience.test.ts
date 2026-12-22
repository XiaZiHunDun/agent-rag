import assert from "node:assert/strict"
import { test } from "node:test"
import { rankBySalience, scoreMemory } from "../src/index.ts"

const now = "2026-06-01T00:00:00.000Z"

test("scoreMemory 新记忆分数高于旧记忆", () => {
  const fresh = scoreMemory({
    confidence: 0.8,
    updatedAt: "2026-06-01T00:00:00.000Z",
    now,
    halfLifeDays: 30,
  })
  const old = scoreMemory({
    confidence: 0.8,
    updatedAt: "2026-03-01T00:00:00.000Z",
    now,
    halfLifeDays: 30,
  })

  assert.ok(fresh > old)
  assert.ok(old > 0)
})

test("rankBySalience 同分时保持输入顺序且不修改输入", () => {
  const records = [
    { id: "first", confidence: 0.5, updatedAt: "2026-05-01T00:00:00.000Z" },
    { id: "second", confidence: 0.5, updatedAt: "2026-05-01T00:00:00.000Z" },
    { id: "third", confidence: 0.5, updatedAt: "2026-05-01T00:00:00.000Z" },
  ]
  const snapshot = structuredClone(records)
  const ranked = rankBySalience(records, now)

  assert.deepEqual(
    ranked.map(({ record }) => record.id),
    ["first", "second", "third"],
  )
  assert.deepEqual(records, snapshot)
})

test("scoreMemory 非法 updatedAt 返回 0", () => {
  assert.equal(
    scoreMemory({
      confidence: 1,
      updatedAt: "not-a-date",
      now,
    }),
    0,
  )
  assert.equal(
    scoreMemory({
      confidence: 1,
      updatedAt: "",
      now,
    }),
    0,
  )
})

test("scoreMemory 在 halfLifeDays <= 0 时不衰减", () => {
  const input = {
    confidence: 0.9,
    updatedAt: "2020-01-01T00:00:00.000Z",
    now,
  }

  assert.equal(scoreMemory({ ...input, halfLifeDays: 0 }), 0.9)
  assert.equal(scoreMemory({ ...input, halfLifeDays: -7 }), 0.9)
})

test("scoreMemory 结果 clamp 到 0..1", () => {
  assert.equal(
    scoreMemory({
      confidence: 5,
      updatedAt: "2026-06-01T00:00:00.000Z",
      now,
      halfLifeDays: 30,
    }),
    1,
  )
  assert.equal(
    scoreMemory({
      confidence: -1,
      updatedAt: "2026-06-01T00:00:00.000Z",
      now,
      halfLifeDays: 30,
    }),
    0,
  )
})

test("rankBySalience 按分数降序排序", () => {
  const records = [
    { id: "old", confidence: 0.6, updatedAt: "2026-01-01T00:00:00.000Z" },
    { id: "new", confidence: 0.9, updatedAt: "2026-06-01T00:00:00.000Z" },
    { id: "mid", confidence: 0.8, updatedAt: "2026-05-01T00:00:00.000Z" },
  ]
  const ranked = rankBySalience(records, now, { halfLifeDays: 30 })

  assert.deepEqual(
    ranked.map(({ record }) => record.id),
    ["new", "mid", "old"],
  )
  assert.ok(ranked[0]!.score >= ranked[1]!.score)
  assert.ok(ranked[1]!.score >= ranked[2]!.score)
})
