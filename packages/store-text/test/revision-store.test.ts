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
const expiredAt = "2020-01-01T00:00:00.000Z"
const markNow = "2030-01-01T00:00:00.000Z"

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "agent-rag-revision-"))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

function record(id: string, updatedAt?: string): MemoryRecord {
  return createMemoryRecord({
    id,
    ...scope,
    kind: "note",
    title: `版本 ${id}`,
    text: `内容 ${id}`,
    source: { kind: "manual", ref: `test:${id}` },
    ...(updatedAt === undefined ? {} : { updatedAt }),
  })
}

interface StoreContext {
  readonly reopen?: () => Promise<TextMemoryStore>
}

function assertConfirmed(status: MemoryRecord["status"]): void {
  assert.ok(status === undefined || status === "confirmed")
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

test("三次修订形成从旧到新的版本链", async () => {
  await forEachStore(async (store, context) => {
    await store.upsert(record("v1"))

    const v2 = await store.revise!("v1", { title: "版本 v2", text: "内容 v2" })
    assert.ok(v2)
    const v3 = await store.revise!(v2.id, { title: "版本 v3", text: "内容 v3" })
    assert.ok(v3)
    const v4 = await store.revise!(v3.id, { title: "版本 v4", text: "内容 v4" })
    assert.ok(v4)

    assert.equal(v2.prevId, "v1")
    assert.deepEqual(v2.supersedes, ["v1"])
    assert.equal(v3.prevId, v2.id)
    assert.deepEqual(v3.supersedes, [v2.id])
    assert.equal(v4.prevId, v3.id)
    assert.deepEqual(v4.supersedes, [v3.id])

    const chain = await store.history!(v4.id)
    assert.deepEqual(
      chain.map((item) => item.id),
      ["v1", v2.id, v3.id, v4.id],
    )
    assert.deepEqual(
      chain.map((item) => item.title),
      ["版本 v1", "版本 v2", "版本 v3", "版本 v4"],
    )
    assert.deepEqual(
      chain.slice(0, 3).map((item) => item.status),
      ["superseded", "superseded", "superseded"],
    )
    assertConfirmed(chain[3]?.status)
    assert.equal(chain[0]?.reason, `revised:${v2.id}`)
    assert.equal(chain[1]?.reason, `revised:${v3.id}`)
    assert.equal(chain[2]?.reason, `revised:${v4.id}`)
    assert.equal(chain[3]?.reason, undefined)
    assert.equal(v4.text, "内容 v4")

    assert.equal((await store.get("v1"))?.status, "superseded")
    assertConfirmed((await store.get(v4.id))?.status)
    assert.equal(
      (await store.search({ scope, text: "版本 v4", limit: 10 })).some(
        (hit) => hit.record.id === v4.id,
      ),
      true,
    )
    assert.equal(
      (await store.search({ scope, text: "版本 v1", limit: 10 })).some(
        (hit) => hit.record.id === "v1",
      ),
      false,
    )

    if (context.reopen !== undefined) {
      const reopened = await context.reopen()
      const persisted = await reopened.history!(v4.id)
      assert.deepEqual(
        persisted.map((item) => item.id),
        ["v1", v2.id, v3.id, v4.id],
      )
      assert.equal(persisted[0]?.reason, `revised:${v2.id}`)
      assert.equal(persisted[1]?.prevId, "v1")
      assert.deepEqual(persisted[2]?.supersedes, [v2.id])
      assertConfirmed(persisted[3]?.status)
    }
  })
})

test("未知 id 不产生版本记录", async () => {
  await forEachStore(async (store) => {
    const before = await store.listAll()
    assert.deepEqual(await store.history!("missing"), [])
    assert.equal(await store.revise!("missing", { title: "无效修订" }), null)
    assert.deepEqual(await store.listAll(), before)
    assert.equal(await store.get("missing"), null)
  })
})

test("恢复后可读链且修订旧版不可被恢复", async () => {
  await forEachStore(async (store, context) => {
    await store.upsert(record("expired-old", expiredAt))
    await store.markExpired({ now: markNow, ttlDays: 180 })

    await store.upsert(record("root"))
    const v2 = await store.revise!("root", { title: "版本 root 2" })
    assert.ok(v2)
    const v3 = await store.revise!(v2.id, { text: "内容 root 3" })
    assert.ok(v3)

    assert.deepEqual(await store.restore!(["expired-old"]), ["expired-old"])
    assert.deepEqual(await store.restore!(["root", v2.id]), [])

    const chain = await store.history!(v3.id)
    assert.deepEqual(
      chain.map((item) => item.id),
      ["root", v2.id, v3.id],
    )
    assert.deepEqual(
      chain.slice(0, 2).map((item) => item.status),
      ["superseded", "superseded"],
    )
    assertConfirmed(chain[2]?.status)
    assert.equal(chain[0]?.reason, `revised:${v2.id}`)
    assert.equal(chain[1]?.prevId, "root")

    if (context.reopen !== undefined) {
      const reopened = await context.reopen()
      const persisted = await reopened.history!(v3.id)
      assert.deepEqual(
        persisted.map((item) => item.id),
        ["root", v2.id, v3.id],
      )
      assert.equal(persisted[0]?.status, "superseded")
      assert.equal(persisted[0]?.reason, `revised:${v2.id}`)
      assert.equal(persisted[1]?.prevId, "root")
      assertConfirmed((await reopened.get("expired-old"))?.status)
    }
  })
})
