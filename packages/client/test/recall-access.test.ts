import assert from "node:assert/strict"
import { test } from "node:test"
import { createMemoryRecord } from "@agent-rag/core"
import { InMemoryTextStore } from "@agent-rag/store-text"
import { AgentRagClient } from "../src/index.ts"

const scope = { scope: "user" as const, ownerId: "user-1" }
const now = "2026-11-02T00:00:00Z"
const updatedAt = "2026-11-01T00:00:00Z"

async function setup() {
  const store = new InMemoryTextStore()
  await store.upsert(
    createMemoryRecord({
      id: "access-hit",
      scope: scope.scope,
      ownerId: scope.ownerId,
      kind: "note",
      title: "访问计数",
      text: "用于验证召回访问计数。",
      source: { kind: "manual", ref: "test:recall-access" },
      updatedAt,
    }),
  )
  return { store, client: new AgentRagClient({ store }) }
}

test("recall does not count access by default", async () => {
  const { store, client } = await setup()

  const hits = await client.recall({ scope, text: "访问计数", now, limit: 5 })
  assert.equal(hits.length, 1)

  const stored = await store.get("access-hit")
  assert.equal(stored?.facts?.accessCount, undefined)
  assert.equal(stored?.updatedAt, updatedAt)
})

test("recall with trackAccess increments access count without changing results or updatedAt", async () => {
  const { store, client } = await setup()

  const firstHits = await client.recall({
    scope,
    text: "访问计数",
    now,
    limit: 5,
    trackAccess: true,
  })
  assert.deepEqual(firstHits.map((hit) => hit.record.id), ["access-hit"])

  const first = await store.get("access-hit")
  assert.equal(first?.facts?.accessCount, 1)
  assert.equal(first?.updatedAt, updatedAt)

  const secondHits = await client.recall({
    scope,
    text: "访问计数",
    now,
    limit: 5,
    trackAccess: true,
  })
  assert.deepEqual(
    secondHits.map((hit) => ({ id: hit.record.id, score: hit.score })),
    firstHits.map((hit) => ({ id: hit.record.id, score: hit.score })),
  )

  const second = await store.get("access-hit")
  assert.equal(second?.facts?.accessCount, 2)
  assert.equal(second?.updatedAt, updatedAt)
})
