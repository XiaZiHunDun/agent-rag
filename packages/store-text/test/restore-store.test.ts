import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, test } from "node:test"
import {
  createMemoryRecord,
  type MemoryRecord,
  type MemoryScopeRef,
  type TextMemoryStore,
} from "@agent-rag/core"
import { InMemoryTextStore } from "../src/in-memory-text-store.ts"
import { JsonTextStore } from "../src/json-text-store.ts"
import { SqliteTextStore } from "../src/sqlite-text-store.ts"

const scope: MemoryScopeRef = { scope: "project", ownerId: "user-1", projectId: "proj-1" }
const otherScope: MemoryScopeRef = { scope: "project", ownerId: "user-1", projectId: "proj-2" }

const expiredAt = "2025-01-01T00:00:00.000Z"
const freshAt = "2026-12-01T00:00:00.000Z"
const markNow = "2026-12-21T00:00:00.000Z"
const restoreNow = "2026-12-22T00:00:00.000Z"

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "agent-rag-restore-"))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

function record(id: string, updatedAt: string, s: MemoryScopeRef = scope): MemoryRecord {
  return createMemoryRecord({
    id,
    scope: s.scope,
    ownerId: s.ownerId,
    ...(s.projectId === undefined ? {} : { projectId: s.projectId }),
    kind: "note",
    title: `恢复 ${id}`,
    text: `恢复策略 ${id}`,
    source: { kind: "manual", ref: `test:${id}` },
    updatedAt,
  })
}

interface StoreContext {
  readonly reopen?: () => Promise<TextMemoryStore>
}

async function forEachStore(
  run: (store: TextMemoryStore, context: StoreContext) => Promise<void>,
): Promise<void> {
  await run(new InMemoryTextStore(), {})

  const jsonFile = join(dir, "memory.json")
  const jsonStore = await JsonTextStore.open(jsonFile)
  await run(jsonStore, {
    reopen: () => JsonTextStore.open(jsonFile),
  })

  const sqliteFile = join(dir, "memory.sqlite")
  const sqliteStores: SqliteTextStore[] = []
  const sqliteStore = await SqliteTextStore.open(sqliteFile)
  sqliteStores.push(sqliteStore)
  try {
    await run(sqliteStore, {
      reopen: async () => {
        const reopened = await SqliteTextStore.open(sqliteFile)
        sqliteStores.push(reopened)
        return reopened
      },
    })
  } finally {
    for (const store of sqliteStores.reverse()) store.close()
  }
}

test("listForgotten 列出可恢复记录并支持 scope 与 limit", async () => {
  await forEachStore(async (store) => {
    assert.equal(typeof store.listForgotten, "function")
    assert.equal(typeof store.restore, "function")
    await store.upsertMany([
      record("old", expiredAt),
      record("other", expiredAt, otherScope),
      record("fresh", freshAt),
    ])
    await store.markExpired({ now: markNow, ttlDays: 180 })

    const scoped = await store.listForgotten!(scope, 10)
    assert.deepEqual(scoped.map((item) => item.id), ["old"])
    assert.equal(scoped[0]?.title, "恢复 old")
    assert.equal(scoped[0]?.reason, "expired")

    const all = await store.listForgotten!()
    assert.deepEqual(all.map((item) => item.id), ["old", "other"])
    assert.deepEqual(
      (await store.listForgotten!(undefined, 1)).map((item) => item.id),
      ["old"],
    )
  })
})

test("restore 恢复后可召回、未知 id 跳过并持久化", async () => {
  await forEachStore(async (store, context) => {
    await store.upsertMany([
      record("old", expiredAt),
      record("other", expiredAt, otherScope),
      record("fresh", freshAt),
    ])
    await store.markExpired({ now: markNow, ttlDays: 180 })

    const restored = await store.restore!(["old", "missing"], restoreNow)
    assert.deepEqual(restored, ["old"])

    const restoredRecord = await store.get("old")
    assert.notEqual(restoredRecord?.status, "superseded")
    assert.equal(restoredRecord?.updatedAt, restoreNow)

    const hits = await store.search({ scope, text: "恢复", now: restoreNow, limit: 10 })
    assert.deepEqual(
      hits.map((hit) => hit.record.id),
      ["old", "fresh"],
    )

    assert.deepEqual(await store.restore!(["missing"], restoreNow), [])
    assert.deepEqual(
      (await store.listForgotten!()).map((item) => item.id),
      ["other"],
    )

    if (context.reopen !== undefined) {
      const reopened = await context.reopen()
      const persisted = await reopened.get("old")
      assert.notEqual(persisted?.status, "superseded")
      assert.equal(persisted?.updatedAt, restoreNow)
      assert.ok(
        (await reopened.search({ scope, text: "恢复", now: restoreNow, limit: 10 })).some(
          (hit) => hit.record.id === "old",
        ),
      )
      assert.deepEqual(
        (await reopened.listForgotten!()).map((item) => item.id),
        ["other"],
      )
    }
  })
})
