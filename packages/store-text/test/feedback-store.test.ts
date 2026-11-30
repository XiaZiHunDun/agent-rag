import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import {
  FeedbackValidationError,
  createMemoryFeedback,
  createMemoryRecord,
  type MemoryFeedback,
  type MemoryRecord,
  type TextMemoryStore,
} from "@agent-rag/core"
import { InMemoryTextStore, JsonTextStore, SqliteTextStore } from "../src/index.ts"

interface Harness {
  readonly store: TextMemoryStore
  /** Reopen the same backing file to prove durability (JSON/SQLite only). */
  reopen?(): Promise<TextMemoryStore>
  cleanup(): Promise<void> | void
}

const factories: Record<string, () => Promise<Harness>> = {
  memory: async () => ({ store: new InMemoryTextStore(), cleanup: () => {} }),
  json: async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-rag-feedback-json-"))
    const file = join(dir, "memory.json")
    return {
      store: await JsonTextStore.open(file),
      reopen: () => JsonTextStore.open(file),
      cleanup: () => rmSync(dir, { recursive: true, force: true }),
    }
  },
  sqlite: async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-rag-feedback-sqlite-"))
    const file = join(dir, "memory.sqlite")
    const store = await SqliteTextStore.open(file)
    return {
      store,
      reopen: async () => {
        store.close()
        return SqliteTextStore.open(file)
      },
      cleanup: () => rmSync(dir, { recursive: true, force: true }),
    }
  },
}

function record(overrides: { projectId?: string } = {}): MemoryRecord {
  return createMemoryRecord({
    scope: overrides.projectId === undefined ? "user" : "project",
    ownerId: "user-1",
    ...(overrides.projectId === undefined ? {} : { projectId: overrides.projectId }),
    kind: "convention",
    title: "发布分支",
    text: "发布固定使用 release 分支",
    source: { kind: "manual", ref: "manual:user-1:seed" },
  })
}

function feedback(
  recordId: string,
  overrides: Partial<Parameters<typeof createMemoryFeedback>[0]> = {},
): MemoryFeedback {
  return createMemoryFeedback({
    ownerId: "user-1",
    recordId,
    surface: "recall",
    action: "shown",
    occurredAt: "2026-11-30T10:00:00.000Z",
    ...overrides,
  })
}

for (const [name, factory] of Object.entries(factories)) {
  test(`${name} store: feedback is idempotent, owner-scoped and cascades`, async () => {
    const harness = await factory()
    const store = harness.store
    try {
      const seeded = record()
      await store.upsert(seeded)

      const first = feedback(seeded.id)
      assert.deepEqual(await store.addFeedback([first]), { accepted: 1, duplicates: 0 })
      // A retry with the same id must not add a second row.
      assert.deepEqual(await store.addFeedback([first]), { accepted: 0, duplicates: 1 })

      const adopted = feedback(seeded.id, {
        action: "adopted",
        occurredAt: "2026-11-30T10:05:00.000Z",
      })
      const ignored = feedback(seeded.id, {
        surface: "inject",
        action: "ignored",
        occurredAt: "2026-11-30T10:06:00.000Z",
      })
      assert.deepEqual(await store.addFeedback([adopted, ignored]), {
        accepted: 2,
        duplicates: 0,
      })

      const all = await store.listFeedback({ ownerId: "user-1" })
      assert.deepEqual(
        all.map((entry) => entry.action),
        ["ignored", "adopted", "shown"],
        "newest first",
      )
      assert.deepEqual(
        (await store.listFeedback({ ownerId: "user-1", action: "adopted" })).map(
          (entry) => entry.id,
        ),
        [adopted.id],
      )
      assert.deepEqual(
        (await store.listFeedback({ ownerId: "user-1", surface: "inject" })).map(
          (entry) => entry.id,
        ),
        [ignored.id],
      )
      assert.equal(
        (await store.listFeedback({ ownerId: "user-1", since: "2026-11-30T10:05:00.000Z" }))
          .length,
        2,
      )
      assert.equal((await store.listFeedback({ ownerId: "user-1", limit: 1 })).length, 1)

      // Another owner cannot see them.
      assert.equal((await store.listFeedback({ ownerId: "user-2" })).length, 0)
      assert.deepEqual(await store.feedbackStats({ ownerId: "user-2" }), {
        total: 0,
        byAction: {},
        bySurface: {},
      })

      assert.deepEqual(await store.feedbackStats({ ownerId: "user-1" }), {
        total: 3,
        byAction: { shown: 1, adopted: 1, ignored: 1 },
        bySurface: { recall: 2, inject: 1 },
      })

      // Built by hand: createMemoryFeedback already rejects an unknown action.
      const invalid = { ...feedback(seeded.id), action: "liked" } as unknown as MemoryFeedback
      await assert.rejects(store.addFeedback([invalid]), FeedbackValidationError)

      // Deleting the record must not leave orphan feedback behind.
      await store.delete(seeded.id)
      assert.deepEqual(await store.feedbackStats({ ownerId: "user-1" }), {
        total: 0,
        byAction: {},
        bySurface: {},
      })
    } finally {
      await harness.cleanup()
    }
  })

  test(`${name} store: project-scope feedback filters by projectId`, async () => {
    const harness = await factory()
    const store = harness.store
    try {
      const first = record({ projectId: "prj-1" })
      const second = record({ projectId: "prj-2" })
      await store.upsertMany([first, second])
      await store.addFeedback([
        feedback(first.id, { projectId: "prj-1" }),
        feedback(second.id, { projectId: "prj-2", occurredAt: "2026-11-30T10:01:00.000Z" }),
      ])

      assert.deepEqual(
        (await store.listFeedback({ ownerId: "user-1", projectId: "prj-1" })).map(
          (entry) => entry.recordId,
        ),
        [first.id],
      )
      assert.deepEqual(await store.feedbackStats({ ownerId: "user-1", projectId: "prj-2" }), {
        total: 1,
        byAction: { shown: 1 },
        bySurface: { recall: 1 },
      })

      // deleteScope cascades to feedback as well.
      assert.equal(await store.deleteScope({ scope: "project", ownerId: "user-1", projectId: "prj-1" }), 1)
      assert.equal((await store.listFeedback({ ownerId: "user-1" })).length, 1)
    } finally {
      await harness.cleanup()
    }
  })
}

for (const name of ["json", "sqlite"] as const) {
  test(`${name} store: feedback survives reopen`, async () => {
    const harness = await factories[name]!()
    let store = harness.store
    try {
      const seeded = record()
      await store.upsert(seeded)
      const entry = feedback(seeded.id, {
        projectId: "prj-1",
        query: "发布分支",
        reason: "owner 采纳",
        sourceClient: "dsh-wfxm",
      })
      await store.addFeedback([entry])

      store = (await harness.reopen!()) as TextMemoryStore
      const [stored] = await store.listFeedback({ ownerId: "user-1" })
      assert.deepEqual(stored, entry)
    } finally {
      await harness.cleanup()
    }
  })
}
