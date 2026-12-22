import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, test } from "node:test"
import { createMemoryRecord, type MemoryRecord } from "@agent-rag/core"
import { SqliteTextStore } from "../src/sqlite-text-store.ts"

const userScope = { scope: "user" as const, ownerId: "user-1" }
const p1 = { scope: "project" as const, ownerId: "user-1", projectId: "proj-1" }
const p2 = { scope: "project" as const, ownerId: "user-1", projectId: "proj-2" }

let dir: string
let file: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "agent-rag-sqlite-"))
  file = join(dir, "memory.sqlite")
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

function record(
  scope: typeof userScope | typeof p1,
  overrides: {
    id?: string
    title: string
    text: string
    kind?: MemoryRecord["kind"]
    client?: string
    tags?: readonly string[]
    facts?: MemoryRecord["facts"]
    sensitivity?: MemoryRecord["sensitivity"]
    confidence?: number
    status?: MemoryRecord["status"]
    validTo?: string
    updatedAt?: string
  },
): MemoryRecord {
  return createMemoryRecord({
    ...(overrides.id === undefined ? {} : { id: overrides.id }),
    scope: scope.scope,
    ownerId: scope.ownerId,
    ...("projectId" in scope ? { projectId: scope.projectId } : {}),
    kind: overrides.kind ?? "note",
    title: overrides.title,
    text: overrides.text,
    ...(overrides.status === undefined ? {} : { status: overrides.status }),
    source: {
      kind: "manual",
      ref: `test:${overrides.title}`,
      ...(overrides.client === undefined ? {} : { client: overrides.client }),
    },
    ...(overrides.tags === undefined ? {} : { tags: overrides.tags }),
    ...(overrides.facts === undefined ? {} : { facts: overrides.facts }),
    ...(overrides.sensitivity === undefined ? {} : { sensitivity: overrides.sensitivity }),
    ...(overrides.confidence === undefined ? {} : { confidence: overrides.confidence }),
    ...(overrides.validTo === undefined ? {} : { validTo: overrides.validTo }),
    ...(overrides.updatedAt === undefined ? {} : { updatedAt: overrides.updatedAt }),
  })
}

test("retrieves Chinese text inside the requested project only", async () => {
  const store = await SqliteTextStore.open(file)
  try {
    await store.upsertMany([
      record(p1, { title: "端口配置来源", text: "端口来自 PORT 环境变量，默认 3000。", tags: ["config"] }),
      record(p1, { title: "构建命令", text: "使用 pnpm test 运行测试。" }),
      record(p2, { title: "端口配置", text: "另一个项目使用 8080 端口。" }),
    ])

    const hits = await store.search({ scope: p1, text: "端口", limit: 5 })
    assert.equal(hits.length, 1)
    assert.equal(hits[0]?.record.title, "端口配置来源")
    assert.ok((hits[0]?.score ?? 0) > 0)

    const other = await store.search({ scope: p2, text: "端口", limit: 5 })
    assert.equal(other.length, 1)
    assert.equal(other[0]?.record.title, "端口配置")
  } finally {
    store.close()
  }
})

test("ranks the adjacent phrase above scattered single characters", async () => {
  const store = await SqliteTextStore.open(file)
  try {
    await store.upsertMany([
      record(p1, { title: "发布分支", text: "固定使用 release 分支。" }),
      record(p1, { title: "发版检查", text: "发布前检查，分支固定为 release。" }),
    ])

    const hits = await store.search({ scope: p1, text: "发布分支", limit: 5 })
    assert.deepEqual(
      hits.map((hit) => hit.record.title),
      ["发布分支", "发版检查"],
    )
  } finally {
    store.close()
  }
})

test("retrieves fact values but skips null", async () => {
  const store = await SqliteTextStore.open(file)
  try {
    await store.upsert(
      record(p1, {
        title: "任务状态",
        text: "普通说明。",
        facts: { status: "completed", retries: 3, cacheHit: true, note: "已完成端口迁移", ignored: null },
      }),
    )
    for (const query of ["completed", "3", "true", "已完成"]) {
      const hits = await store.search({ scope: p1, text: query, limit: 5 })
      assert.equal(hits.length, 1, `expected a hit for fact value ${query}`)
    }
    assert.equal((await store.search({ scope: p1, text: "ignored", limit: 5 })).length, 0)
  } finally {
    store.close()
  }
})

