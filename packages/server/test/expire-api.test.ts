import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import {
  createMemoryRecord,
  InMemoryProjectRegistry,
  type MemoryRecord,
  type MemoryScopeRef,
} from "@agent-rag/core"
import { InMemoryTextStore, JsonTextStore } from "@agent-rag/store-text"
import { createHttpServer } from "../src/http-server.ts"
import { createMcpServer } from "../src/mcp-server.ts"
import { AgentRagService } from "../src/service.ts"

const cliPath = fileURLToPath(new URL("../src/cli.ts", import.meta.url))
const expiredAt = "2025-01-01T00:00:00.000Z"
const freshAt = "2026-12-01T00:00:00.000Z"
const markNow = "2026-12-21T00:00:00.000Z"

const projectOneScope: MemoryScopeRef = {
  scope: "project",
  ownerId: "user-1",
  projectId: "proj-1",
}
const projectTwoScope: MemoryScopeRef = {
  scope: "project",
  ownerId: "user-1",
  projectId: "proj-2",
}
const userScope: MemoryScopeRef = { scope: "user", ownerId: "user-1" }
const otherOwnerScope: MemoryScopeRef = { scope: "user", ownerId: "user-2" }

function record(
  id: string,
  updatedAt: string,
  scope: MemoryScopeRef = projectOneScope,
): MemoryRecord {
  return createMemoryRecord({
    id,
    scope: scope.scope,
    ownerId: scope.ownerId,
    ...(scope.projectId === undefined ? {} : { projectId: scope.projectId }),
    kind: "note",
    title: `过期 ${id}`,
    text: `过期策略 ${id}`,
    source: { kind: "manual", ref: `test:${id}` },
    status: "confirmed",
    updatedAt,
  })
}

function fixtureRecords(): readonly MemoryRecord[] {
  return [
    record("old", expiredAt, projectOneScope),
    record("old-p2", expiredAt, projectTwoScope),
    record("user-old", expiredAt, userScope),
    record("fresh", freshAt, projectOneScope),
    record("other", expiredAt, otherOwnerScope),
  ]
}

async function setup(): Promise<{ store: InMemoryTextStore; service: AgentRagService }> {
  const store = new InMemoryTextStore()
  await store.upsertMany(fixtureRecords())
  const service = new AgentRagService({
    store,
    registry: new InMemoryProjectRegistry(),
    defaultOwnerId: "user-1",
    defaultClient: "expire-test",
    clock: () => markNow,
  })
  return { store, service }
}

function idsOf(items: readonly { readonly id: string }[]): string[] {
  return items.map((item) => item.id).sort()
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
    defaultClient: "expire-test",
  })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  const client = new Client({ name: "expire-test", version: "0.0.0" })
  await client.connect(clientTransport)
  return {
    client,
    close: async () => {
      await client.close()
      await server.close()
    },
  }
}

function runCli(...args: readonly string[]) {
  return spawnSync(process.execPath, ["--experimental-strip-types", cliPath, ...args], {
    encoding: "utf8",
  })
}

async function seedJson(dataDir: string): Promise<void> {
  const store = await JsonTextStore.open(join(dataDir, "memory.json"))
  await store.upsertMany(fixtureRecords())
}

test("HTTP /v1/expire archives owner records into forgotten memory and rejects invalid ttlDays", async () => {
  const { service, store } = await setup()
  const app = await startHttp(service)
  try {
    for (const ttlDays of [0, -1, 1.5, "180"]) {
      const invalid = await callJson(app.baseUrl, "/v1/expire", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ownerId: "user-1", ttlDays, now: markNow }),
      })
      assert.equal(invalid.status, 400, `ttlDays ${String(ttlDays)} should be rejected`)
      assert.equal((await store.get("old"))?.status, "confirmed")
    }

    const invalidNow = await callJson(app.baseUrl, "/v1/expire", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ownerId: "user-1", ttlDays: 180, now: "not-a-date" }),
    })
    assert.equal(invalidNow.status, 400)

    const expired = await callJson(app.baseUrl, "/v1/expire", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ownerId: "user-1", ttlDays: 180, now: markNow }),
    })
    assert.equal(expired.status, 200)
    assert.deepEqual(
      idsOf(expired.body["expired"] as readonly { id: string }[]),
      ["old", "old-p2", "user-old"],
    )

    const listed = await callJson(app.baseUrl, "/v1/forgotten?ownerId=user-1")
    assert.equal(listed.status, 200)
    assert.deepEqual(
      idsOf(listed.body["forgotten"] as readonly { id: string }[]),
      ["old", "old-p2", "user-old"],
    )
    assert.equal((await store.get("fresh"))?.status, "confirmed")
    assert.equal((await store.get("other"))?.status, "confirmed")
  } finally {
    await app.close()
  }
})

