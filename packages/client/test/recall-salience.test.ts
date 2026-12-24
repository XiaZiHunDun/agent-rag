import assert from "node:assert/strict"
import { test } from "node:test"
import { createMemoryRecord } from "@agent-rag/core"
import { InMemoryTextStore } from "@agent-rag/store-text"
import { AgentRagClient } from "../src/index.ts"

const scope = { scope: "user" as const, ownerId: "user-1" }
const now = "2026-11-02T00:00:00Z"
const updatedAt = "2026-11-01T00:00:00Z"

async function setup(
  records: readonly { id: string; accessCount: number }[],
) {
  const store = new InMemoryTextStore()
  for (const { id } of records) {
    await store.upsert(
      createMemoryRecord({
        id,
        scope: scope.scope,
        ownerId: scope.ownerId,
        kind: "note",
        title: `记录 ${id}`,
        text: "用于验证 salience 召回排序。",
        source: { kind: "manual", ref: `test:recall-salience:${id}` },
        confidence: 0.8,
        createdAt: updatedAt,
        updatedAt,
      }),
    )
  }
  const maxAccess = Math.max(0, ...records.map((record) => record.accessCount))
  for (let round = 0; round < maxAccess; round += 1) {
    await store.touchAccess(
      records
        .filter((record) => record.accessCount > round)
        .map((record) => record.id),
    )
  }
  return { store, client: new AgentRagClient({ store }) }
}

test("recall keeps default score ordering when rankBy is omitted or score", async () => {
  const { client } = await setup([
    { id: "a-low", accessCount: 0 },
    { id: "b-high", accessCount: 50 },
  ])

  const defaultHits = await client.recall({ scope, text: "", now, limit: 5 })
  assert.deepEqual(
    defaultHits.map((hit) => hit.record.id),
    ["a-low", "b-high"],
  )

  const scoreHits = await client.recall({
    scope,
    text: "",
    now,
    limit: 5,
    rankBy: "score",
  })
  assert.deepEqual(
    scoreHits.map((hit) => hit.record.id),
    ["a-low", "b-high"],
  )
})

test("recall rankBy=salience puts higher facts.accessCount first", async () => {
  const { client } = await setup([
    { id: "a-low", accessCount: 0 },
    { id: "b-high", accessCount: 50 },
  ])

  const hits = await client.recall({
    scope,
    text: "",
    now,
    limit: 5,
    rankBy: "salience",
  })
  assert.deepEqual(
    hits.map((hit) => hit.record.id),
    ["b-high", "a-low"],
  )
})

test("recall rankBy=salience overscans candidates and trims to limit", async () => {
  const { client } = await setup([
    { id: "a-low", accessCount: 0 },
    { id: "b-mid", accessCount: 10 },
    { id: "c-high", accessCount: 50 },
  ])

  const defaultLimited = await client.recall({ scope, text: "", now, limit: 2 })
  assert.deepEqual(
    defaultLimited.map((hit) => hit.record.id),
    ["a-low", "b-mid"],
  )

  const limited = await client.recall({
    scope,
    text: "",
    now,
    limit: 2,
    rankBy: "salience",
  })
  assert.equal(limited.length, 2)
  assert.deepEqual(
    limited.map((hit) => hit.record.id),
    ["c-high", "b-mid"],
  )
})

test("recall rankBy=salience keeps relevant text matches ahead of weak tail noise", async () => {
  const store = new InMemoryTextStore()
  await store.upsert(
    createMemoryRecord({
      id: "strong-match",
      ...scope,
      kind: "preference",
      title: "Node 版本",
      text: "已升级为默认使用 Node 24 LTS 进行开发",
      source: { kind: "manual", ref: "test", client: "test" },
      confidence: 0.9,
      updatedAt: "2026-05-15T00:00:00.000Z",
    }),
  )
  await store.upsert(
    createMemoryRecord({
      id: "weak-recent",
      ...scope,
      kind: "preference",
      title: "文档习惯",
      text: "默认把会议纪要存到归档目录",
      source: { kind: "manual", ref: "test", client: "test" },
      confidence: 0.95,
      updatedAt: now,
      facts: { accessCount: 50 },
    }),
  )

  const client = new AgentRagClient({ store })
  const hits = await client.recall({
    scope,
    text: "现在默认使用哪个 Node 版本",
    now,
    limit: 1,
    rankBy: "salience",
  })
  assert.equal(hits[0]?.record.id, "strong-match")
})
