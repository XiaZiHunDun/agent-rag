import assert from "node:assert/strict"
import type { AddressInfo } from "node:net"
import { test } from "node:test"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import {
  createMemoryRecord,
  InMemoryProjectRegistry,
  type MemoryRecord,
  type MemoryScopeRef,
} from "@agent-rag/core"
import { InMemoryTextStore } from "@agent-rag/store-text"
import { createHttpServer } from "../src/http-server.ts"
import { createMcpServer } from "../src/mcp-server.ts"
import { AgentRagService } from "../src/service.ts"

const expiredAt = "2025-01-01T00:00:00.000Z"
const freshAt = "2026-12-01T00:00:00.000Z"
const markNow = "2026-12-21T00:00:00.000Z"
const restoreNow = "2026-12-22T00:00:00.000Z"

const projectScope: MemoryScopeRef = {
  scope: "project",
  ownerId: "user-1",
  projectId: "proj-1",
}
const userScope: MemoryScopeRef = { scope: "user", ownerId: "user-1" }
const otherOwnerScope: MemoryScopeRef = { scope: "user", ownerId: "user-2" }

function record(
  id: string,
  updatedAt: string,
  scope: MemoryScopeRef = projectScope,
): MemoryRecord {
  return createMemoryRecord({
    id,
    scope: scope.scope,
    ownerId: scope.ownerId,
    ...(scope.projectId === undefined ? {} : { projectId: scope.projectId }),
    kind: "note",
    title: `恢复 ${id}`,
    text: `恢复策略 ${id}`,
    source: { kind: "manual", ref: `test:${id}` },
    updatedAt,
  })
}

async function setup(): Promise<{ store: InMemoryTextStore; service: AgentRagService }> {
  const store = new InMemoryTextStore()
  await store.upsertMany([
    record("old", expiredAt, projectScope),
    record("user-old", expiredAt, userScope),
    record("other", expiredAt, otherOwnerScope),
    record("fresh", freshAt, projectScope),
  ])
  await store.markExpired({ now: markNow, ttlDays: 180 })
  const service = new AgentRagService({
    store,
    registry: new InMemoryProjectRegistry(),
    defaultOwnerId: "user-1",
    defaultClient: "restore-test",
    clock: () => restoreNow,
  })
  return { store, service }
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

function textOf(result: Awaited<ReturnType<Client["callTool"]>>): string {
  const content = result.content as readonly { type: string; text?: string }[]
  return content.map((block) => block.text ?? "").join("\n")
}

async function connectMcp(service: AgentRagService): Promise<{
  client: Client
  close(): Promise<void>
}> {
  const server = createMcpServer({
    service,
    defaultOwnerId: "user-1",
    defaultClient: "restore-test",
  })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  const client = new Client({ name: "restore-test", version: "0.0.0" })
  await client.connect(clientTransport)
  return {
    client,
    close: async () => {
      await client.close()
      await server.close()
    },
  }
}

test("service listForgotten/restore validates owner, ids and limit", async () => {
  const { service } = await setup()

  const all = await service.listForgotten({ ownerId: "user-1" })
  assert.deepEqual(
    all.map((item) => item.id),
    ["old", "user-old"],
  )
  const scoped = await service.listForgotten({
    ownerId: "user-1",
    projectId: "proj-1",
    limit: 1,
  })
  assert.deepEqual(scoped.map((item) => item.id), ["old"])
  assert.equal(scoped[0]?.title, "恢复 old")
  assert.equal(scoped[0]?.reason, "expired")

  await assert.rejects(
    () => service.listForgotten({ ownerId: "user-1", limit: 0 }),
    /limit must be an integer between 1 and 50/,
  )
  await assert.rejects(
    () => service.listForgotten({ ownerId: "user-1", limit: 51 }),
    /limit must be an integer between 1 and 50/,
  )
  await assert.rejects(
    () => service.restore({ ownerId: "user-1", ids: [] }),
    /ids must be a non-empty array/,
  )
  await assert.rejects(
    () => service.restore({ ownerId: "user-1", ids: [" "] }),
    /ids must be a non-empty array/,
  )
  await assert.rejects(
    () => service.restore({ ownerId: "user-1", ids: ["other"] }),
    /another owner/,
  )
  assert.equal((await service.get("other"))?.status, "superseded")

  const restored = await service.restore({
    ownerId: "user-1",
    projectId: "proj-1",
    ids: ["old", "missing"],
  })
  assert.deepEqual(restored, ["old"])
  assert.equal((await service.get("old"))?.status, "confirmed")
  assert.equal((await service.get("old"))?.updatedAt, restoreNow)
})

test("HTTP lists forgotten records, restores them, and rejects invalid input", async () => {
  const { service, store } = await setup()
  const app = await startHttp(service)
  try {
    const listed = await callJson(
      app.baseUrl,
      "/v1/forgotten?ownerId=user-1&projectId=proj-1&limit=10",
    )
    assert.equal(listed.status, 200)
    assert.deepEqual(listed.body, {
      forgotten: [{ id: "old", title: "恢复 old", reason: "expired" }],
    })

    assert.equal((await callJson(app.baseUrl, "/v1/forgotten?ownerId=user-2")).status, 403)
    assert.equal((await callJson(app.baseUrl, "/v1/forgotten?limit=0")).status, 400)
    assert.equal((await callJson(app.baseUrl, "/v1/forgotten?limit=51")).status, 400)
    assert.equal((await callJson(app.baseUrl, "/v1/forgotten?limit=abc")).status, 400)

    const invalidMissing = await callJson(app.baseUrl, "/v1/restore", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ownerId: "user-1" }),
    })
    assert.equal(invalidMissing.status, 400)

    const invalidEmpty = await callJson(app.baseUrl, "/v1/restore", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ownerId: "user-1", ids: [] }),
    })
    assert.equal(invalidEmpty.status, 400)

    const invalidOwner = await callJson(app.baseUrl, "/v1/restore", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ownerId: "user-1", ids: ["other"] }),
    })
    assert.equal(invalidOwner.status, 400)

    const invalidDeploymentOwner = await callJson(app.baseUrl, "/v1/restore", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ownerId: "user-2", ids: ["old"] }),
    })
    assert.equal(invalidDeploymentOwner.status, 403)

    const restored = await callJson(app.baseUrl, "/v1/restore", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ownerId: "user-1",
        projectId: "proj-1",
        ids: ["old", "missing"],
      }),
    })
    assert.equal(restored.status, 200)
    assert.deepEqual(restored.body, { restored: ["old"] })
    assert.notEqual((await store.get("old"))?.status, "superseded")
  } finally {
    await app.close()
  }
})

