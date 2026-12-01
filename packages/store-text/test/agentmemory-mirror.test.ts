import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { createMemoryRecord, type MemoryRecord } from "@agent-rag/core"
import {
  InMemoryTextStore,
  createAgentMemoryMirror,
  toAgentMemoryQuery,
  withAgentMemoryMirror,
  type AgentMemoryMirrorEvent,
} from "../src/index.ts"

const FIXED_NOW = "2026-12-01T00:00:00.000Z"

function makeRecord(id: string, overrides: Partial<Parameters<typeof createMemoryRecord>[0]> = {}): MemoryRecord {
  return createMemoryRecord({
    id,
    scope: "project",
    ownerId: "user-1",
    projectId: "proj-alpha",
    kind: "convention",
    title: "迁移规范",
    text: "只允许加列或换索引",
    source: { kind: "manual", ref: "manual:test", client: "dsh-wfxm" },
    confidence: 0.9,
    sensitivity: "normal",
    validTo: "2026-12-02T00:00:00.000Z",
    ...overrides,
  })
}

interface Call {
  readonly url: string
  readonly body: unknown
}

function governanceDeletes(calls: readonly Call[]): string[] {
  return calls
    .map((call) => call.body as {
      params?: { name?: string; arguments?: { memoryIds?: unknown } }
    })
    .filter((body) => body.params?.name === "memory_governance_delete")
    .map((body) => String(body.params?.arguments?.memoryIds ?? ""))
}

function fakeAgentMemory(calls: Call[]): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    const body = init?.body === undefined ? null : JSON.parse(String(init.body)) as unknown
    calls.push({ url, body })
    if (url.endsWith("/remember")) {
      const content = (body as { content?: string }).content ?? ""
      if (content.includes("boom")) return new Response("down", { status: 500 })
      return new Response(JSON.stringify({ memory: { id: `am-${calls.length}` } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    }
    if (url.endsWith("/mcp")) {
      const args = body as { params?: { name?: string } }
      if (args.params?.name === "memory_recall") {
        return new Response(JSON.stringify({
          result: { content: [{ type: "text", text: JSON.stringify({ results: [{ observation: { title: "迁移规范\n只允许加列或换索引" } }] }) }] },
        }), { status: 200, headers: { "content-type": "application/json" } })
      }
      return new Response(JSON.stringify({
        result: { content: [{ type: "text", text: JSON.stringify({ deleted: 1 }) }] },
      }), { status: 200, headers: { "content-type": "application/json" } })
    }
    return new Response("not found", { status: 404 })
  }) as typeof fetch
}

test("shadow mirror writes confirmed records and skips candidate/secret/expired", async () => {
  const calls: Call[] = []
  const events: AgentMemoryMirrorEvent[] = []
  const mirror = createAgentMemoryMirror({
    url: "http://am.test/agentmemory",
    token: "t",
    clock: () => FIXED_NOW,
    fetchImpl: fakeAgentMemory(calls),
    log: (event) => events.push(event),
  })
  const store = withAgentMemoryMirror(new InMemoryTextStore(), mirror)

  await store.upsert(makeRecord("r1"))
  await store.upsert(makeRecord("r2", { status: "candidate" }))
  await store.upsert(makeRecord("r3", { sensitivity: "secret" }))
  await store.upsert(makeRecord("r4", { validTo: "2026-11-30T00:00:00.000Z" }))
  await mirror.flush()

  const writes = calls.filter((call) => call.url.endsWith("/remember"))
  assert.equal(writes.length, 1)
  const body = writes[0]?.body as Record<string, unknown>
  assert.equal(body["project"], "project:user-1:proj-alpha")
  assert.equal(body["type"], "architecture")
  assert.equal(body["agentId"], "dsh-wfxm")
  assert.deepEqual(body["concepts"], ["agent-rag", "agent-rag:r1", "convention"])
  assert.equal(body["ttlDays"], 1)
  assert.equal(mirror.stats().skipped, 3)
  assert.equal(events.filter((event) => event.event === "agentmemory-upsert").length, 1)
  // Local store remains authoritative.
  assert.equal((await store.get("r1"))?.title, "迁移规范")
})

test("shadow recall returns local hits and logs the overlap", async () => {
  const calls: Call[] = []
  const events: AgentMemoryMirrorEvent[] = []
  const mirror = createAgentMemoryMirror({
    url: "http://am.test/agentmemory",
    clock: () => FIXED_NOW,
    fetchImpl: fakeAgentMemory(calls),
    log: (event) => events.push(event),
  })
  const store = withAgentMemoryMirror(new InMemoryTextStore(), mirror)
  const record = makeRecord("r1")
  await store.upsert(record)

  const hits = await store.search({
    scope: { scope: "project", ownerId: "user-1", projectId: "proj-alpha" },
    text: "迁移",
    now: FIXED_NOW,
  })
  await mirror.flush()

  assert.equal(hits.length, 1)
  assert.equal(hits[0]?.record.id, "r1")
  const shadow = events.find((event) => event.event === "agentmemory-shadow-recall")
  assert.ok(shadow)
  assert.equal(shadow["local"], 1)
  assert.equal(shadow["remote"], 1)
  assert.equal(shadow["overlap"], 1)
  assert.equal(shadow["project"], "project:user-1:proj-alpha")
})

