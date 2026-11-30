import assert from "node:assert/strict"
import { test } from "node:test"
import {
  createMemoryRecord,
  retireSupersededRecords,
  type MemoryRecord,
} from "../src/index.ts"

const createdAt = "2026-01-01T00:00:00.000Z"

class MemoryStore {
  private readonly records = new Map<string, MemoryRecord>()

  async get(id: string): Promise<MemoryRecord | null> {
    return this.records.get(id) ?? null
  }

  async upsert(record: MemoryRecord): Promise<void> {
    this.records.set(record.id, record)
  }
}

function memory(input: {
  readonly id: string
  readonly text: string
  readonly validFrom?: string
  readonly validTo?: string
  readonly supersedes?: readonly string[]
}): MemoryRecord {
  return createMemoryRecord({
    id: input.id,
    scope: "project",
    ownerId: "user-1",
    projectId: "proj-1",
    kind: "convention",
    title: "测试框架",
    text: input.text,
    source: { kind: "manual", ref: input.text },
    validFrom: input.validFrom,
    validTo: input.validTo,
    supersedes: input.supersedes,
    createdAt,
    updatedAt: createdAt,
  })
}

test("retires a previous +08:00 validFrom that precedes a later Z validTo by instant", async () => {
  const store = new MemoryStore()
  const previous = memory({
    id: "previous",
    text: "测试框架使用 Jest",
    // 2026-06-01T04:00:00Z, but sorts after the replacement's validTo as a string.
    validFrom: "2026-06-01T12:00:00+08:00",
  })
  await store.upsert(previous)

  const replacement = memory({
    id: "replacement",
    text: "测试框架使用 Vitest",
    validFrom: "2026-06-01T05:00:00Z",
    supersedes: [previous.id],
  })

  const retired = await retireSupersededRecords(store, replacement)

  assert.deepEqual(retired, [previous.id])
  assert.equal((await store.get(previous.id))?.validTo, "2026-06-01T05:00:00Z")
})

test("retires a previous Z validTo that is later than a +08:00 validTo by instant", async () => {
  const store = new MemoryStore()
  const previous = memory({
    id: "previous",
    text: "测试框架使用 Jest",
    validFrom: "2026-06-01T00:00:00Z",
    // 2026-06-01T05:00:00Z, but sorts before the replacement's validTo as a string.
    validTo: "2026-06-01T05:00:00Z",
  })
  await store.upsert(previous)

  const replacement = memory({
    id: "replacement",
    text: "测试框架使用 Vitest",
    // 2026-06-01T04:00:00Z.
    validFrom: "2026-06-01T12:00:00+08:00",
    supersedes: [previous.id],
  })

  const retired = await retireSupersededRecords(store, replacement)

  assert.deepEqual(retired, [previous.id])
  assert.equal((await store.get(previous.id))?.validTo, "2026-06-01T12:00:00+08:00")
})

test("skips a previous record whose validTo is genuinely earlier by instant", async () => {
  const store = new MemoryStore()
  const previous = memory({
    id: "previous",
    text: "测试框架使用 Jest",
    validFrom: "2026-06-01T00:00:00Z",
    // 2026-06-01T03:00:00Z, already retired before the replacement's validTo.
    validTo: "2026-06-01T11:00:00+08:00",
  })
  await store.upsert(previous)

  const replacement = memory({
    id: "replacement",
    text: "测试框架使用 Vitest",
    validFrom: "2026-06-01T04:00:00Z",
    supersedes: [previous.id],
  })

  const retired = await retireSupersededRecords(store, replacement)

  assert.deepEqual(retired, [])
  assert.equal((await store.get(previous.id))?.validTo, "2026-06-01T11:00:00+08:00")
})

test("skips a previous record that was never valid before the replacement", async () => {
  const store = new MemoryStore()
  const previous = memory({
    id: "previous",
    text: "测试框架使用 Jest",
    validFrom: "2026-06-01T06:00:00Z",
  })
  await store.upsert(previous)

  const replacement = memory({
    id: "replacement",
    text: "测试框架使用 Vitest",
    validFrom: "2026-06-01T04:00:00Z",
    supersedes: [previous.id],
  })

  const retired = await retireSupersededRecords(store, replacement)

  assert.deepEqual(retired, [])
  assert.equal((await store.get(previous.id))?.validTo, undefined)
})
