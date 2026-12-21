import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { PGlite } from "@electric-sql/pglite"
import {
  createMemoryRecord,
  type MemoryRecord,
  type TextMemoryStore,
} from "@agent-rag/core"
import {
  InMemoryTextStore,
  JsonTextStore,
  PostgresTextStore,
  SqliteTextStore,
} from "../src/index.ts"

const scope = { scope: "project" as const, ownerId: "user-1", projectId: "proj-1" }
const now = "2026-12-21T00:00:00.000Z"

function record(id: string, updatedAt: string): MemoryRecord {
  return createMemoryRecord({
    id,
    ...scope,
    kind: "note",
    title: `缓存 ${id}`,
    text: `缓存策略 ${id}`,
    source: { kind: "manual", ref: `test:${id}` },
    updatedAt,
  })
}

interface StoreContext {
  reopen?: () => Promise<TextMemoryStore>
}

async function forEachStore(
  run: (store: TextMemoryStore, context: StoreContext) => Promise<void>,
): Promise<void> {
  await run(new InMemoryTextStore(), {})

  const jsonDir = mkdtempSync(join(tmpdir(), "agent-rag-forget-json-"))
  const jsonFile = join(jsonDir, "memory.json")
  try {
    const jsonStore = await JsonTextStore.open(jsonFile)
    await run(jsonStore, { reopen: () => JsonTextStore.open(jsonFile) })
  } finally {
    rmSync(jsonDir, { recursive: true, force: true })
  }

  const sqliteDir = mkdtempSync(join(tmpdir(), "agent-rag-forget-sqlite-"))
  const sqliteFile = join(sqliteDir, "memory.sqlite")
  try {
    const sqliteStore = await SqliteTextStore.open(sqliteFile)
    try {
      await run(sqliteStore, {})
    } finally {
      sqliteStore.close()
    }
  } finally {
    rmSync(sqliteDir, { recursive: true, force: true })
  }

  const db = new PGlite()
  const pgStore = await PostgresTextStore.open(db)
  try {
    await run(pgStore, {})
  } finally {
    await db.close()
  }
}

test("未过期事实在默认 TTL 内可见，且 ttlDays 可配置", async () => {
  await forEachStore(async (store) => {
    await store.upsert(record("fresh", "2026-12-01T00:00:00.000Z"))
    const hits = await store.search({ scope, text: "缓存", now, limit: 10 })
    assert.deepEqual(
      hits.map((hit) => hit.record.id),
      ["fresh"],
    )

    const strict = await store.search({ scope, text: "缓存", now, ttlDays: 5, limit: 10 })
    assert.equal(strict.length, 0)
  })
})

test("过期事实默认读取不可见，且默认读取不写库", async () => {
  await forEachStore(async (store) => {
    await store.upsert(record("old", "2026-01-01T00:00:00.000Z"))
    const hits = await store.search({ scope, text: "缓存", now, limit: 10 })
    assert.equal(hits.length, 0)
    assert.notEqual((await store.get("old"))?.status, "superseded")

    const relaxed = await store.search({
      scope,
      text: "缓存",
      now,
      ttlDays: 400,
      limit: 10,
    })
    assert.deepEqual(
      relaxed.map((hit) => hit.record.id),
      ["old"],
    )
  })
})

test("markExpired 显式将命中项 status 置为 superseded 并落库", async () => {
  await forEachStore(async (store, context) => {
    await store.upsertMany([
      record("old", "2026-01-01T00:00:00.000Z"),
      record("fresh", "2026-12-01T00:00:00.000Z"),
    ])

    const marked = await store.markExpired({ now, ttlDays: 180 })
    assert.deepEqual(
      marked.map((fact) => fact.id),
      ["old"],
    )
    assert.equal((await store.get("old"))?.status, "superseded")
    assert.notEqual((await store.get("fresh"))?.status, "superseded")
    assert.equal(
      (await store.listAll()).find((item) => item.id === "old")?.status,
      "superseded",
    )

    if (context.reopen !== undefined) {
      const reopened = await context.reopen()
      assert.equal((await reopened.get("old"))?.status, "superseded")
      assert.notEqual((await reopened.get("fresh"))?.status, "superseded")
    }
  })
})