test("expands long Chinese queries into bigrams for agentmemory", () => {
  assert.equal(toAgentMemoryQuery("日期按哪个时区算"), "日期 期按 按哪 哪个 个时 时区 区算")
  assert.equal(toAgentMemoryQuery("agentmemory 是正本吗"), "agentmemory 是正 正本 本吗")
  assert.equal(toAgentMemoryQuery("发布流程？"), "发布 布流 流程")
  assert.equal(toAgentMemoryQuery("TypeScript"), "TypeScript")
})

test("shadow recall sends the expanded query", async () => {
  const calls: Call[] = []
  const mirror = createAgentMemoryMirror({
    url: "http://am.test/agentmemory",
    clock: () => FIXED_NOW,
    fetchImpl: fakeAgentMemory(calls),
    log: () => {},
  })
  const store = withAgentMemoryMirror(new InMemoryTextStore(), mirror)
  await store.upsert(makeRecord("r1"))
  await mirror.flush()

  await store.search({
    scope: { scope: "project", ownerId: "user-1", projectId: "proj-alpha" },
    text: "日期按哪个时区算",
    now: FIXED_NOW,
  })
  await mirror.flush()

  const recall = calls
    .map((call) => call.body as { params?: { name?: string; arguments?: { query?: unknown } } })
    .find((body) => body.params?.name === "memory_recall")
  assert.equal(recall?.params?.arguments?.query, "日期 期按 按哪 哪个 个时 时区 区算")
})

test("persists the remote id mapping so deletes survive a restart", async () => {
  const calls: Call[] = []
  const events: AgentMemoryMirrorEvent[] = []
  const statePath = join(mkdtempSync(join(tmpdir(), "agent-rag-am-")), "state.json")
  const options = {
    url: "http://am.test/agentmemory",
    clock: () => FIXED_NOW,
    statePath,
    fetchImpl: fakeAgentMemory(calls),
    log: (event: AgentMemoryMirrorEvent) => events.push(event),
  }

  const first = createAgentMemoryMirror(options)
  await withAgentMemoryMirror(new InMemoryTextStore(), first).upsert(makeRecord("r1"))
  await first.flush()

  const second = createAgentMemoryMirror(options)
  await withAgentMemoryMirror(new InMemoryTextStore(), second).delete("r1")
  await second.flush()

  const governance = calls.filter((call) => {
    const body = call.body as { params?: { name?: string } }
    return body.params?.name === "memory_governance_delete"
  })
  assert.equal(governance.length, 1)
  assert.ok(events.some((event) => event.event === "agentmemory-delete"))
})

test("a second process adopts mappings written after it started", async () => {
  const calls: Call[] = []
  const statePath = join(mkdtempSync(join(tmpdir(), "agent-rag-am-")), "state.json")
  const options = {
    url: "http://am.test/agentmemory",
    clock: () => FIXED_NOW,
    statePath,
    fetchImpl: fakeAgentMemory(calls),
    log: () => {},
  }

  // Created while the state file is still empty.
  const second = createAgentMemoryMirror(options)
  const first = createAgentMemoryMirror(options)
  await first.upsert(makeRecord("r1"))
  await first.flush()

  await withAgentMemoryMirror(new InMemoryTextStore(), second).delete("r1")
  await second.flush()
  assert.deepEqual(governanceDeletes(calls), ["am-1"])
})

test("demoting or expiring a mirrored record removes the remote copy", async () => {
  const calls: Call[] = []
  const mirror = createAgentMemoryMirror({
    url: "http://am.test/agentmemory",
    clock: () => FIXED_NOW,
    fetchImpl: fakeAgentMemory(calls),
    log: () => {},
  })
  const store = withAgentMemoryMirror(new InMemoryTextStore(), mirror)

  await store.upsert(makeRecord("r1"))
  await mirror.flush()
  await store.upsert(makeRecord("r1", { sensitivity: "secret" }))
  await mirror.flush()
  assert.deepEqual(governanceDeletes(calls), ["am-1"])

  await store.upsert(makeRecord("r2"))
  await mirror.flush()
  await store.upsert(makeRecord("r2", { status: "candidate" }))
  await mirror.flush()
  assert.deepEqual(governanceDeletes(calls), ["am-1", "am-3"])
})

