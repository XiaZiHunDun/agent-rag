import assert from "node:assert/strict"
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, test } from "node:test"
import { createMemoryRecord, type MemoryRecord } from "@agent-rag/core"
import { JsonTextStore } from "../src/index.ts"

let dir: string
let file: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "agent-rag-"))
  file = join(dir, "memory.json")
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

function record(
  id: string,
  title: string,
  text: string,
  kind: MemoryRecord["kind"] = "note",
  facts?: MemoryRecord["facts"],
) {
  return createMemoryRecord({
    id,
    scope: "project",
    ownerId: "user-1",
    projectId: "proj-1",
    kind,
    title,
    text,
    ...(facts === undefined ? {} : { facts }),
    source: { kind: "manual", ref: `test:${id}` },
  })
}

function fileMode(path: string): number {
  return statSync(path).mode & 0o777
}

async function withUmask<T>(mask: number, run: () => Promise<T>): Promise<T> {
  const previous = process.umask(mask)
  try {
    return await run()
  } finally {
    process.umask(previous)
  }
}

test("creates the snapshot with owner-only permissions", async () => {
  // A permissive umask must not leak memory content to other local users.
  await withUmask(0, async () => {
    const store = await JsonTextStore.open(file)
    await store.upsert(record("a", "A", "alpha"))
  })

  assert.equal(fileMode(file), 0o600)
})

test("overwriting an existing 0644 snapshot leaves it at 0600", async () => {
  writeFileSync(file, `${JSON.stringify({ version: 1, records: [] })}\n`)
  chmodSync(file, 0o644)

  await withUmask(0, async () => {
    const store = await JsonTextStore.open(file)
    await store.upsert(record("a", "A", "alpha"))
  })

  assert.equal(fileMode(file), 0o600)
})

test("persists records and reloads the search index", async () => {
  const first = await JsonTextStore.open(file)
  await first.upsertMany([
    record("a", "端口配置", "端口来自 PORT 环境变量。"),
    record("b", "构建命令", "使用 pnpm test。"),
  ])
  assert.equal((await first.stats()).total, 2)

  const second = await JsonTextStore.open(file)
  assert.equal((await second.stats()).total, 2)
  assert.equal((await second.listAll()).length, 2)
  const hits = await second.search({
    scope: { scope: "project", ownerId: "user-1", projectId: "proj-1" },
    text: "端口",
    limit: 5,
  })
  assert.equal(hits.length, 1)
  assert.equal(hits[0]?.record.id, "a")
})

test("reloads the facts index and retrieves string, number and boolean values", async () => {
  const first = await JsonTextStore.open(file)
  await first.upsert(
    record("fact", "任务状态", "普通说明。", "note", {
      status: "completed",
      retries: 3,
      cacheHit: true,
      note: "已完成端口迁移",
      ignored: null,
    }),
  )

  const second = await JsonTextStore.open(file)
  const scope = { scope: "project" as const, ownerId: "user-1", projectId: "proj-1" }
  for (const query of ["completed", "3", "true", "已完成"]) {
    const hits = await second.search({ scope, text: query, limit: 5 })
    assert.equal(hits.length, 1, `expected a hit for fact value ${query}`)
    assert.equal(hits[0]?.record.id, "fact")
  }
  assert.equal((await second.search({ scope, text: "ignored", limit: 5 })).length, 0)
})

test("deleteScope persists the removal", async () => {
  const store = await JsonTextStore.open(file)
  await store.upsertMany([record("a", "A", "alpha"), record("b", "B", "beta")])
  const deleted = await store.deleteScope({
    scope: "project",
    ownerId: "user-1",
    projectId: "proj-1",
  })
  assert.equal(deleted, 2)

  const reopened = await JsonTextStore.open(file)
  assert.equal((await reopened.stats()).total, 0)
})

test("delete removes and persists only the target id", async () => {
  const store = await JsonTextStore.open(file)
  await store.upsertMany([
    record("a", "A", "alpha"),
    record("b", "B", "beta"),
    record("c", "C", "gamma"),
  ])

  await store.delete("a")
  assert.equal(await store.get("a"), null)
  assert.equal((await store.get("b"))?.id, "b")
  assert.equal((await store.get("c"))?.id, "c")

  const reopened = await JsonTextStore.open(file)
  assert.deepEqual(
    (await reopened.listAll()).map((item) => item.id),
    ["b", "c"],
  )
})

