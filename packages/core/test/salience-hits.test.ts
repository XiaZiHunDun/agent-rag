import assert from "node:assert/strict"
import { test } from "node:test"
import { rankHitsBySalience } from "../src/index.ts"

const now = "2026-06-01T00:00:00.000Z"

test("rankHitsBySalience confidence 高者在前", () => {
  const hits = [
    { record: { id: "low", confidence: 0.4, updatedAt: now }, score: 0.95 },
    { record: { id: "high", confidence: 0.9, updatedAt: now }, score: 0.1 },
  ]

  const ranked = rankHitsBySalience(hits, { now, halfLifeDays: 30 })

  assert.deepEqual(
    ranked.map((hit) => hit.record.id),
    ["high", "low"],
  )
})

test("rankHitsBySalience 更新者在前", () => {
  const hits = [
    {
      record: { id: "old", confidence: 0.8, updatedAt: "2026-01-01T00:00:00.000Z" },
      score: 0.9,
    },
    {
      record: { id: "fresh", confidence: 0.8, updatedAt: "2026-05-31T00:00:00.000Z" },
      score: 0.1,
    },
  ]

  const ranked = rankHitsBySalience(hits, { now, halfLifeDays: 30 })

  assert.deepEqual(
    ranked.map((hit) => hit.record.id),
    ["fresh", "old"],
  )
})

test("rankHitsBySalience accessCount 多者在前", () => {
  const hits = [
    {
      record: {
        id: "few",
        confidence: 0.8,
        updatedAt: now,
        facts: { accessCount: 1 },
      },
      score: 0.9,
    },
    {
      record: {
        id: "many",
        confidence: 0.8,
        updatedAt: now,
        facts: { accessCount: 50 },
      },
      score: 0.1,
    },
  ]

  const ranked = rankHitsBySalience(hits, { now, halfLifeDays: 30 })

  assert.deepEqual(
    ranked.map((hit) => hit.record.id),
    ["many", "few"],
  )
})

test("rankHitsBySalience 同分保持原序、limit 生效且不修改入参", () => {
  const hits = [
    { record: { id: "first", confidence: 0.5, updatedAt: now }, score: 0.9 },
    { record: { id: "second", confidence: 0.5, updatedAt: now }, score: 0.8 },
    { record: { id: "third", confidence: 0.5, updatedAt: now }, score: 0.7 },
  ]
  const snapshot = structuredClone(hits)

  const all = rankHitsBySalience(hits, { now })
  assert.deepEqual(
    all.map((hit) => hit.record.id),
    ["first", "second", "third"],
  )
  assert.ok(all[0] === hits[0] && all[1] === hits[1] && all[2] === hits[2])

  const limited = rankHitsBySalience(hits, { now, limit: 2 })
  assert.deepEqual(
    limited.map((hit) => hit.record.id),
    ["first", "second"],
  )
  assert.ok(limited[0] === hits[0] && limited[1] === hits[1])

  assert.deepEqual(hits, snapshot)
})
