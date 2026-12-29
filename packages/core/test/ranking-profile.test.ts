import assert from "node:assert/strict"
import { test } from "node:test"
import {
  buildRankingProfile,
  rankHitsByFeedback,
  type MemoryFeedback,
  type MemoryFeedbackAction,
} from "../src/index.ts"

const now = "2026-06-01T00:00:00.000Z"

function event(
  recordId: string,
  action: MemoryFeedbackAction,
  occurredAt = now,
): MemoryFeedback {
  return {
    id: `${recordId}-${action}-${occurredAt}`,
    ownerId: "owner-1",
    recordId,
    surface: "recall",
    action,
    occurredAt,
    createdAt: occurredAt,
  }
}

test("buildRankingProfile: adopted/referenced boost, corrected/ignored lower, shown neutral", () => {
  const profile = buildRankingProfile(
    [
      event("good", "adopted"),
      event("good", "referenced"),
      event("bad", "corrected"),
      event("bad", "ignored"),
      event("neutral", "shown"),
    ],
    { now },
  )

  assert.equal(profile.weights["good"]!, 1.15)
  assert.equal(profile.weights["bad"]!, 0.85)
  assert.equal(profile.weights["neutral"]!, 1)
  assert.deepEqual(
    profile.entries.map((entry) => entry.recordId),
    ["bad", "good", "neutral"],
  )
})

test("buildRankingProfile: clamps weight and applies half-life decay", () => {
  const strong = buildRankingProfile(
    Array.from({ length: 12 }, (_, index) =>
      event("strong", "adopted", `2026-06-01T00:00:0${index}.000Z`),
    ),
    { now },
  )
  assert.equal(strong.weights["strong"]!, 1.5)

  const old = buildRankingProfile(
    [event("old", "adopted", "2026-03-03T00:00:00.000Z")],
    { now, halfLifeDays: 90 },
  )
  assert.ok(old.weights["old"]! > 1 && old.weights["old"]! < 1.1)

  const noDecay = buildRankingProfile(
    [event("old", "adopted", "2026-03-03T00:00:00.000Z")],
    { now, halfLifeDays: 0 },
  )
  assert.equal(noDecay.weights["old"]!, 1.1)
})

test("rankHitsByFeedback re-ranks by score * weight, ties by weight, keeps input intact", () => {
  const hits = [
    { record: { id: "plain" }, score: 0.9 },
    { record: { id: "liked" }, score: 0.85 },
    { record: { id: "disliked" }, score: 0.95 },
  ]
  const profile = buildRankingProfile(
    [
      event("liked", "adopted"),
      event("liked", "adopted"),
      event("disliked", "corrected"),
      event("disliked", "corrected"),
    ],
    { now },
  )
  const original = hits.map((hit) => hit.record.id)

  const ranked = rankHitsByFeedback(hits, profile)
  assert.deepEqual(
    ranked.map((hit) => hit.record.id),
    ["liked", "plain", "disliked"],
  )
  assert.deepEqual(hits.map((hit) => hit.record.id), original)

  const tied = rankHitsByFeedback(
    [
      { record: { id: "a" }, score: 0 },
      { record: { id: "b" }, score: 0 },
    ],
    { a: 1, b: 1.2 },
  )
  assert.deepEqual(tied.map((hit) => hit.record.id), ["b", "a"])
})

test("rankHitsByFeedback respects limit and accepts a plain weight map", () => {
  const ranked = rankHitsByFeedback(
    [
      { record: { id: "one" }, score: 0.8 },
      { record: { id: "two" }, score: 0.8 },
      { record: { id: "three" }, score: 0.8 },
    ],
    { one: 1, two: 1.5, three: 0.5 },
    { limit: 2 },
  )
  assert.deepEqual(ranked.map((hit) => hit.record.id), ["two", "one"])
})