test("deleting an unknown id leaves the JSON file untouched", async () => {
  const store = await JsonTextStore.open(file)
  await store.upsertMany([record("a", "A", "alpha")])
  const before = readFileSync(file, "utf8")

  await store.delete("missing")
  assert.equal(readFileSync(file, "utf8"), before)
  assert.deepEqual(
    (await store.listAll()).map((item) => item.id),
    ["a"],
  )
})

test("stats count records by kind and source after reload", async () => {
  const store = await JsonTextStore.open(file)
  await store.upsertMany([
    record("a", "A", "alpha", "note"),
    record("b", "B", "beta", "decision"),
    record("c", "C", "gamma", "decision"),
  ])

  const stats = await (await JsonTextStore.open(file)).stats()
  assert.equal(stats.total, 3)
  assert.deepEqual(stats.byKind, { note: 1, decision: 2 })
  assert.deepEqual(stats.bySource, { unknown: 3 })
})

test("two instances opened on the same file keep each other's writes", async () => {
  const first = await JsonTextStore.open(file)
  const second = await JsonTextStore.open(file)

  await first.upsert(record("a", "A", "alpha"))
  await second.upsert(record("b", "B", "beta"))

  const reopened = await JsonTextStore.open(file)
  assert.deepEqual(
    (await reopened.listAll()).map((item) => item.id),
    ["a", "b"],
  )
  assert.deepEqual(
    (await second.listAll()).map((item) => item.id),
    ["a", "b"],
  )
})

test("concurrent upsert and delete do not overwrite each other", async () => {
  const seed = await JsonTextStore.open(file)
  await seed.upsertMany([record("a", "A", "alpha"), record("b", "B", "beta")])

  const first = await JsonTextStore.open(file)
  const second = await JsonTextStore.open(file)
  await Promise.all([
    first.upsert(record("c", "C", "gamma")),
    second.delete("a"),
  ])

  const reopened = await JsonTextStore.open(file)
  assert.deepEqual(
    (await reopened.listAll()).map((item) => item.id),
    ["b", "c"],
  )
  assert.equal(await reopened.get("a"), null)
})

test("removes the lock file after every write operation", async () => {
  const lockFile = `${file}.lock`
  const store = await JsonTextStore.open(file)

  await store.upsert(record("a", "A", "alpha"))
  assert.equal(existsSync(lockFile), false)

  await store.upsertMany([record("b", "B", "beta"), record("c", "C", "gamma")])
  assert.equal(existsSync(lockFile), false)

  await store.delete("b")
  assert.equal(existsSync(lockFile), false)

  assert.equal(
    await store.deleteScope({ scope: "project", ownerId: "user-1", projectId: "proj-1" }),
    2,
  )
  assert.equal(existsSync(lockFile), false)
})

test("reclaims a stale lock left by a crashed writer", async () => {
  const lockFile = `${file}.lock`
  writeFileSync(
    lockFile,
    `${JSON.stringify({
      pid: 999999,
      token: "stale-token",
      createdAt: new Date(Date.now() - 60_000).toISOString(),
    })}\n`,
  )
  const old = new Date(Date.now() - 60_000)
  utimesSync(lockFile, old, old)

  const store = await JsonTextStore.open(file, {
    lock: { retryMs: 5, timeoutMs: 2_000, staleMs: 100 },
  })
  await store.upsert(record("a", "A", "alpha"))

  assert.equal(existsSync(lockFile), false)
  assert.deepEqual(
    (await (await JsonTextStore.open(file)).listAll()).map((item) => item.id),
    ["a"],
  )
})

test("reads refresh after another process writes or deletes", async () => {
  const writer = await JsonTextStore.open(file)
  const reader = await JsonTextStore.open(file)
  const scope = { scope: "project" as const, ownerId: "user-1", projectId: "proj-1" }

  await writer.upsert(record("a", "标题", "正文"))
  assert.equal((await reader.get("a"))?.title, "标题")
  assert.equal((await reader.search({ scope, text: "正文" })).length, 1)
  assert.equal((await reader.listAll()).length, 1)
  assert.equal((await reader.stats()).total, 1)

  await writer.delete("a")
  assert.equal(await reader.get("a"), null)
  assert.equal((await reader.stats()).total, 0)
})
