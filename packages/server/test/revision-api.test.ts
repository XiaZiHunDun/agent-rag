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

const projectScope: MemoryScopeRef = {
  scope: "project",
  ownerId: "user-1",
  projectId: "proj-1",
}
const otherProjectScope: MemoryScopeRef = {
  scope: "project",
  ownerId: "user-1",
  projectId: "proj-2",
}
const otherOwnerScope: MemoryScopeRef = { scope: "user", ownerId: "user-2" }

function record(id: string, scope: MemoryScopeRef = projectScope): MemoryRecord {
  return createMemoryRecord({
    id,
    scope: scope.scope,
    ownerId: scope.ownerId,
    ...(scope.projectId === undefined ? {} : { projectId: scope.projectId }),
    kind: "note",
    title: `版本 ${id}`,
    text: `内容 ${id}`,
    source: { kind: "manual", ref: `test:${id}` },
    updatedAt: "2026-12-20T00:00:00.000Z",
  })
}

async function setup(): Promise<AgentRagService> {
  const store = new InMemoryTextStore()
  await store.upsertMany([
    record("root"),
    record("other-owner", otherOwnerScope),
    record("other-project", otherProjectScope),
  ])
  return new AgentRagService({
    store,
    registry: new InMemoryProjectRegistry(),
    defaultOwnerId: "user-1",
    defaultClient: "revision-test",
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
    defaultClient: "revision-test",
  })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  const client = new Client({ name: "revision-test", version: "0.0.0" })
  await client.connect(clientTransport)
  return {
    client,
    close: async () => {
      await client.close()
      await server.close()
    },
  }
}

test("service history/revise validates ownership and returns a revision chain", async () => {
  const service = await setup()

  assert.deepEqual(await service.history({ ownerId: "user-1", id: "root" }), [
    await service.get("root"),
  ])
  assert.deepEqual(await service.history({ ownerId: "user-1", id: "missing" }), [])
  await assert.rejects(
    () => service.history({ ownerId: "user-1", id: " " }),
    /id must be a non-empty string/,
  )
  await assert.rejects(
    () => service.history({ ownerId: "user-1", id: "other-owner" }),
    /another owner/,
  )
  await assert.rejects(
    () =>
      service.history({
        ownerId: "user-1",
        projectId: "proj-2",
        id: "root",
      }),
    /does not belong to project proj-2/,
  )
  await assert.rejects(
    () => service.revise({ ownerId: "user-1", id: "root", patch: {} }),
    /patch must be a non-empty object/,
  )
  await assert.rejects(
    () =>
      service.revise({
        ownerId: "user-1",
        id: "root",
        patch: { ownerId: "user-2" } as Partial<MemoryRecord>,
      }),
    /patch field is not allowed/,
  )
  await assert.rejects(
    () => service.revise({ ownerId: "user-1", id: "missing", patch: { title: "x" } }),
    /not found/,
  )

  const v2 = await service.revise({
    ownerId: "user-1",
    projectId: "proj-1",
    id: "root",
    patch: { title: "版本 root 2", text: "内容 root 2" },
  })
  assert.equal(v2.prevId, "root")
  assert.deepEqual(v2.supersedes, ["root"])
  assert.equal(v2.title, "版本 root 2")
  assert.equal(v2.text, "内容 root 2")

  const v3 = await service.revise({
    ownerId: "user-1",
    id: v2.id,
    patch: { facts: { stage: 3 }, tags: ["revised"] },
  })
  const chain = await service.history({
    ownerId: "user-1",
    projectId: "proj-1",
    id: v3.id,
  })
  assert.deepEqual(
    chain.map((item) => item.id),
    ["root", v2.id, v3.id],
  )
  assert.deepEqual(
    chain.map((item) => item.status),
    ["superseded", "superseded", "confirmed"],
  )
  assert.equal(chain[0]?.reason, `revised:${v2.id}`)
  assert.equal(chain[1]?.reason, `revised:${v3.id}`)
  assert.deepEqual(chain[2]?.facts, { stage: 3 })
  await assert.rejects(
    () => service.revise({ ownerId: "user-1", id: "root", patch: { title: "分叉" } }),
    /superseded/,
  )
})

