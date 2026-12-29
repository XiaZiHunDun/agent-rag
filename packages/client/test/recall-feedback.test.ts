import assert from "node:assert/strict"
import { test } from "node:test"
import { createMemoryFeedback, createMemoryRecord } from "@agent-rag/core"
import { InMemoryTextStore } from "@agent-rag/store-text"
import { AgentRagClient } from "../src/index.ts"

const scope = { scope: "user" as const, ownerId: "user-1" }
const now = "2026-11-02T00:00:00Z"

async function setup() {
  const store = new InMemoryTextStore()
  for (const [id, updatedAt] of [
    ["newer", "2026-11-01T00:00:00Z"],
    ["older", "2026-10-01T00:00:00Z"],
  ] as const) {
    await store.upsert(
      createMemoryRecord({
        id,
        scope: scope.scope,
        ownerId: scope.ownerId,
        kind: "note",
        title: "部署规范",
        text: "发布前先跑测试。",
        source: { kind: "manual", ref: `test:recall-feedback:${id}` },
        confidence: 0.8,
        createdAt: updatedAt,
        updatedAt,
      }),
    )
  }
  await store.addFeedback([
    createMemoryFeedback({
      ownerId: scope.ownerId,
      recordId: "newer",
      surface: "recall",
      action: "corrected",
      occurredAt: now,
    }),
    createMemoryFeedback({
      ownerId: scope.ownerId,
      recordId: "newer",
      surface: "recall",
      action: "corrected",
      occurredAt: "2026-11-01T00:00:00Z",
    }),
    createMemoryFeedback({
      ownerId: scope.ownerId,
      recordId: "older",
      surface: "recall",
      action: "adopted",
      occurredAt: now,
    }),
    createMemoryFeedback({
      ownerId: scope.ownerId,
      recordId: "older",
      surface: "recall",
      action: "adopted",
      occurredAt: "2026-11-01T00:00:00Z",
    }),
  ])
  return { client: new AgentRagClient({ store }) }
}

test("recall default score keeps store ordering; rankBy=feedback lifts adopted records", async () => {
  const { client } = await setup()
  const defaultHits = await client.recall({
    scope,
    text: "部署规范",
    now,
    limit: 2,
  })
  assert.deepEqual(
    defaultHits.map((hit) => hit.record.id),
    ["newer", "older"],
  )

  const ranked = await client.recall({
    scope,
    text: "部署规范",
    now,
    limit: 2,
    rankBy: "feedback",
  })
  assert.deepEqual(
    ranked.map((hit) => hit.record.id),
    ["older", "newer"],
  )
})

test("recall rankBy=feedback overscans so a boosted record can enter limit=1", async () => {
  const { client } = await setup()
  const ranked = await client.recall({
    scope,
    text: "部署规范",
    now,
    limit: 1,
    rankBy: "feedback",
  })
  assert.deepEqual(
    ranked.map((hit) => hit.record.id),
    ["older"],
  )
})

test("inject applies the same ranking profile to pinned preferences", async () => {
  const store = new InMemoryTextStore()
  for (const [id, updatedAt] of [
    ["pref-newer", "2026-11-01T00:00:00Z"],
    ["pref-older", "2026-10-01T00:00:00Z"],
  ] as const) {
    await store.upsert(
      createMemoryRecord({
        id,
        scope: scope.scope,
        ownerId: scope.ownerId,
        kind: "preference",
        title: `偏好 ${id}`,
        text: "回复尽量简短。",
        source: { kind: "manual", ref: `test:inject-feedback:${id}` },
        confidence: 0.8,
        createdAt: updatedAt,
        updatedAt,
      }),
    )
  }
  await store.addFeedback([
    createMemoryFeedback({
      ownerId: scope.ownerId,
      recordId: "pref-newer",
      surface: "inject",
      action: "ignored",
      occurredAt: now,
    }),
    createMemoryFeedback({
      ownerId: scope.ownerId,
      recordId: "pref-newer",
      surface: "inject",
      action: "ignored",
      occurredAt: "2026-11-01T00:00:00Z",
    }),
    createMemoryFeedback({
      ownerId: scope.ownerId,
      recordId: "pref-older",
      surface: "inject",
      action: "adopted",
      occurredAt: now,
    }),
    createMemoryFeedback({
      ownerId: scope.ownerId,
      recordId: "pref-older",
      surface: "inject",
      action: "adopted",
      occurredAt: "2026-11-01T00:00:00Z",
    }),
  ])
  const client = new AgentRagClient({ store })
  const result = await client.inject({
    ownerId: scope.ownerId,
    goal: "",
    maxChars: 400,
    pinnedLimit: 1,
    userLimit: 1,
    now,
  })
  assert.deepEqual(
    result.userHits.map((hit) => hit.record.id),
    ["pref-older"],
  )
})
