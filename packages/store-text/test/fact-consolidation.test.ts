import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { createMemoryRecord, type MemoryRecord } from "@agent-rag/core"
import { InMemoryTextStore, JsonTextStore, SqliteTextStore } from "../src/index.ts"
import { factConsolidationHooks } from "../src/fact-consolidation.ts"

const scope = { scope: "project" as const, ownerId: "user-1", projectId: "proj-1" }

function record(
  id: string,
  overrides: {
    title?: string
    text?: string
    facts: Record<string, string>
    updatedAt: string
    source?: MemoryRecord["source"]
    confidence?: number
  },
): MemoryRecord {
  return createMemoryRecord({
    id,
    scope: scope.scope,
    ownerId: scope.ownerId,
    projectId: scope.projectId,
    kind: "note",
    title: overrides.title ?? "城市配置",
    text: overrides.text ?? "记录城市的配置。",
    source: overrides.source ?? { kind: "manual", ref: `test:${id}` },
    ...(overrides.confidence === undefined ? {} : { confidence: overrides.confidence }),
    facts: overrides.facts,
    updatedAt: overrides.updatedAt,
  })
}

test("resolves a conflict after writing so only the winner stays active", async () => {
  const store = new InMemoryTextStore()
  await store.upsert(
    record("old", {
      text: "旧城市。",
      facts: { city: "上海" },
      updatedAt: "2025-01-01T00:00:00.000Z",
    }),
  )
  await store.upsert(
    record("new", {
      text: "新城市。",
      facts: { city: "北京" },
      updatedAt: "2025-02-01T00:00:00.000Z",
    }),
  )

  const winner = await store.get("new")
  const loser = await store.get("old")
  assert.ok(winner)
  assert.deepEqual(winner.facts, { city: "北京" })
  assert.equal(winner.status, undefined)
  assert.ok(loser)
  assert.equal(loser.status, "superseded")
  assert.equal(loser.facts, undefined)

  const all = await store.listAll()
  assert.deepEqual(
    all.filter((item) => item.status !== "superseded").map((item) => item.id),
    ["new"],
  )
  const hits = await store.search({
    scope,
    text: "城市",
    now: "2025-02-15T00:00:00.000Z",
    limit: 10,
  })
  assert.deepEqual(hits.map((hit) => hit.record.id), ["new"])
})

test("merges duplicate active facts after writing", async () => {
  const store = new InMemoryTextStore()
  store.loadRecords([
    record("older-dup", {
      facts: { city: "上海" },
      updatedAt: "2025-01-01T00:00:00.000Z",
    }),
    record("newer-dup", {
      facts: { city: "上海" },
      updatedAt: "2025-02-01T00:00:00.000Z",
    }),
  ])

  await store.upsert(
    record("trigger", {
      title: "其他记录",
      text: "触发归并。",
      facts: { owner: "alice" },
      updatedAt: "2025-03-01T00:00:00.000Z",
    }),
  )

  const kept = await store.get("newer-dup")
  const merged = await store.get("older-dup")
  assert.ok(kept)
  assert.deepEqual(kept.facts, { city: "上海" })
  assert.equal(kept.status, undefined)
  assert.ok(merged)
  assert.equal(merged.status, "superseded")
  assert.equal(merged.facts, undefined)
  assert.ok(await store.get("trigger"))
})

test("logs consolidation errors without failing the main write", async () => {
  const store = new InMemoryTextStore()
  const originalMerge = factConsolidationHooks.merge
  const originalError = console.error
  const logged: unknown[][] = []
  factConsolidationHooks.merge = () => {
    throw new Error("merge exploded")
  }
  console.error = (...args: unknown[]) => {
    logged.push(args)
  }
  try {
    await store.upsert(
      record("written", {
        facts: { city: "上海" },
        updatedAt: "2025-02-01T00:00:00.000Z",
      }),
    )
  } finally {
    factConsolidationHooks.merge = originalMerge
    console.error = originalError
  }

  const saved = await store.get("written")
  assert.ok(saved)
  assert.deepEqual(saved.facts, { city: "上海" })
  assert.equal(logged.length, 1)
  assert.ok(String(logged[0]?.[1]).includes("merge exploded"))
})

test("conflictStrategy=prefer-confidence overrides default source authority across stores", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-rag-conflict-strategy-"))
  const manualLow = record("manual-low", {
    title: "手工低置信",
    text: "默认规则下 manual 权威更高。",
    facts: { city: "北京" },
    updatedAt: "2025-02-01T00:00:00.000Z",
    source: { kind: "manual", ref: "manual:1", client: "cli" },
    confidence: 0.3,
  })
  const autoHigh = record("auto-high", {
    title: "自动高置信",
    text: "prefer-confidence 下高置信度胜出。",
    facts: { city: "深圳" },
    updatedAt: "2025-01-01T00:00:00.000Z",
    source: { kind: "task_result", ref: "task:1", client: "cli" },
    confidence: 0.95,
  })

  try {
    const stores = [
      new InMemoryTextStore({ conflictStrategy: "prefer-confidence" }),
      await JsonTextStore.open(join(dir, "memory.json"), {
        conflictStrategy: "prefer-confidence",
      }),
      await SqliteTextStore.open(join(dir, "memory.sqlite"), {
        conflictStrategy: "prefer-confidence",
      }),
    ]
    for (const store of stores) {
      await store.upsert(manualLow)
      await store.upsert(autoHigh)
      const winner = await store.get("auto-high")
      const loser = await store.get("manual-low")
      assert.deepEqual(winner?.facts, { city: "深圳" })
      assert.notEqual(winner?.status, "superseded")
      assert.equal(loser?.status, "superseded")
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

