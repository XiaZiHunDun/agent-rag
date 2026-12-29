import assert from "node:assert/strict"
import type { AddressInfo } from "node:net"
import { test } from "node:test"
import {
  createMemoryRecord,
  InMemoryProjectRegistry,
  type MemoryRecord,
} from "@agent-rag/core"
import { InMemoryTextStore } from "@agent-rag/store-text"
import { createHttpServer } from "../src/http-server.ts"
import { AgentRagService } from "../src/service.ts"

function makeRecord(id: string, overrides: Partial<Parameters<typeof createMemoryRecord>[0]> = {}): MemoryRecord {
  return createMemoryRecord({
    id,
    scope: "project",
    ownerId: "user-1",
    projectId: "proj-1",
    kind: "decision",
    title: `title ${id}`,
    text: `text ${id}`,
    tags: [`doc:docs/36.md#L${id === "v2" ? 20 : 10}`],
    facts: { stage: id },
    source: { kind: "manual", ref: `test:${id}` },
    confidence: 0.9,
    validFrom: "2026-12-01T00:00:00.000Z",
    ...overrides,
  })
}

async function startHttp(service: AgentRagService): Promise<{
  baseUrl: string
  close(): Promise<void>
}> {
  const server = createHttpServer({ service, ownerId: "user-1" })
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  const { port } = server.address() as AddressInfo
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

async function callJson(
  baseUrl: string,
  path: string,
  init?: RequestInit,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(`${baseUrl}${path}`, init)
  return {
    status: response.status,
    body: (await response.json()) as Record<string, unknown>,
  }
}

function postJson(body: unknown): RequestInit {
  return {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }
}

function makeService(store: InMemoryTextStore): AgentRagService {
  return new AgentRagService({
    store,
    registry: new InMemoryProjectRegistry(),
    defaultOwnerId: "user-1",
    defaultClient: "transfer-test",
  })
}

test("HTTP export/import round-trips chain fields and is idempotent", async () => {
  const sourceStore = new InMemoryTextStore()
  const v1 = makeRecord("v1", {
    status: "superseded",
    reason: "revised:v2",
    validTo: "2026-12-31T00:00:00.000Z",
  })
  const v2 = makeRecord("v2", {
    supersedes: ["v1"],
    prevId: "v1",
    validTo: "2027-01-31T00:00:00.000Z",
  })
  const user = createMemoryRecord({
    id: "u1",
    scope: "user",
    ownerId: "user-1",
    kind: "preference",
    title: "owner.response_style",
    text: "回复简短一点",
    source: { kind: "manual", ref: "test:u1" },
  })
  await sourceStore.upsertMany([v1, v2, user])
  const source = makeService(sourceStore)
  const app = await startHttp(source)
  try {
    const exported = await callJson(app.baseUrl, "/v1/export")
    assert.equal(exported.status, 200)
    assert.equal(exported.body.format, "agent-rag-memory-jsonl")
    assert.equal(exported.body.count, 3)
    const jsonl = exported.body.jsonl as string
    assert.match(exported.body.checksum as string, /^[0-9a-f]{64}$/)

    const targetStore = new InMemoryTextStore()
    const target = makeService(targetStore)
    const imported = await target.importMemoryJsonl(jsonl)
    assert.deepEqual(imported, { imported: 3, skipped: 0, overwritten: 0 })
    const importedV2 = await targetStore.get("v2")
    assert.deepEqual(importedV2?.supersedes, ["v1"])
    assert.equal(importedV2?.prevId, "v1")
    assert.equal(importedV2?.validTo, "2027-01-31T00:00:00.000Z")
    assert.deepEqual(importedV2?.tags, ["doc:docs/36.md#L20"])
    assert.deepEqual(importedV2?.facts, { stage: "v2" })
    const importedV1 = await targetStore.get("v1")
    assert.equal(importedV1?.status, "superseded")
    assert.equal(importedV1?.reason, "revised:v2")
    assert.equal(importedV1?.validTo, "2026-12-31T00:00:00.000Z")

    const again = await callJson(
      app.baseUrl,
      "/v1/import",
      postJson({ jsonl }),
    )
    assert.equal(again.status, 200)
    assert.equal(again.body.skipped, 3)
    assert.equal(again.body.imported, 0)
  } finally {
    await app.close()
  }
})

test("HTTP import rejects conflicts before writing unless force is set", async () => {
  const store = new InMemoryTextStore()
  const original = makeRecord("r1", { title: "original", text: "original text" })
  await store.upsertMany([original])
  const service = makeService(store)
  const app = await startHttp(service)
  try {
    const incoming = makeRecord("r1", { title: "incoming", text: "incoming text" })
    const jsonl = `${JSON.stringify(incoming)}\n`
    const conflict = await callJson(
      app.baseUrl,
      "/v1/import",
      postJson({ jsonl }),
    )
    assert.equal(conflict.status, 400)
    assert.match(String(conflict.body.error), /import conflict/)
    assert.equal((await store.get("r1"))?.title, "original")

    const forced = await callJson(
      app.baseUrl,
      "/v1/import",
      postJson({ jsonl, force: true }),
    )
    assert.equal(forced.status, 200)
    assert.equal(forced.body.overwritten, 1)
    assert.equal((await store.get("r1"))?.title, "incoming")

    const invalid = await callJson(
      app.baseUrl,
      "/v1/import",
      postJson({ jsonl: "{not json}\n" }),
    )
    assert.equal(invalid.status, 400)
    assert.match(String(invalid.body.error), /第 1 行/)
  } finally {
    await app.close()
  }
})

test("HTTP export supports scope filter and requires auth when configured", async () => {
  const store = new InMemoryTextStore()
  const project = makeRecord("p1")
  const user = createMemoryRecord({
    id: "u1",
    scope: "user",
    ownerId: "user-1",
    kind: "preference",
    title: "owner.response_style",
    text: "回复简短一点",
    source: { kind: "manual", ref: "test:u1" },
  })
  await store.upsertMany([project, user])
  const service = makeService(store)
  const server = createHttpServer({ service, ownerId: "user-1", token: "secret-token" })
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  const { port } = server.address() as AddressInfo
  const baseUrl = `http://127.0.0.1:${port}`
  try {
    const denied = await callJson(baseUrl, "/v1/export")
    assert.equal(denied.status, 401)
    const headers = { authorization: "Bearer secret-token" }
    const userOnly = await callJson(baseUrl, "/v1/export?scope=user", { headers })
    assert.equal(userOnly.status, 200)
    assert.equal(userOnly.body.count, 1)
    assert.match(String(userOnly.body.jsonl), /"id":"u1"/)
    assert.doesNotMatch(String(userOnly.body.jsonl), /"id":"p1"/)
    const badScope = await callJson(baseUrl, "/v1/export?scope=all", { headers })
    assert.equal(badScope.status, 400)
    const wrongMethod = await callJson(baseUrl, "/v1/export", {
      ...postJson({}),
      headers: { "content-type": "application/json", ...headers },
    })
    assert.equal(wrongMethod.status, 405)
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})
