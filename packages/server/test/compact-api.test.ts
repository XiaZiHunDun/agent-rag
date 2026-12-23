import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"
import {
  createMemoryRecord,
  InMemoryProjectRegistry,
  type MemoryRecord,
  type MemoryScopeRef,
} from "@agent-rag/core"
import { InMemoryTextStore } from "@agent-rag/store-text"
import { createHttpServer } from "../src/http-server.ts"
import { AgentRagService } from "../src/service.ts"

const cliPath = fileURLToPath(new URL("../src/cli.ts", import.meta.url))

function record(
  id: string,
  scope: MemoryScopeRef,
  updatedAt: string,
  options: {
    readonly status?: MemoryRecord["status"]
    readonly facts?: MemoryRecord["facts"]
  } = {},
): MemoryRecord {
  return createMemoryRecord({
    id,
    scope: scope.scope,
    ownerId: scope.ownerId,
    ...(scope.projectId === undefined ? {} : { projectId: scope.projectId }),
    kind: "note",
    title: `压缩 ${id}`,
    text: `压缩测试 ${id}`,
    source: { kind: "manual", ref: `test:${id}` },
    status: options.status ?? "confirmed",
    ...(options.facts === undefined ? {} : { facts: options.facts }),
    updatedAt,
  })
}

function fixtureRecords(): readonly MemoryRecord[] {
  const projectOne: MemoryScopeRef = {
    scope: "project",
    ownerId: "user-1",
    projectId: "proj-1",
  }
  const projectTwo: MemoryScopeRef = {
    scope: "project",
    ownerId: "user-1",
    projectId: "proj-2",
  }
  const user: MemoryScopeRef = { scope: "user", ownerId: "user-1" }
  const otherOwner: MemoryScopeRef = {
    scope: "project",
    ownerId: "user-2",
    projectId: "proj-1",
  }
  return [
    record("older", projectOne, "2026-01-01T00:00:00.000Z", { facts: { old: "上海" } }),
    record("newer", projectOne, "2026-01-03T00:00:00.000Z", { facts: { city: "北京" } }),
    record("candidate", projectOne, "2026-01-04T00:00:00.000Z", {
      status: "candidate",
      facts: { pending: "候选" },
    }),
    record("superseded", projectOne, "2026-01-05T00:00:00.000Z", {
      status: "superseded",
      facts: { gone: "删除" },
    }),
    record("user-record", user, "2026-01-06T00:00:00.000Z", {
      facts: { userfact: "用户值" },
    }),
    record("other-owner", otherOwner, "2026-01-07T00:00:00.000Z", {
      facts: { secret: "别人" },
    }),
    record("other-project", projectTwo, "2026-01-08T00:00:00.000Z", {
      facts: { other: "他项目" },
    }),
    record("no-facts", projectOne, "2026-01-09T00:00:00.000Z"),
  ]
}