test("MCP memory_expire archives scoped and owner-wide records and rejects invalid ttlDays", async () => {
  const { service, store } = await setup()
  const mcp = await connectMcp(service)
  try {
    for (const ttlDays of [0, -1, 1.5]) {
      const invalid = await mcp.client.callTool({
        name: "memory_expire",
        arguments: { ttlDays, now: markNow },
      })
      assert.equal(invalid.isError, true, `ttlDays ${String(ttlDays)} should be rejected`)
      assert.equal((await store.get("old"))?.status, "confirmed")
    }

    const scoped = await mcp.client.callTool({
      name: "memory_expire",
      arguments: { projectId: "proj-1", ttlDays: 180, now: markNow },
    })
    assert.notEqual(scoped.isError, true)
    assert.deepEqual(idsOf(JSON.parse(textOf(scoped)).expired), ["old"])
    assert.equal((await store.get("user-old"))?.status, "confirmed")

    const rest = await mcp.client.callTool({
      name: "memory_expire",
      arguments: { ttlDays: 180, now: markNow },
    })
    assert.notEqual(rest.isError, true)
    assert.deepEqual(idsOf(JSON.parse(textOf(rest)).expired), ["old-p2", "user-old"])

    const listed = await mcp.client.callTool({
      name: "memory_list_forgotten",
      arguments: { limit: 10 },
    })
    assert.notEqual(listed.isError, true)
    assert.deepEqual(
      idsOf(JSON.parse(textOf(listed)).forgotten),
      ["old", "old-p2", "user-old"],
    )
    assert.equal((await store.get("fresh"))?.status, "confirmed")
    assert.equal((await store.get("other"))?.status, "confirmed")
  } finally {
    await mcp.close()
  }
})

test("CLI expire archives expired records into forgotten memory and rejects invalid ttlDays", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-rag-cli-expire-"))
  try {
    const dataDir = join(dir, "data")
    await seedJson(dataDir)

    for (const ttlArg of [
      ["--ttl-days", "0"],
      ["--ttl-days", "1.5"],
      ["--ttl-days", "abc"],
      ["--ttl-days=-1"],
    ]) {
      const invalid = runCli(
        "expire",
        "--owner",
        "user-1",
        "--data-dir",
        dataDir,
        ...ttlArg,
        "--now",
        markNow,
      )
      assert.equal(invalid.status, 1, `${ttlArg.join(" ")} should be rejected`)
      assert.match(invalid.stderr, /ttlDays must be a positive integer/)
      const afterInvalid = await JsonTextStore.open(join(dataDir, "memory.json"))
      assert.ok((await afterInvalid.listAll()).every((item) => item.status === "confirmed"))
    }

    const result = runCli(
      "expire",
      "--owner",
      "user-1",
      "--data-dir",
      dataDir,
      "--ttl-days",
      "180",
      "--now",
      markNow,
    )
    assert.equal(result.status, 0, result.stderr)
    assert.deepEqual(idsOf(JSON.parse(result.stdout).expired), [
      "old",
      "old-p2",
      "user-old",
    ])

    const stored = await JsonTextStore.open(join(dataDir, "memory.json"))
    assert.deepEqual(idsOf((await stored.listForgotten()) ?? []), [
      "old",
      "old-p2",
      "user-old",
    ])
    assert.equal((await stored.get("fresh"))?.status, "confirmed")
    assert.equal((await stored.get("other"))?.status, "confirmed")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