test("applies kind, tag, confidence, expiry and sensitivity filters", async () => {
  const store = await SqliteTextStore.open(file)
  try {
    await store.upsertMany([
      record(p1, { title: "部署决策", text: "部署到 A 区。", kind: "decision", tags: ["deploy"], confidence: 0.9 }),
      record(p1, { title: "过期决策", text: "部署到 B 区。", kind: "decision", validTo: "2020-01-01T00:00:00Z" }),
      record(p1, { title: "密钥备注", text: "部署密钥是 sk-test。", sensitivity: "secret" }),
      record(p1, { title: "低置信笔记", text: "部署可能用 C 区。", confidence: 0.2 }),
    ])

    const decisions = await store.search({ scope: p1, text: "部署", kinds: ["decision"], limit: 10 })
    assert.deepEqual(decisions.map((hit) => hit.record.title), ["部署决策"])

    const tagged = await store.search({ scope: p1, text: "部署", tags: ["deploy"], limit: 10 })
    assert.deepEqual(tagged.map((hit) => hit.record.title), ["部署决策"])

    const confident = await store.search({ scope: p1, text: "部署", minConfidence: 0.5, limit: 10 })
    assert.ok(confident.every((hit) => hit.record.confidence >= 0.5))

    const withExpired = await store.search({ scope: p1, text: "部署", includeExpired: true, limit: 10 })
    assert.ok(withExpired.some((hit) => hit.record.title === "过期决策"))

    const withSecret = await store.search({ scope: p1, text: "部署", includeSensitive: true, limit: 10 })
    assert.ok(withSecret.some((hit) => hit.record.title === "密钥备注"))
    const withoutSecret = await store.search({ scope: p1, text: "部署", limit: 10 })
    assert.ok(!withoutSecret.some((hit) => hit.record.title === "密钥备注"))
  } finally {
    store.close()
  }
})

test("empty query returns recent records in scope", async () => {
  const store = await SqliteTextStore.open(file)
  try {
    await store.upsertMany([
      record(p1, { title: "旧记录", text: "x", updatedAt: "2026-10-01T00:00:00Z" }),
      record(p1, { title: "新记录", text: "y", updatedAt: "2026-11-01T00:00:00Z" }),
    ])
    const hits = await store.search({
      scope: p1,
      text: "",
      now: "2026-11-15T00:00:00Z",
      limit: 10,
    })
    assert.deepEqual(hits.map((hit) => hit.record.title), ["新记录", "旧记录"])
  } finally {
    store.close()
  }
})

test("upserting the same id replaces indexed content", async () => {
  const store = await SqliteTextStore.open(file)
  try {
    await store.upsert(record(p1, { id: "mem-1", title: "端口", text: "端口是 3000。" }))
    await store.upsert(
      record(p1, { id: "mem-1", title: "端口", text: "端口改为 8080。", updatedAt: "2026-11-17T00:00:00Z" }),
    )
    assert.equal((await store.search({ scope: p1, text: "3000", limit: 10 })).length, 0)
    assert.equal((await store.search({ scope: p1, text: "8080", limit: 10 })).length, 1)
    assert.equal((await store.stats()).total, 1)
  } finally {
    store.close()
  }
})

test("delete and deleteScope remove records and index entries", async () => {
  const store = await SqliteTextStore.open(file)
  try {
    await store.upsertMany([
      record(p1, { id: "a", title: "A", text: "alpha" }),
      record(p1, { id: "b", title: "B", text: "beta" }),
      record(p2, { id: "c", title: "C", text: "gamma" }),
    ])
    await store.delete("a")
    assert.equal(await store.get("a"), null)
    assert.equal((await store.get("b"))?.id, "b")
    assert.equal((await store.search({ scope: p1, text: "alpha", limit: 10 })).length, 0)

    assert.equal(await store.deleteScope(p1), 1)
    assert.equal((await store.stats()).total, 1)
    assert.equal((await store.search({ scope: p2, text: "gamma", limit: 10 })).length, 1)
  } finally {
    store.close()
  }
})

