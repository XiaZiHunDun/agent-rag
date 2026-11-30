import assert from "node:assert/strict"
import { afterEach, beforeEach, test } from "node:test"
import { PGlite } from "@electric-sql/pglite"
import { createMemoryFeedback, createMemoryRecord } from "@agent-rag/core"
import { PostgresTextStore } from "../src/index.ts"

let db: PGlite
let store: PostgresTextStore

beforeEach(async () => {
  db = new PGlite()
  store = await PostgresTextStore.open(db)
})

afterEach(async () => {
  await db.close()
})

test("postgres store: feedback is idempotent, owner-scoped and cascades", async () => {
  const seeded = createMemoryRecord({
    scope: "user",
    ownerId: "user-1",
    kind: "convention",
    title: "发布分支",
    text: "发布固定使用 release 分支",
    source: { kind: "manual", ref: "manual:user-1:seed" },
  })
  await store.upsert(seeded)

  const first = createMemoryFeedback({
    ownerId: "user-1",
    recordId: seeded.id,
    surface: "recall",
    action: "shown",
    occurredAt: "2026-11-30T10:00:00.000Z",
  })
  assert.deepEqual(await store.addFeedback([first]), { accepted: 1, duplicates: 0 })
  assert.deepEqual(await store.addFeedback([first]), { accepted: 0, duplicates: 1 })

  const adopted = createMemoryFeedback({
    ownerId: "user-1",
    recordId: seeded.id,
    surface: "inject",
    action: "adopted",
    occurredAt: "2026-11-30T10:05:00.000Z",
  })
  await store.addFeedback([adopted])

  assert.deepEqual(
    (await store.listFeedback({ ownerId: "user-1" })).map((entry) => entry.action),
    ["adopted", "shown"],
  )
  assert.deepEqual(
    (
      await store.listFeedback({
        ownerId: "user-1",
        since: "2026-11-30T10:01:00.000Z",
      })
    ).map((entry) => entry.id),
    [adopted.id],
  )
  assert.deepEqual(await store.feedbackStats({ ownerId: "user-1" }), {
    total: 2,
    byAction: { shown: 1, adopted: 1 },
    bySurface: { recall: 1, inject: 1 },
  })
  assert.deepEqual(await store.feedbackStats({ ownerId: "user-2" }), {
    total: 0,
    byAction: {},
    bySurface: {},
  })

  await store.delete(seeded.id)
  assert.equal((await store.feedbackStats({ ownerId: "user-1" })).total, 0)
})