async function setup(): Promise<{
  store: InMemoryTextStore
  service: AgentRagService
  before: string
}> {
  const store = new InMemoryTextStore()
  await store.upsertMany(fixtureRecords())
  const before = JSON.stringify(await store.listAll())
  const service = new AgentRagService({
    store,
    registry: new InMemoryProjectRegistry(),
    defaultOwnerId: "user-1",
    defaultClient: "compact-test",
  })
  return { store, service, before }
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

function compactRequest(body: Record<string, unknown>): RequestInit {
  return {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }
}

function runCli(...args: readonly string[]) {
  return spawnSync(process.execPath, ["--experimental-strip-types", cliPath, ...args], {
    encoding: "utf8",
  })
}

test("HTTP /v1/compact summarizes scoped active facts, clips by budget, and stays read-only", async () => {
  const { service, store, before } = await setup()
  const app = await startHttp(service)
  try {
    const full = await callJson(
      app.baseUrl,
      "/v1/compact",
      compactRequest({ ownerId: "user-1", projectId: "proj-1" }),
    )
    assert.equal(full.status, 200)
    assert.equal(full.body["total"], 2)
    assert.equal(full.body["kept"], 2)
    assert.equal(full.body["dropped"], 0)
    assert.equal(full.body["applied"], false)
    assert.deepEqual(full.body["supersededIds"], [])
    const summary = String(full.body["summary"])
    assert.ok(summary.includes("city 北京"), summary)
    assert.ok(summary.includes("old 上海"), summary)
    assert.ok(!summary.includes("候选"), summary)
    assert.ok(!summary.includes("删除"), summary)
    assert.ok(!summary.includes("用户值"), summary)
    assert.ok(!summary.includes("别人"), summary)
    assert.ok(!summary.includes("他项目"), summary)
    assert.ok(summary.indexOf("city 北京") < summary.indexOf("old 上海"), summary)

    const clipped = await callJson(
      app.baseUrl,
      "/v1/compact",
      compactRequest({ ownerId: "user-1", projectId: "proj-1", maxChars: 2 }),
    )
    assert.equal(clipped.status, 200)
    assert.equal(clipped.body["total"], 2)
    assert.equal(clipped.body["kept"], 1)
    assert.equal(clipped.body["dropped"], 1)
    assert.ok(String(clipped.body["summary"]).includes("city 北京"))
    assert.ok(!String(clipped.body["summary"]).includes("上海"))

    const zero = await callJson(
      app.baseUrl,
      "/v1/compact",
      compactRequest({ ownerId: "user-1", projectId: "proj-1", maxChars: 0 }),
    )
    assert.equal(zero.status, 200)
    assert.deepEqual(zero.body, {
      summary: "",
      total: 2,
      kept: 0,
      dropped: 2,
      applied: false,
      supersededIds: [],
    })

    const user = await callJson(
      app.baseUrl,
      "/v1/compact",
      compactRequest({ ownerId: "user-1" }),
    )
    assert.equal(user.status, 200)
    assert.equal(user.body["total"], 1)
    assert.equal(user.body["kept"], 1)
    assert.equal(user.body["dropped"], 0)
    assert.ok(String(user.body["summary"]).includes("userfact 用户值"))

    for (const maxChars of [-1, 1.5, "10", null]) {
      const invalid = await callJson(
        app.baseUrl,
        "/v1/compact",
        compactRequest({ ownerId: "user-1", projectId: "proj-1", maxChars }),
      )
      assert.equal(invalid.status, 400, `maxChars ${String(maxChars)} should be rejected`)
    }

    const wrongMethod = await callJson(app.baseUrl, "/v1/compact")
    assert.equal(wrongMethod.status, 405)
    assert.equal(JSON.stringify(await store.listAll()), before)
  } finally {
    await app.close()
  }
})

test("CLI compact prints scoped summary, clips by budget, and rejects invalid maxChars read-only", () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-rag-cli-compact-"))
  try {
    const dataDir = join(dir, "data")
    mkdirSync(dataDir, { recursive: true })
    const memoryPath = join(dataDir, "memory.json")
    writeFileSync(
      memoryPath,
      `${JSON.stringify({ version: 1, records: fixtureRecords() }, null, 2)}\n`,
      "utf8",
    )
    const before = readFileSync(memoryPath, "utf8")

    const full = runCli(
      "compact",
      "--data-dir",
      dataDir,
      "--owner",
      "user-1",
      "--project-id",
      "proj-1",
    )
    assert.equal(full.status, 0, full.stderr)
    const fullBody = JSON.parse(full.stdout) as Record<string, unknown>
    assert.equal(fullBody["total"], 2)
    assert.equal(fullBody["kept"], 2)
    assert.equal(fullBody["dropped"], 0)
    assert.equal(fullBody["applied"], false)
    assert.deepEqual(fullBody["supersededIds"], [])
    assert.ok(String(fullBody["summary"]).includes("city 北京"))
    assert.ok(String(fullBody["summary"]).includes("old 上海"))
    assert.ok(!String(fullBody["summary"]).includes("候选"))

    const clipped = runCli(
      "compact",
      "--data-dir",
      dataDir,
      "--owner",
      "user-1",
      "--project-id",
      "proj-1",
      "--max-chars",
      "2",
    )
    assert.equal(clipped.status, 0, clipped.stderr)
    const clippedBody = JSON.parse(clipped.stdout) as Record<string, unknown>
    assert.equal(clippedBody["total"], 2)
    assert.equal(clippedBody["kept"], 1)
    assert.equal(clippedBody["dropped"], 1)
    assert.ok(String(clippedBody["summary"]).includes("city 北京"))
    assert.ok(!String(clippedBody["summary"]).includes("上海"))

    const zero = runCli(
      "compact",
      "--data-dir",
      dataDir,
      "--owner",
      "user-1",
      "--project-id",
      "proj-1",
      "--max-chars",
      "0",
    )
    assert.equal(zero.status, 0, zero.stderr)
    assert.deepEqual(JSON.parse(zero.stdout), {
      summary: "",
      total: 2,
      kept: 0,
      dropped: 2,
      applied: false,
      supersededIds: [],
    })

    for (const raw of ["-1", "1.5", "abc", ""]) {
      const invalid = runCli(
        "compact",
        "--data-dir",
        dataDir,
        "--owner",
        "user-1",
        "--project-id",
        "proj-1",
        `--max-chars=${raw}`,
      )
      assert.notEqual(invalid.status, 0, `maxChars ${raw} should be rejected`)
      assert.match(invalid.stderr, /invalid --max-chars/)
    }

    assert.equal(readFileSync(memoryPath, "utf8"), before)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("HTTP /v1/compact apply marks fully dropped source records superseded and restorable", async () => {
  const { service, store } = await setup()
  const app = await startHttp(service)
  try {
    const applied = await callJson(
      app.baseUrl,
      "/v1/compact",
      compactRequest({
        ownerId: "user-1",
        projectId: "proj-1",
        maxChars: 2,
        apply: true,
      }),
    )
    assert.equal(applied.status, 200)
    assert.equal(applied.body["total"], 2)
    assert.equal(applied.body["kept"], 1)
    assert.equal(applied.body["dropped"], 1)
    assert.equal(applied.body["applied"], true)
    assert.deepEqual(applied.body["supersededIds"], ["older"])
    assert.ok(String(applied.body["summary"]).includes("city 北京"))

    const older = await store.get("older")
    assert.equal(older?.status, "superseded")
    assert.ok(!(older?.reason ?? "").startsWith("revised:"))
    assert.equal((await store.get("newer"))?.status, "confirmed")
    assert.equal((await store.get("candidate"))?.status, "candidate")

    const forgotten = await callJson(
      app.baseUrl,
      "/v1/forgotten?ownerId=user-1&projectId=proj-1",
    )
    assert.equal(forgotten.status, 200)
    const forgottenIds = (
      forgotten.body["forgotten"] as readonly { readonly id: string }[]
    ).map((item) => item.id)
    assert.ok(forgottenIds.includes("older"))
    assert.ok(!forgottenIds.includes("newer"))
    assert.ok(!forgottenIds.includes("candidate"))

    const restored = await callJson(
      app.baseUrl,
      "/v1/restore",
      compactRequest({
        ownerId: "user-1",
        projectId: "proj-1",
        ids: ["older"],
      }),
    )
    assert.equal(restored.status, 200)
    assert.deepEqual(restored.body, { restored: ["older"] })
    const revived = await store.get("older")
    assert.equal(revived?.status, "confirmed")
    assert.deepEqual(revived?.facts, { old: "上海" })
  } finally {
    await app.close()
  }
})

test("HTTP /v1/compact rejects non-boolean apply without writing", async () => {
  const { service, store, before } = await setup()
  const app = await startHttp(service)
  try {
    for (const apply of ["true", 1, 0, null, [], {}]) {
      const response = await callJson(
        app.baseUrl,
        "/v1/compact",
        compactRequest({ ownerId: "user-1", projectId: "proj-1", apply }),
      )
      assert.equal(response.status, 400, `apply ${JSON.stringify(apply)} should be rejected`)
      assert.match(String(response.body["error"]), /apply must be a boolean/)
    }
    await assert.rejects(
      () =>
        service.compact({
          ownerId: "user-1",
          projectId: "proj-1",
          apply: "yes" as unknown as boolean,
        }),
      /apply must be a boolean/,
    )
    assert.equal(JSON.stringify(await store.listAll()), before)
  } finally {
    await app.close()
  }
})

test("CLI compact --apply persists superseded source records", () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-rag-cli-compact-apply-"))
  try {
    const dataDir = join(dir, "data")
    mkdirSync(dataDir, { recursive: true })
    const memoryPath = join(dataDir, "memory.json")
    writeFileSync(
      memoryPath,
      `${JSON.stringify({ version: 1, records: fixtureRecords() }, null, 2)}\n`,
      "utf8",
    )

    const applied = runCli(
      "compact",
      "--data-dir",
      dataDir,
      "--owner",
      "user-1",
      "--project-id",
      "proj-1",
      "--max-chars",
      "2",
      "--apply",
    )
    assert.equal(applied.status, 0, applied.stderr)
    const body = JSON.parse(applied.stdout) as Record<string, unknown>
    assert.equal(body["total"], 2)
    assert.equal(body["kept"], 1)
    assert.equal(body["dropped"], 1)
    assert.equal(body["applied"], true)
    assert.deepEqual(body["supersededIds"], ["older"])
    assert.ok(String(body["summary"]).includes("city 北京"))

    const stored = JSON.parse(readFileSync(memoryPath, "utf8")) as {
      readonly records: readonly MemoryRecord[]
    }
    const byId = new Map(stored.records.map((item) => [item.id, item]))
    assert.equal(byId.get("older")?.status, "superseded")
    assert.ok(!(byId.get("older")?.reason ?? "").startsWith("revised:"))
    assert.equal(byId.get("newer")?.status, "confirmed")
    assert.equal(byId.get("candidate")?.status, "candidate")
    assert.equal(byId.get("superseded")?.status, "superseded")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
