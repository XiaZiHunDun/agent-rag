import assert from "node:assert/strict"
import { test } from "node:test"
import { createMemoryRecord, memoryChecksum, type MemoryRecord } from "@agent-rag/core"
import { InMemoryTextStore } from "../src/index.ts"

const p1 = { scope: "project" as const, ownerId: "user-1", projectId: "proj-1" }

function record(
  id: string,
  overrides: {
    title: string
    text: string
    kind?: MemoryRecord["kind"]
    tags?: readonly string[]
    facts?: MemoryRecord["facts"]
    sensitivity?: MemoryRecord["sensitivity"]
    confidence?: number
  },
): MemoryRecord {
  return createMemoryRecord({
    id,
    scope: p1.scope,
    ownerId: p1.ownerId,
    projectId: p1.projectId,
    kind: overrides.kind ?? "note",
    title: overrides.title,
    text: overrides.text,
    source: { kind: "manual", ref: `test:${id}` },
    ...(overrides.tags === undefined ? {} : { tags: overrides.tags }),
    ...(overrides.facts === undefined ? {} : { facts: overrides.facts }),
    ...(overrides.sensitivity === undefined ? {} : { sensitivity: overrides.sensitivity }),
    ...(overrides.confidence === undefined ? {} : { confidence: overrides.confidence }),
  })
}

test("normalizes string fact values before writing", async () => {
  const store = new InMemoryTextStore()
  await store.upsert(
    record("normalized", {
      title: "归一测试",
      text: "原始说明。",
      facts: {
        birthday: "2026年12月21日",
        budget: "3,000",
        active: "是",
        enabled: "false",
        city: "上海",
        retries: "3",
        note: null,
      },
    }),
  )

  const loaded = await store.get("normalized")
  assert.ok(loaded)
  assert.deepEqual(loaded.facts, {
    birthday: "2026-12-21",
    budget: 3000,
    active: true,
    enabled: false,
    city: "上海",
    retries: 3,
    note: null,
  })
  assert.equal(
    loaded.checksum,
    memoryChecksum({
      title: loaded.title,
      text: loaded.text,
      facts: loaded.facts,
    }),
  )
})

test("does not add a second record for a duplicate normalized fact triple", async () => {
  const store = new InMemoryTextStore()
  await store.upsert(
    record("first", {
      title: "城市",
      text: "首次写入。",
      facts: { city: "上海", birthday: "2026年12月21日" },
    }),
  )
  await store.upsert(
    record("second", {
      title: "重复城市",
      text: "重复写入。",
      facts: { city: "上海", birthday: "2026-12-21" },
    }),
  )

  assert.equal((await store.listAll()).length, 1)
  assert.equal((await store.get("second")), null)
  assert.equal((await store.get("first"))?.title, "城市")

  await store.upsert(
    record("third", {
      title: "另一个城市",
      text: "不同值应当新增。",
      facts: { city: "北京" },
    }),
  )
  assert.equal((await store.listAll()).length, 2)
})

test("leaves other record fields and existing records unaffected", async () => {
  const store = new InMemoryTextStore()
  const original = record("stable", {
    title: "其他字段",
    text: "说明文本。",
    kind: "decision",
    tags: ["alpha", "beta"],
    sensitivity: "private",
    confidence: 0.75,
    facts: {
      birthday: "2026年12月21日",
      status: "completed",
      retries: 3,
      cacheHit: true,
      note: null,
    },
  })
  await store.upsert(original)

  const loaded = await store.get("stable")
  assert.ok(loaded)
  assert.equal(loaded.title, original.title)
  assert.equal(loaded.text, original.text)
  assert.equal(loaded.kind, original.kind)
  assert.deepEqual(loaded.tags, original.tags)
  assert.deepEqual(loaded.source, original.source)
  assert.equal(loaded.sensitivity, original.sensitivity)
  assert.equal(loaded.confidence, original.confidence)
  assert.equal(loaded.updatedAt, original.updatedAt)
  assert.equal(loaded.status, original.status)
  assert.deepEqual(loaded.facts, {
    birthday: "2026-12-21",
    status: "completed",
    retries: 3,
    cacheHit: true,
    note: null,
  })

  await store.upsert(
    record("duplicate", {
      title: "不应覆盖",
      text: "不应写入。",
      tags: ["gamma"],
      facts: { birthday: "2026-12-21" },
    }),
  )
  assert.equal(await store.get("duplicate"), null)
  assert.deepEqual(await store.get("stable"), loaded)
})
