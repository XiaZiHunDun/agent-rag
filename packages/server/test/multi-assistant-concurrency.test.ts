import assert from "node:assert/strict"
import { test } from "node:test"
import {
  createMemoryRecord,
  InMemoryProjectRegistry,
  type MemoryRecord,
} from "@agent-rag/core"
import { InMemoryTextStore } from "@agent-rag/store-text"
import { AgentRagService } from "../src/service.ts"

function makeService(store: InMemoryTextStore): AgentRagService {
  return new AgentRagService({
    store,
    registry: new InMemoryProjectRegistry(),
    defaultOwnerId: "user-1",
    defaultClient: "assistant-a",
  })
}

function makeRecord(id: string): MemoryRecord {
  return createMemoryRecord({
    id,
    scope: "project",
    ownerId: "user-1",
    projectId: "proj-1",
    kind: "decision",
    title: `title ${id}`,
    text: `text ${id}`,
    source: { kind: "manual", ref: `test:${id}`, client: "assistant-a" },
  })
}

test("concurrent revise on one record yields one revision and one conflict", async () => {
  const store = new InMemoryTextStore()
  const service = makeService(store)
  const base = makeRecord("r1")
  await store.upsertMany([base])

  const results = await Promise.allSettled([
    service.revise({ ownerId: "user-1", id: "r1", patch: { text: "from assistant A" } }),
    service.revise({ ownerId: "user-1", id: "r1", patch: { text: "from assistant B" } }),
  ])
  const fulfilled = results.filter((item) => item.status === "fulfilled")
  const rejected = results.filter((item) => item.status === "rejected")
  assert.equal(fulfilled.length, 1)
  assert.equal(rejected.length, 1)
  assert.match(String((rejected[0] as PromiseRejectedResult).reason), /cannot revise superseded record/)

  const all = await store.listAll()
  const original = all.find((record) => record.id === "r1")
  assert.equal(original?.status, "superseded")
  const active = all.filter(
    (record) => record.status === undefined || record.status === "confirmed",
  )
  assert.equal(active.length, 1)
  assert.equal(active[0]?.supersedes?.[0], "r1")
})

test("concurrent imports of the same JSONL are idempotent", async () => {
  const store = new InMemoryTextStore()
  const service = makeService(store)
  const record = makeRecord("import-1")
  const jsonl = `${JSON.stringify(record)}\n`

  const [first, second] = await Promise.all([
    service.importMemoryJsonl(jsonl),
    service.importMemoryJsonl(jsonl),
  ])
  const results = [first, second].sort((a, b) => b.imported - a.imported)
  assert.deepEqual(results, [
    { imported: 1, skipped: 0, overwritten: 0 },
    { imported: 0, skipped: 1, overwritten: 0 },
  ])
  assert.equal((await store.listAll()).length, 1)
})

test("concurrent same-slot identical writes reuse one active record", async () => {
  const store = new InMemoryTextStore()
  const service = makeService(store)
  const request = {
    ownerId: "user-1",
    projectId: "proj-1",
    kind: "preference" as const,
    title: "owner.response_style",
    text: "回复简短一点",
  }
  const [a, b] = await Promise.all([
    service.remember({ ...request, client: "assistant-a" }),
    service.remember({ ...request, client: "assistant-b" }),
  ])
  assert.equal(a.id, b.id)
  assert.equal((await store.listAll()).length, 1)
})

test("concurrent same-slot different writes persist and are surfaced by O2 audit", async () => {
  const store = new InMemoryTextStore()
  const service = makeService(store)
  const request = {
    ownerId: "user-1",
    projectId: "proj-1",
    kind: "preference" as const,
    title: "owner.response_style",
  }
  await Promise.all([
    service.remember({ ...request, text: "回复简短一点", client: "assistant-a" }),
    service.remember({ ...request, text: "回复详细一点", client: "assistant-b" }),
  ])
  const all = await store.listAll()
  assert.equal(all.length, 2)
  const conflicts = await service.auditConflicts({ ownerId: "user-1" })
  assert.equal(conflicts.groups.length, 1)
  assert.equal(conflicts.groups[0]?.recordIds.length, 2)
})

test("concurrent writes from multiple assistants all persist", async () => {
  const store = new InMemoryTextStore()
  const service = makeService(store)
  const records = await Promise.all(
    Array.from({ length: 12 }, (_, index) =>
      service.remember({
        ownerId: "user-1",
        projectId: "proj-1",
        kind: "decision",
        title: `slot-${index}`,
        text: `decision ${index}`,
        client: index % 2 === 0 ? "assistant-a" : "assistant-b",
      })),
  )
  assert.equal(new Set(records.map((record) => record.id)).size, 12)
  const stored = await store.listAll()
  assert.equal(stored.length, 12)
  assert.deepEqual(
    [...new Set(stored.map((record) => record.source.client))].sort(),
    ["assistant-a", "assistant-b"],
  )
})