test("HTTP exposes history and revise and rejects invalid input", async () => {
  const service = await setup()
  const app = await startHttp(service)
  try {
    const initial = await callJson(app.baseUrl, "/v1/history?id=root")
    assert.equal(initial.status, 200)
    const initialHistory = initial.body.history as MemoryRecord[]
    assert.deepEqual(
      initialHistory.map((item) => item.id),
      ["root"],
    )

    const revised = await callJson(
      app.baseUrl,
      "/v1/revise",
      postJson({
        id: "root",
        projectId: "proj-1",
        patch: { title: "版本 root 2", text: "内容 root 2" },
      }),
    )
    assert.equal(revised.status, 200)
    const v2 = revised.body.record as MemoryRecord
    assert.equal(v2.prevId, "root")
    assert.deepEqual(v2.supersedes, ["root"])
    assert.equal(v2.title, "版本 root 2")
    assert.equal(v2.text, "内容 root 2")

    const chainResponse = await callJson(
      app.baseUrl,
      `/v1/history?id=${encodeURIComponent(v2.id)}`,
    )
    assert.equal(chainResponse.status, 200)
    const chain = chainResponse.body.history as MemoryRecord[]
    assert.deepEqual(
      chain.map((item) => item.id),
      ["root", v2.id],
    )
    assert.equal(chain[0]?.status, "superseded")
    assert.equal(chain[0]?.reason, `revised:${v2.id}`)
    assert.equal(chain[1]?.title, "版本 root 2")

    const missingId = await callJson(app.baseUrl, "/v1/history")
    assert.equal(missingId.status, 400)
    const blankId = await callJson(app.baseUrl, "/v1/history?id=%20")
    assert.equal(blankId.status, 400)
    const forbiddenOwner = await callJson(
      app.baseUrl,
      "/v1/history?id=root&ownerId=user-2",
    )
    assert.equal(forbiddenOwner.status, 403)
    const otherOwner = await callJson(
      app.baseUrl,
      "/v1/history?id=other-owner",
    )
    assert.equal(otherOwner.status, 400)
    const wrongProject = await callJson(
      app.baseUrl,
      "/v1/history?id=root&projectId=proj-2",
    )
    assert.equal(wrongProject.status, 400)
    const unsupportedMethod = await callJson(app.baseUrl, "/v1/history", postJson({}))
    assert.equal(unsupportedMethod.status, 405)

    const missingPatch = await callJson(
      app.baseUrl,
      "/v1/revise",
      postJson({ id: "root" }),
    )
    assert.equal(missingPatch.status, 400)
    const emptyPatch = await callJson(
      app.baseUrl,
      "/v1/revise",
      postJson({ id: v2.id, patch: {} }),
    )
    assert.equal(emptyPatch.status, 400)
    const arrayPatch = await callJson(
      app.baseUrl,
      "/v1/revise",
      postJson({ id: v2.id, patch: [] }),
    )
    assert.equal(arrayPatch.status, 400)
    const immutablePatch = await callJson(
      app.baseUrl,
      "/v1/revise",
      postJson({ id: v2.id, patch: { ownerId: "user-2" } }),
    )
    assert.equal(immutablePatch.status, 400)
    const invalidValue = await callJson(
      app.baseUrl,
      "/v1/revise",
      postJson({ id: v2.id, patch: { confidence: 2 } }),
    )
    assert.equal(invalidValue.status, 400)
    const forbiddenDeploymentOwner = await callJson(
      app.baseUrl,
      "/v1/revise",
      postJson({
        ownerId: "user-2",
        id: v2.id,
        patch: { title: "越权" },
      }),
    )
    assert.equal(forbiddenDeploymentOwner.status, 403)
    const otherOwnerRevise = await callJson(
      app.baseUrl,
      "/v1/revise",
      postJson({ id: "other-owner", patch: { title: "越权" } }),
    )
    assert.equal(otherOwnerRevise.status, 400)
    const unknownRevise = await callJson(
      app.baseUrl,
      "/v1/revise",
      postJson({ id: "missing", patch: { title: "修订" } }),
    )
    assert.equal(unknownRevise.status, 400)
  } finally {
    await app.close()
  }
})