test("MCP lists forgotten records, restores them, and reports invalid input", async () => {
  const { service, store } = await setup()
  const mcp = await connectMcp(service)
  try {
    const listed = await mcp.client.callTool({
      name: "memory_list_forgotten",
      arguments: { projectId: "proj-1", limit: 10 },
    })
    assert.notEqual(listed.isError, true)
    assert.deepEqual(JSON.parse(textOf(listed)), {
      forgotten: [{ id: "old", title: "恢复 old", reason: "expired" }],
    })

    const invalidLimit = await mcp.client.callTool({
      name: "memory_list_forgotten",
      arguments: { limit: 51 },
    })
    assert.equal(invalidLimit.isError, true)

    const invalidEmpty = await mcp.client.callTool({
      name: "memory_restore",
      arguments: { ids: [] },
    })
    assert.equal(invalidEmpty.isError, true)

    const invalidIds = await mcp.client.callTool({
      name: "memory_restore",
      arguments: { ids: [" "] },
    })
    assert.equal(invalidIds.isError, true)

    const invalidOwner = await mcp.client.callTool({
      name: "memory_restore",
      arguments: { ids: ["other"] },
    })
    assert.equal(invalidOwner.isError, true)

    const restored = await mcp.client.callTool({
      name: "memory_restore",
      arguments: { projectId: "proj-1", ids: ["old", "missing"] },
    })
    assert.notEqual(restored.isError, true)
    assert.deepEqual(JSON.parse(textOf(restored)), { restored: ["old"] })
    assert.notEqual((await store.get("old"))?.status, "superseded")
  } finally {
    await mcp.close()
  }
})