test("rewriting a record retires the previous remote id", async () => {
  const calls: Call[] = []
  const mirror = createAgentMemoryMirror({
    url: "http://am.test/agentmemory",
    clock: () => FIXED_NOW,
    fetchImpl: fakeAgentMemory(calls),
    log: () => {},
  })
  const store = withAgentMemoryMirror(new InMemoryTextStore(), mirror)

  await store.upsert(makeRecord("r1"))
  await mirror.flush()
  await store.upsert(makeRecord("r1", { text: "只允许加列" }))
  await mirror.flush()

  assert.equal(calls.filter((call) => call.url.endsWith("/remember")).length, 2)
  assert.deepEqual(governanceDeletes(calls), ["am-1"])
})

test("deleteScope removes only remote copies in that project", async () => {
  const calls: Call[] = []
  const events: AgentMemoryMirrorEvent[] = []
  const mirror = createAgentMemoryMirror({
    url: "http://am.test/agentmemory",
    clock: () => FIXED_NOW,
    fetchImpl: fakeAgentMemory(calls),
    log: (event) => events.push(event),
  })
  const store = withAgentMemoryMirror(new InMemoryTextStore(), mirror)

  await store.upsert(makeRecord("r1"))
  await store.upsert(makeRecord("r2", { projectId: "proj-beta" }))
  await mirror.flush()
  await store.deleteScope({ scope: "project", ownerId: "user-1", projectId: "proj-alpha" })
  await mirror.flush()

  assert.deepEqual(governanceDeletes(calls), ["am-1"])
  assert.ok(events.some((event) => event.event === "agentmemory-delete" && event["reason"] === "scope"))
  assert.equal((await store.get("r2"))?.projectId, "proj-beta")
})

test("shadow recall reads across agents and skips empty queries", async () => {
  const calls: Call[] = []
  const mirror = createAgentMemoryMirror({
    url: "http://am.test/agentmemory",
    clock: () => FIXED_NOW,
    fetchImpl: fakeAgentMemory(calls),
    log: () => {},
  })
  const store = withAgentMemoryMirror(new InMemoryTextStore(), mirror)
  await store.upsert(makeRecord("r1"))
  await mirror.flush()

  await store.search({
    scope: { scope: "project", ownerId: "user-1", projectId: "proj-alpha" },
    text: "   ",
    now: FIXED_NOW,
  })
  await mirror.flush()
  const recallCalls = () => calls
    .map((call) => call.body as { params?: { name?: string; arguments?: Record<string, unknown> } })
    .filter((body) => body.params?.name === "memory_recall")
  assert.equal(recallCalls().length, 0)

  await store.search({
    scope: { scope: "project", ownerId: "user-1", projectId: "proj-alpha" },
    text: "迁移",
    now: FIXED_NOW,
  })
  await mirror.flush()
  assert.equal(recallCalls()[0]?.params?.arguments?.["agentId"], "*")
})

test("reconcile backfills only records without a remote copy", async () => {
  const calls: Call[] = []
  const events: AgentMemoryMirrorEvent[] = []
  const statePath = join(mkdtempSync(join(tmpdir(), "agent-rag-am-")), "state.json")
  const options = {
    url: "http://am.test/agentmemory",
    clock: () => FIXED_NOW,
    statePath,
    fetchImpl: fakeAgentMemory(calls),
    log: (event: AgentMemoryMirrorEvent) => events.push(event),
  }

  const first = createAgentMemoryMirror(options)
  await first.upsert(makeRecord("r1"))
  await first.flush()

  const second = createAgentMemoryMirror(options)
  await second.reconcile([makeRecord("r1"), makeRecord("r2"), makeRecord("r3", { sensitivity: "secret" })])
  assert.equal(calls.filter((call) => call.url.endsWith("/remember")).length, 2)
  const reconcile = events.find((event) => event.event === "agentmemory-reconcile")
  assert.equal(reconcile?.["scanned"], 3)
  assert.equal(reconcile?.["mirrored"], 1)
})

test("delete removes the mapped remote id and errors never break local paths", async () => {
  const calls: Call[] = []
  const events: AgentMemoryMirrorEvent[] = []
  const mirror = createAgentMemoryMirror({
    url: "http://am.test/agentmemory",
    clock: () => FIXED_NOW,
    fetchImpl: fakeAgentMemory(calls),
    log: (event) => events.push(event),
  })
  const store = withAgentMemoryMirror(new InMemoryTextStore(), mirror)

  await store.upsert(makeRecord("r1"))
  await mirror.flush()
  await store.delete("r1")
  await mirror.flush()

  const governance = calls.find((call) => {
    const body = call.body as { params?: { name?: string } }
    return body.params?.name === "memory_governance_delete"
  })
  assert.ok(governance)

  // A remote 500 is logged, but the local write still succeeds.
  await store.upsert(makeRecord("r2", { text: "boom" }))
  await mirror.flush()
  assert.equal((await store.get("r2"))?.id, "r2")
  assert.ok(mirror.stats().errors >= 1)
  assert.ok(events.some((event) => event.event === "agentmemory-error"))
})