test("MCP exposes memory_history and memory_revise and rejects invalid input", async () => {
  const service = await setup()
  const mcp = await connectMcp(service)
  try {
    const { tools } = await mcp.client.listTools()
    const names = tools.map((tool) => tool.name)
    assert.ok(names.includes("memory_history"))
    assert.ok(names.includes("memory_revise"))

    const initial = await mcp.client.callTool({
      name: "memory_history",
      arguments: { id: "root", projectId: "proj-1" },
    })
    assert.notEqual(initial.isError, true)
    const initialPayload = JSON.parse(textOf(initial)) as { history: MemoryRecord[] }
    assert.deepEqual(
      initialPayload.history.map((item) => item.id),
      ["root"],
    )

    const revised = await mcp.client.callTool({
      name: "memory_revise",
      arguments: {
        id: "root",
        projectId: "proj-1",
        patch: { title: "版本 root 2", text: "内容 root 2" },
      },
    })
    assert.notEqual(revised.isError, true)
    const { record: v2 } = JSON.parse(textOf(revised)) as { record: MemoryRecord }
    assert.equal(v2.prevId, "root")
    assert.deepEqual(v2.supersedes, ["root"])
    assert.equal(v2.title, "版本 root 2")

    const chainResult = await mcp.client.callTool({
      name: "memory_history",
      arguments: { id: v2.id },
    })
    assert.notEqual(chainResult.isError, true)
    const { history } = JSON.parse(textOf(chainResult)) as {
      history: MemoryRecord[]
    }
    assert.deepEqual(
      history.map((item) => item.id),
      ["root", v2.id],
    )
    assert.equal(history[0]?.status, "superseded")
    assert.equal(history[0]?.reason, `revised:${v2.id}`)
    assert.equal(history[1]?.title, "版本 root 2")

    const missingId = await mcp.client.callTool({
      name: "memory_history",
      arguments: {},
    })
    assert.equal(missingId.isError, true)
    const otherOwner = await mcp.client.callTool({
      name: "memory_history",
      arguments: { id: "other-owner" },
    })
    assert.equal(otherOwner.isError, true)
    const wrongProject = await mcp.client.callTool({
      name: "memory_history",
      arguments: { id: "root", projectId: "proj-2" },
    })
    assert.equal(wrongProject.isError, true)

    const missingPatch = await mcp.client.callTool({
      name: "memory_revise",
      arguments: { id: v2.id },
    })
    assert.equal(missingPatch.isError, true)
    const emptyPatch = await mcp.client.callTool({
      name: "memory_revise",
      arguments: { id: v2.id, patch: {} },
    })
    assert.equal(emptyPatch.isError, true)
    const immutablePatch = await mcp.client.callTool({
      name: "memory_revise",
      arguments: { id: v2.id, patch: { ownerId: "user-2" } },
    })
    assert.equal(immutablePatch.isError, true)
    const invalidValue = await mcp.client.callTool({
      name: "memory_revise",
      arguments: { id: v2.id, patch: { confidence: 2 } },
    })
    assert.equal(invalidValue.isError, true)
    const otherOwnerRevise = await mcp.client.callTool({
      name: "memory_revise",
      arguments: { id: "other-owner", patch: { title: "越权" } },
    })
    assert.equal(otherOwnerRevise.isError, true)
  } finally {
    await mcp.close()
  }
})