test("stats and listAll cover every scope", async () => {
  const store = await SqliteTextStore.open(file)
  try {
    await store.upsertMany([
      record(userScope, { id: "u", title: "U", text: "u", kind: "preference", client: "wfxm", sensitivity: "secret" }),
      record(p1, { id: "p", title: "P", text: "p", kind: "note", client: "wfxm" }),
      record(p1, { id: "q", title: "Q", text: "q", kind: "decision" }),
    ])
    const stats = await store.stats()
    assert.equal(stats.total, 3)
    assert.deepEqual(Object.values(stats.byScope).sort(), [1, 2])
    assert.deepEqual(stats.byKind, { preference: 1, note: 1, decision: 1 })
    assert.deepEqual(stats.bySource, { wfxm: 2, unknown: 1 })

    const all = await store.listAll()
    assert.deepEqual(all.map((item) => item.id), ["p", "q", "u"])
    assert.equal(all.find((item) => item.id === "u")?.sensitivity, "secret")
  } finally {
    store.close()
  }
})

test("tags filter runs before limit and multi-term queries use OR", async () => {
  const store = await SqliteTextStore.open(file)
  try {
    await store.upsertMany(
      Array.from({ length: 10 }, (_, index) =>
        record(p1, {
          id: `r${index}`,
          title: `公共记录 ${index}`,
          text: "common text for every row",
          tags: index === 0 ? ["target"] : ["other"],
          updatedAt: `2026-10-${String(index + 1).padStart(2, "0")}T00:00:00Z`,
        }),
      ),
    )
    const tagged = await store.search({
      scope: p1,
      text: "common",
      tags: ["target"],
      now: "2026-11-15T00:00:00Z",
      limit: 2,
    })
    assert.deepEqual(tagged.map((hit) => hit.record.title), ["公共记录 0"])

    await store.upsertMany([
      record(p1, { id: "both", title: "两条都有", text: "alpha beta" }),
      record(p1, { id: "one", title: "只有一条", text: "alpha only" }),
      record(p1, { id: "none", title: "都不含", text: "gamma" }),
    ])
    const hits = await store.search({ scope: p1, text: "alpha beta", limit: 10 })
    const titles = hits.map((hit) => hit.record.title)
    assert.ok(titles.includes("两条都有"))
    assert.ok(titles.includes("只有一条"))
    assert.ok(!titles.includes("都不含"))
  } finally {
    store.close()
  }
})

test("reopening the file keeps records and the FTS index", async () => {
  const first = await SqliteTextStore.open(file)
  await first.upsert(record(p1, { id: "keep", title: "持久化", text: "重启后仍可检索。" }))
  first.close()

  const second = await SqliteTextStore.open(file)
  try {
    assert.equal((await second.get("keep"))?.title, "持久化")
    assert.equal((await second.search({ scope: p1, text: "检索", limit: 5 })).length, 1)
  } finally {
    second.close()
  }
})

test("persists candidate status while ordinary records stay confirmed", async () => {
  const store = await SqliteTextStore.open(file)
  try {
    await store.upsert(
      record(userScope, { id: "cand", title: "候选", text: "候选内容", status: "candidate" }),
    )
    await store.upsert(record(userScope, { id: "plain", title: "普通", text: "普通内容" }))
    assert.equal((await store.get("cand"))?.status, "candidate")
    assert.notEqual((await store.get("plain"))?.status, "candidate")
  } finally {
    store.close()
  }
})

test("touchAccess increments facts.accessCount without changing updatedAt", async () => {
  const store = await SqliteTextStore.open(file)
  try {
    await store.upsert(
      record(p1, {
        id: "hit",
        title: "命中",
        text: "被访问的记录",
        facts: { kept: "yes" },
        updatedAt: "2026-11-01T00:00:00Z",
      }),
    )

    await store.touchAccess(["hit", "missing"])
    const first = await store.get("hit")
    assert.equal(first?.facts?.accessCount, 1)
    assert.equal(first?.facts?.["kept"], "yes")
    assert.equal(first?.updatedAt, "2026-11-01T00:00:00Z")

    await store.touchAccess(["hit"])
    const second = await store.get("hit")
    assert.equal(second?.facts?.accessCount, 2)
    assert.equal(second?.updatedAt, "2026-11-01T00:00:00Z")

    await store.touchAccess(["missing"])
  } finally {
    store.close()
  }

  const reopened = await SqliteTextStore.open(file)
  try {
    const persisted = await reopened.get("hit")
    assert.equal(persisted?.facts?.accessCount, 2)
    assert.equal(persisted?.updatedAt, "2026-11-01T00:00:00Z")
  } finally {
    reopened.close()
  }
})
