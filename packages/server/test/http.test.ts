import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { AgentRagHttpClient } from "@agent-rag/client"
import { InMemoryProjectRegistry } from "@agent-rag/core"
import { InMemoryTextStore } from "@agent-rag/store-text"
import { createHttpServer } from "../src/http-server.ts"
import { AgentRagService } from "../src/service.ts"

interface RunningServer {
  readonly baseUrl: string
  readonly service: AgentRagService
  close(): Promise<void>
}

async function startServer(
  token?: string,
  options: { readonly mcp?: boolean; readonly ownerId?: string } = {},
): Promise<RunningServer> {
  const service = new AgentRagService({
    store: new InMemoryTextStore(),
    registry: new InMemoryProjectRegistry(),
    defaultOwnerId: "user-1",
    defaultClient: "test",
  })
  const server = createHttpServer({
    service,
    ...(token === undefined ? {} : { token }),
    ...(options.ownerId === undefined ? {} : { ownerId: options.ownerId }),
    ...(options.mcp === true ? { mcp: true } : {}),
  })
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  const { port } = server.address() as AddressInfo
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    service,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

test("two assistants share user and project memory through one server", async () => {
  const app = await startServer()
  try {
    const wfxm = new AgentRagHttpClient({
      baseUrl: app.baseUrl,
      ownerId: "user-1",
      client: "wfxm",
    })
    const dsh = new AgentRagHttpClient({
      baseUrl: app.baseUrl,
      ownerId: "user-1",
      client: "dsh-wfxm",
    })

    const fromWfxm = await wfxm.resolveProject({
      remoteUrl: "git@github.com:XiaZiHunDun/agent-rag.git",
      localPath: "/home/u/wfxm-clone",
    })
    const fromDsh = await dsh.resolveProject({
      remoteUrl: "https://github.com/xiazihundun/agent-rag",
      localPath: "/home/u/projects/agent-rag",
    })
    assert.equal(fromWfxm.projectId, fromDsh.projectId)

    await wfxm.remember({
      scope: "user",
      kind: "preference",
      title: "回复风格",
      text: "先结论，后细节。",
    })
    await wfxm.reportSession({
      sessionId: "session-1",
      summary: "用户确认了发布约定。",
      profile: { preferences: ["中文回复"] },
    })
    await wfxm.reportTask({
      projectId: fromWfxm.projectId,
      taskId: "task-1",
      goal: "发布准备",
      summary: "补充了发布脚本，测试通过。",
      status: "completed",
      items: [
        { kind: "convention", title: "发布分支", text: "固定使用 release 分支。" },
      ],
    })
    await dsh.reportTask({
      project: { remoteUrl: "https://github.com/xiazihundun/agent-rag" },
      taskId: "task-2",
      goal: "回滚配置",
      summary: "补充了回滚说明。",
      status: "completed",
      items: [{ kind: "convention", title: "回滚方式", text: "使用上一版 release 包。" }],
    })

    const projectHits = await dsh.recall({
      projectId: fromWfxm.projectId,
      text: "发布",
      limit: 10,
    })
    assert.ok(projectHits.some((hit) => hit.record.title === "发布分支"))
    assert.ok(projectHits.some((hit) => hit.record.facts?.["status"] === "completed"))

    const rollbackHits = await dsh.recall({
      projectId: fromWfxm.projectId,
      text: "回滚",
      limit: 10,
    })
    assert.ok(rollbackHits.some((hit) => hit.record.facts?.["taskId"] === "task-2"))
    assert.ok(rollbackHits.some((hit) => hit.record.source.client === "dsh-wfxm"))

    const context = await dsh.inject({
      projectId: fromWfxm.projectId,
      goal: "发布分支",
    })
    assert.ok(context.text.includes("## 用户记忆"))
    assert.ok(context.text.includes("## 项目记忆"))
    assert.ok(context.text.includes("发布分支"))
    assert.ok(context.userHits.some((hit) => hit.record.kind === "preference"))

    const stats = await dsh.stats()
    assert.ok(stats.total >= 6)
    assert.equal((await dsh.listProjects()).length, 1)
    assert.equal((await dsh.health()).ok, true)
  } finally {
    await app.close()
  }
})

test("health stays public but only exposes total to a valid token", async () => {
  const open = await startServer()
  try {
    const response = await fetch(`${open.baseUrl}/health`)
    assert.equal(response.status, 200)
    const body = (await response.json()) as Record<string, unknown>
    assert.equal(typeof body.total, "number")
  } finally {
    await open.close()
  }

  const app = await startServer("secret-token")
  try {
    const unauthenticated = await fetch(`${app.baseUrl}/health`)
    assert.equal(unauthenticated.status, 200)
    assert.deepEqual(await unauthenticated.json(), {
      ok: true,
      name: "agent-rag",
      version: "0.1.0",
    })

    for (const token of ["wrong-token", "secret-tokeX"]) {
      const wrong = await fetch(`${app.baseUrl}/health`, {
        headers: { authorization: `Bearer ${token}` },
      })
      assert.equal(wrong.status, 200)
      assert.deepEqual(await wrong.json(), {
        ok: true,
        name: "agent-rag",
        version: "0.1.0",
      })

      const stats = await fetch(`${app.baseUrl}/v1/stats`, {
        headers: { authorization: `Bearer ${token}` },
      })
      assert.equal(stats.status, 401)
    }

    const authorized = await fetch(`${app.baseUrl}/health`, {
      headers: { authorization: "Bearer secret-token" },
    })
    assert.equal(authorized.status, 200)
    const authorizedBody = (await authorized.json()) as Record<string, unknown>
    assert.equal(typeof authorizedBody.total, "number")

    const stats = await fetch(`${app.baseUrl}/v1/stats`)
    assert.equal(stats.status, 401)

    const authorizedStats = await fetch(`${app.baseUrl}/v1/stats`, {
      headers: { authorization: "Bearer secret-token" },
    })
    assert.equal(authorizedStats.status, 200)
    const statsBody = (await authorizedStats.json()) as { total: number }
    assert.equal(typeof statsBody.total, "number")
  } finally {
    await app.close()
  }
})

test("stats returns byKind and bySource only when query flags are true", async () => {
  const app = await startServer()
  try {
    const wfxm = new AgentRagHttpClient({
      baseUrl: app.baseUrl,
      ownerId: "user-1",
      client: "wfxm",
    })
    const dsh = new AgentRagHttpClient({
      baseUrl: app.baseUrl,
      ownerId: "user-1",
      client: "dsh-wfxm",
    })
    await wfxm.remember({ scope: "user", kind: "note", title: "便签", text: "一条便签" })
    await dsh.remember({
      scope: "user",
      kind: "decision",
      title: "决定",
      text: "一条决定",
    })

    const plainResponse = await fetch(`${app.baseUrl}/v1/stats`)
    assert.equal(plainResponse.status, 200)
    const plain = (await plainResponse.json()) as Record<string, unknown>
    assert.equal(plain.total, 2)
    assert.deepEqual(plain.byScope, { "user\u0000user-1\u0000": 2 })
    assert.equal("byKind" in plain, false)
    assert.equal("bySource" in plain, false)

    const kindOnlyResponse = await fetch(`${app.baseUrl}/v1/stats?byKind=true`)
    assert.equal(kindOnlyResponse.status, 200)
    const kindOnly = (await kindOnlyResponse.json()) as Record<string, unknown>
    assert.deepEqual(kindOnly.byKind, { note: 1, decision: 1 })
    assert.equal("bySource" in kindOnly, false)

    const sourceOnlyResponse = await fetch(`${app.baseUrl}/v1/stats?bySource=1`)
    assert.equal(sourceOnlyResponse.status, 200)
    const sourceOnly = (await sourceOnlyResponse.json()) as Record<string, unknown>
    assert.deepEqual(sourceOnly.bySource, { wfxm: 1, "dsh-wfxm": 1 })
    assert.equal("byKind" in sourceOnly, false)

    const bothResponse = await fetch(
      `${app.baseUrl}/v1/stats?byKind=1&bySource=true`,
    )
    assert.equal(bothResponse.status, 200)
    const both = (await bothResponse.json()) as Record<string, unknown>
    assert.deepEqual(both.byKind, { note: 1, decision: 1 })
    assert.deepEqual(both.bySource, { wfxm: 1, "dsh-wfxm": 1 })

    const disabledResponse = await fetch(
      `${app.baseUrl}/v1/stats?byKind=false&bySource=0`,
    )
    assert.equal(disabledResponse.status, 200)
    const disabled = (await disabledResponse.json()) as Record<string, unknown>
    assert.equal("byKind" in disabled, false)
    assert.equal("bySource" in disabled, false)

    const invalidResponse = await fetch(`${app.baseUrl}/v1/stats?byKind=maybe`)
    assert.equal(invalidResponse.status, 400)
    const invalid = (await invalidResponse.json()) as { error: string }
    assert.match(invalid.error, /byKind/)
  } finally {
    await app.close()
  }
})

test("rejects invalid requests and forgets only the target scope", async () => {
  const app = await startServer()
  try {
    const invalid = await fetch(`${app.baseUrl}/v1/remember`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ownerId: "user-1", kind: "note", text: "missing title" }),
    })
    assert.equal(invalid.status, 400)

    const client = new AgentRagHttpClient({ baseUrl: app.baseUrl, ownerId: "user-1" })
    const project = await client.resolveProject({ name: "demo" })
    await client.remember({ scope: "user", kind: "note", title: "用户事实", text: "用户记忆" })
    await client.remember({
      scope: "project",
      projectId: project.projectId,
      kind: "note",
      title: "项目事实",
      text: "项目记忆",
    })

    assert.equal(await client.forget({}), 1)
    assert.equal((await client.recall({ text: "记忆" })).length, 0)
    assert.equal((await client.recall({ projectId: project.projectId, text: "记忆" })).length, 1)
  } finally {
    await app.close()
  }
})

test("resolve rejects remoteUrls with malformed percent-encoding as HTTP 400", async () => {
  const app = await startServer()
  try {
    for (const remoteUrl of [
      "https://github.com/a/%zz",
      "https://github.com/a/%E0%A4%A",
    ]) {
      const response = await fetch(`${app.baseUrl}/v1/projects/resolve`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ remoteUrl }),
      })
      assert.equal(response.status, 400, remoteUrl)
      const body = (await response.json()) as { error: string }
      assert.match(body.error, /cannot parse remoteUrl/)
    }
  } finally {
    await app.close()
  }
})

test("HTTP resolve without project roots does not infer remoteUrl from localPath", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-rag-http-git-"))
  const app = await startServer()
  try {
    const repo = join(dir, "clone")
    mkdirSync(join(repo, ".git"), { recursive: true })
    writeFileSync(
      join(repo, ".git", "config"),
      `[remote "origin"]\n\turl = git@github.com:XiaZiHunDun/agent-rag.git\n`,
    )

    const response = await fetch(`${app.baseUrl}/v1/projects/resolve`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ localPath: repo }),
    })
    assert.equal(response.status, 200)
    const body = (await response.json()) as {
      project: { projectId: string; remoteUrl?: string; aliases: string[] }
    }
    assert.equal(body.project.remoteUrl, undefined)
    assert.ok(body.project.aliases.every((alias) => !alias.startsWith("git:")))
    // The path alone still resolves to a stable identity; no 400.
    assert.equal(
      body.project.projectId,
      (await app.service.registry.resolve({ localPath: repo })).projectId,
    )
  } finally {
    await app.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("forget requires confirm:true over HTTP", async () => {
  const app = await startServer()
  try {
    const client = new AgentRagHttpClient({ baseUrl: app.baseUrl, ownerId: "user-1" })
    await client.remember({ scope: "user", kind: "note", title: "保留", text: "记忆保留" })

    const requests: Record<string, unknown>[] = [
      { ownerId: "user-1" },
      { id: "missing-id" },
      { source: "wfxm" },
      { ownerId: "user-1", confirm: false },
    ]
    for (const body of requests) {
      const response = await fetch(`${app.baseUrl}/v1/forget`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      })
      assert.equal(response.status, 400, JSON.stringify(body))
      const payload = (await response.json()) as { error: string }
      assert.match(payload.error, /confirm/)
    }

    assert.equal((await client.recall({ text: "记忆" })).length, 1)
  } finally {
    await app.close()
  }
})

test("forget by id deletes exactly one record over HTTP", async () => {
  const app = await startServer()
  try {
    const client = new AgentRagHttpClient({ baseUrl: app.baseUrl, ownerId: "user-1" })
    const first = await client.remember({
      scope: "user",
      kind: "note",
      title: "第一条",
      text: "第一条记忆",
    })
    await client.remember({
      scope: "user",
      kind: "note",
      title: "第二条",
      text: "第二条记忆",
    })

    const response = await fetch(`${app.baseUrl}/v1/forget`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: first.id, confirm: true }),
    })
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { deleted: 1 })

    const hits = await client.recall({ text: "记忆" })
    assert.deepEqual(hits.map((hit) => hit.record.title), ["第二条"])

    const again = await fetch(`${app.baseUrl}/v1/forget`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: first.id, confirm: true }),
    })
    assert.equal(again.status, 200)
    assert.deepEqual(await again.json(), { deleted: 0 })
  } finally {
    await app.close()
  }
})

test("forget by source deletes matches across user and project scopes", async () => {
  const app = await startServer()
  try {
    const wfxm = new AgentRagHttpClient({
      baseUrl: app.baseUrl,
      ownerId: "user-1",
      client: "wfxm",
    })
    const dsh = new AgentRagHttpClient({
      baseUrl: app.baseUrl,
      ownerId: "user-1",
      client: "dsh-wfxm",
    })
    const project = await wfxm.resolveProject({ name: "forget-source" })
    await wfxm.remember({
      scope: "user",
      kind: "note",
      title: "wfxm 用户",
      text: "用户记忆",
    })
    await wfxm.remember({
      scope: "project",
      projectId: project.projectId,
      kind: "note",
      title: "wfxm 项目",
      text: "项目记忆",
    })
    await dsh.remember({
      scope: "user",
      kind: "note",
      title: "dsh 用户",
      text: "用户记忆",
    })

    const response = await fetch(`${app.baseUrl}/v1/forget`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ source: "wfxm", confirm: true }),
    })
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { deleted: 2 })

    assert.deepEqual(
      (await wfxm.recall({ text: "记忆" })).map((hit) => hit.record.title),
      ["dsh 用户"],
    )
    assert.equal((await wfxm.recall({ projectId: project.projectId, text: "记忆" })).length, 0)
    assert.deepEqual(
      (await dsh.recall({ text: "记忆" })).map((hit) => hit.record.title),
      ["dsh 用户"],
    )
  } finally {
    await app.close()
  }
})

test("forget rejects id and source together over HTTP", async () => {
  const app = await startServer()
  try {
    const client = new AgentRagHttpClient({ baseUrl: app.baseUrl, ownerId: "user-1" })
    const record = await client.remember({
      scope: "user",
      kind: "note",
      title: "保留",
      text: "记忆保留",
    })

    const response = await fetch(`${app.baseUrl}/v1/forget`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: record.id, source: "wfxm", confirm: true }),
    })
    assert.equal(response.status, 400)
    const payload = (await response.json()) as { error: string }
    assert.match(payload.error, /mutually exclusive/)
    assert.equal((await client.recall({ text: "记忆" })).length, 1)
  } finally {
    await app.close()
  }
})

test("forget rejects id/source mixed with ownerId/projectId over HTTP", async () => {
  const app = await startServer()
  try {
    const client = new AgentRagHttpClient({ baseUrl: app.baseUrl, ownerId: "user-1" })
    const record = await client.remember({
      scope: "user",
      kind: "note",
      title: "保留",
      text: "记忆保留",
    })

    const requests: Record<string, unknown>[] = [
      { source: "wfxm", ownerId: "user-1" },
      { id: record.id, projectId: "prj_demo" },
    ]
    for (const body of requests) {
      const response = await fetch(`${app.baseUrl}/v1/forget`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...body, confirm: true }),
      })
      assert.equal(response.status, 400, JSON.stringify(body))
      const payload = (await response.json()) as { error: string }
      assert.match(payload.error, /mutually exclusive/)
    }

    assert.equal((await client.recall({ text: "记忆" })).length, 1)
  } finally {
    await app.close()
  }
})

test("SDK forget sends confirm and supports id and source", async () => {
  const app = await startServer()
  try {
    const writer = new AgentRagHttpClient({
      baseUrl: app.baseUrl,
      ownerId: "user-1",
      client: "wfxm",
    })
    const first = await writer.remember({
      scope: "user",
      kind: "note",
      title: "第一条",
      text: "第一条记忆",
    })
    await writer.remember({
      scope: "user",
      kind: "note",
      title: "第二条",
      text: "第二条记忆",
    })

    // Id/source forget is global, so the client needs no owner for it.
    const forgetter = new AgentRagHttpClient({ baseUrl: app.baseUrl })
    assert.equal(await forgetter.forget({ id: first.id }), 1)
    assert.equal(await forgetter.forget({ source: "wfxm" }), 1)
    assert.equal((await writer.recall({ text: "记忆" })).length, 0)
  } finally {
    await app.close()
  }
})

test("recall trims and deduplicates kinds and tags over HTTP", async () => {
  const app = await startServer()
  try {
    const client = new AgentRagHttpClient({ baseUrl: app.baseUrl, ownerId: "user-1" })
    await client.remember({
      scope: "user",
      kind: "note",
      title: "发布约定",
      text: "发布使用 release 分支",
      tags: ["release"],
    })

    const response = await fetch(`${app.baseUrl}/v1/recall`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ownerId: "user-1",
        text: "发布",
        kinds: [" note ", "note"],
        tags: [" release ", "release"],
      }),
    })
    assert.equal(response.status, 200)
    const body = (await response.json()) as { hits: { record: { title: string } }[] }
    assert.deepEqual(body.hits.map((hit) => hit.record.title), ["发布约定"])
  } finally {
    await app.close()
  }
})

test("remember environment kind requires project scope and probe facts", async () => {
  const app = await startServer()
  try {
    const projectId = "22222222-2222-2222-2222-222222222222"
    const ok = await fetch(`${app.baseUrl}/v1/remember`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ownerId: "user-1",
        scope: "project",
        projectId,
        kind: "environment",
        title: "dsh-wfxm.package-manager",
        text: "pnpm",
        facts: {
          probe: "package-manager",
          verification: "match",
          observedAt: "2026-12-25T00:00:00.000Z",
          fingerprint: "fp1",
        },
        client: "dsh-wfxm",
      }),
    })
    assert.equal(ok.status, 200)
    const { record } = (await ok.json()) as { record: { kind: string; projectId: string } }
    assert.equal(record.kind, "environment")
    assert.equal(record.projectId, projectId)

    const bad = await fetch(`${app.baseUrl}/v1/remember`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ownerId: "user-1",
        kind: "environment",
        title: "x",
        text: "y",
      }),
    })
    assert.equal(bad.status, 400)
  } finally {
    await app.close()
  }
})

test("remember trims and deduplicates tags over HTTP", async () => {
  const app = await startServer()
  try {
    const remembered = await fetch(`${app.baseUrl}/v1/remember`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ownerId: "user-1",
        kind: "convention",
        title: "发布标签",
        text: "发布使用 release 分支",
        tags: [" release ", "release"],
      }),
    })
    assert.equal(remembered.status, 200)
    const { record } = (await remembered.json()) as {
      record: { id: string; tags?: string[] }
    }
    assert.deepEqual(record.tags, ["release"])

    const recalled = await fetch(`${app.baseUrl}/v1/recall`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ownerId: "user-1", text: "发布", tags: ["release"] }),
    })
    assert.equal(recalled.status, 200)
    const { hits } = (await recalled.json()) as { hits: { record: { id: string } }[] }
    assert.ok(hits.some((hit) => hit.record.id === record.id))

    const invalid = await fetch(`${app.baseUrl}/v1/remember`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ownerId: "user-1",
        kind: "note",
        title: "空标签",
        text: "不应写入",
        tags: [" release ", "   "],
      }),
    })
    assert.equal(invalid.status, 400)
    const error = (await invalid.json()) as { error: string }
    assert.match(error.error, /tags must contain non-empty strings/)
  } finally {
    await app.close()
  }
})

test("recall rejects invalid filters with HTTP 400", async () => {
  const app = await startServer()
  try {
    const invalidFilters: Record<string, unknown>[] = [
      { limit: 0 },
      { limit: 51 },
      { limit: 1.5 },
      { limit: "ten" },
      { minConfidence: -0.1 },
      { minConfidence: 1.5 },
      { kinds: ["not-a-kind"] },
      { kinds: [""] },
      { kinds: ["note", "   "] },
      { tags: [] },
      { tags: [""] },
      { tags: ["release", "   "] },
    ]
    for (const filters of invalidFilters) {
      const response = await fetch(`${app.baseUrl}/v1/recall`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ownerId: "user-1", text: "记忆", ...filters }),
      })
      assert.equal(response.status, 400, JSON.stringify(filters))
    }

    const valid = await fetch(`${app.baseUrl}/v1/recall`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ownerId: "user-1", text: "记忆", limit: 50, minConfidence: 0 }),
    })
    assert.equal(valid.status, 200)
  } finally {
    await app.close()
  }
})

test("context validates maxChars as an integer >= 200", async () => {
  const app = await startServer()
  try {
    const invalidValues: unknown[] = [199, 0, -1, 200.5, "200", null]
    for (const maxChars of invalidValues) {
      const response = await fetch(`${app.baseUrl}/v1/context`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ownerId: "user-1", goal: "release", maxChars }),
      })
      assert.equal(response.status, 400, JSON.stringify(maxChars))
      const body = (await response.json()) as { error: string }
      assert.match(body.error, /maxChars/)
    }

    const boundary = await fetch(`${app.baseUrl}/v1/context`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ownerId: "user-1", goal: "release", maxChars: 200 }),
    })
    assert.equal(boundary.status, 200)
    const result = (await boundary.json()) as { text: string }
    assert.equal(result.text, "")
  } finally {
    await app.close()
  }
})

test("context excludes desk-injected record ids (excludeRecordIds)", async () => {
  const app = await startServer()
  try {
    const remember = async (title: string, text: string) => {
      const response = await fetch(`${app.baseUrl}/v1/remember`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ownerId: "user-1", scope: "user", kind: "preference", title, text }),
      })
      assert.equal(response.status, 200)
      return ((await response.json()) as { record: { id: string } }).record.id
    }
    const first = await remember("tone", "tone: concise replies")
    const second = await remember("format", "format: short markdown")
    const inject = (excluded?: unknown) => fetch(`${app.baseUrl}/v1/context`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ownerId: "user-1",
        goal: "tone format concise replies short markdown",
        maxChars: 4000,
        ...(excluded === undefined ? {} : { excludeRecordIds: excluded }),
      }),
    })
    const all = (await (await inject()).json()) as { userHits: { record: { id: string } }[] }
    const allIds = all.userHits.map((hit) => hit.record.id)
    assert.ok(allIds.includes(first))
    assert.ok(allIds.includes(second))

    const omitted = (await (await inject([first])).json()) as {
      userHits: { record: { id: string } }[]
    }
    const omittedIds = omitted.userHits.map((hit) => hit.record.id)
    assert.ok(!omittedIds.includes(first))
    assert.ok(omittedIds.includes(second))

    const invalid = await inject("not-an-array")
    assert.equal(invalid.status, 400)
  } finally {
    await app.close()
  }
})

test("assemble/butler returns pinned user preference plus project slice within limits", async () => {
  const app = await startServer()
  try {
    const remember = async (payload: Record<string, unknown>) => {
      const response = await fetch(`${app.baseUrl}/v1/remember`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ownerId: "user-1", ...payload }),
      })
      assert.equal(response.status, 200)
    }
    await remember({ scope: "user", kind: "preference", title: "回复风格", text: "先结论后细节" })
    await remember({
      scope: "project",
      projectId: "proj-butler",
      kind: "convention",
      title: "发布约定",
      text: "发布前跑 verify-docs",
    })
    const response = await fetch(`${app.baseUrl}/v1/assemble/butler`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ownerId: "user-1",
        projectId: "proj-butler",
        threadId: "thread-1",
        query: "发布约定",
        limits: { maxChars: 800, maxRecords: 2, sessionSnippets: 2 },
      }),
    })
    assert.equal(response.status, 200)
    const body = (await response.json()) as {
      slices: { recordId: string; kind: string; scope: string; title: string; text: string }[]
      degraded: boolean
    }
    assert.equal(body.degraded, false)
    assert.ok(body.slices.length <= 2)
    assert.ok(body.slices.some((slice) => slice.kind === "preference" && slice.scope === "user"))
    assert.ok(body.slices.some((slice) => slice.kind === "convention" && slice.scope === "project"))

    const emptyQuery = await fetch(`${app.baseUrl}/v1/assemble/butler`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ownerId: "user-1", query: "" }),
    })
    assert.equal(emptyQuery.status, 200)
    const pinned = (await emptyQuery.json()) as { slices: { kind: string }[] }
    assert.ok(pinned.slices.some((slice) => slice.kind === "preference"))

    for (const limits of [{ maxChars: 10 }, { maxRecords: 0 }, { maxChars: "800" }]) {
      const invalid = await fetch(`${app.baseUrl}/v1/assemble/butler`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ownerId: "user-1", limits }),
      })
      assert.equal(invalid.status, 400, JSON.stringify(limits))
    }
  } finally {
    await app.close()
  }
})

test("remember rejects invalid kind and sensitivity with HTTP 400", async () => {
  const app = await startServer()
  try {
    const invalidWrites: Record<string, unknown>[] = [
      { kind: "not-a-kind", title: "title", text: "text" },
      { kind: "note", title: "title", text: "text", sensitivity: "top-secret" },
    ]
    for (const write of invalidWrites) {
      const response = await fetch(`${app.baseUrl}/v1/remember`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ownerId: "user-1", ...write }),
      })
      assert.equal(response.status, 400, JSON.stringify(write))
      const body = (await response.json()) as { error: string }
      assert.match(body.error, /invalid (kind|sensitivity)/)
    }

    const boundary = await fetch(`${app.baseUrl}/v1/remember`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ownerId: "user-1",
        kind: "note",
        title: "title",
        text: "text",
        sensitivity: "secret",
      }),
    })
    assert.equal(boundary.status, 200)
    const body = (await boundary.json()) as { record: { kind: string; sensitivity: string } }
    assert.equal(body.record.kind, "note")
    assert.equal(body.record.sensitivity, "secret")
  } finally {
    await app.close()
  }
})

test("remember with supersedes retires the old record and hides it from default recall", async () => {
  const app = await startServer()
  try {
    const client = new AgentRagHttpClient({ baseUrl: app.baseUrl, ownerId: "user-1" })
    const old = await client.remember({
      scope: "user",
      kind: "convention",
      title: "发布旧约定",
      text: "发布使用 old 分支",
    })
    assert.equal(old.validTo, undefined)

    const replacement = await client.remember({
      scope: "user",
      kind: "convention",
      title: "发布新约定",
      text: "发布使用 new 分支",
      supersedes: [old.id],
    })
    assert.deepEqual(replacement.supersedes, [old.id])

    const storedOld = await app.service.client.get(old.id)
    assert.ok(storedOld?.validTo, "old record must get validTo")

    const hits = await client.recall({ text: "发布" })
    assert.deepEqual(
      hits.map((hit) => hit.record.id),
      [replacement.id],
    )
  } finally {
    await app.close()
  }
})

test("remember rejects invalid supersedes shapes with HTTP 400", async () => {
  const app = await startServer()
  try {
    const invalidSupersedes: { name: string; value: unknown }[] = [
      { name: "not an array", value: "mem_old" },
      { name: "contains an empty string", value: [""] },
      { name: "contains a blank string", value: ["   "] },
      { name: "contains a non-string", value: ["mem_old", 42] },
    ]
    for (const invalid of invalidSupersedes) {
      const response = await fetch(`${app.baseUrl}/v1/remember`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ownerId: "user-1",
          kind: "note",
          title: "非法 supersedes",
          text: "不应写入",
          supersedes: invalid.value,
        }),
      })
      assert.equal(response.status, 400, invalid.name)
      const body = (await response.json()) as { error: string }
      assert.match(body.error, /supersedes/, invalid.name)
    }
    assert.equal((await app.service.stats()).total, 0)
  } finally {
    await app.close()
  }
})

test("reportTask validates items before writing task or item records", async () => {
  const app = await startServer()
  try {
    const client = new AgentRagHttpClient({ baseUrl: app.baseUrl, ownerId: "user-1" })
    const projectId = "proj-report-item-validation"

    const invalidReports: { name: string; keyword: string; body: Record<string, unknown> }[] = [
      {
        name: "items is not an array",
        keyword: "invaliditemsarray",
        body: {
          taskId: "task-invalid-items-array",
          goal: "无效 items 数组",
          summary: "invaliditemsarray should not be written",
          status: "completed",
          items: "not-an-array",
        },
      },
      {
        name: "item is not an object",
        keyword: "invaliditemobject",
        body: {
          taskId: "task-invalid-item-object",
          goal: "无效 item 对象",
          summary: "invaliditemobject should not be written",
          status: "completed",
          items: ["not-an-object"],
        },
      },
      {
        name: "item kind is outside the task item kinds",
        keyword: "invaliditemkind",
        body: {
          taskId: "task-invalid-item-kind",
          goal: "无效 kind",
          summary: "invaliditemkind should not be written",
          status: "completed",
          items: [
            {
              kind: "preference",
              title: "不允许的 kind",
              text: "invaliditemkind should not be written",
            },
          ],
        },
      },
      {
        name: "item title is blank after trimming",
        keyword: "blankitemtitle",
        body: {
          taskId: "task-blank-item-title",
          goal: "空白 title",
          summary: "blankitemtitle should not be written",
          status: "completed",
          items: [
            {
              kind: "convention",
              title: "   ",
              text: "blankitemtitle should not be written",
            },
          ],
        },
      },
      {
        name: "item text is missing",
        keyword: "missingitemtext",
        body: {
          taskId: "task-missing-item-text",
          goal: "缺少 text",
          summary: "missingitemtext should not be written",
          status: "completed",
          items: [{ kind: "convention", title: "缺少 text 的条目" }],
        },
      },
    ]

    for (const invalid of invalidReports) {
      const response = await fetch(`${app.baseUrl}/v1/tasks/report`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ownerId: "user-1", projectId, ...invalid.body }),
      })
      assert.equal(response.status, 400, invalid.name)
      const payload = (await response.json()) as { error: string }
      assert.match(payload.error, /items|kind|title|text/, invalid.name)

      const hits = await client.recall({ projectId, text: invalid.keyword })
      assert.equal(hits.length, 0, `${invalid.name} must not be recalled`)
      assert.equal((await client.stats()).total, 0, `${invalid.name} must not write records`)
    }

    const validResponse = await fetch(`${app.baseUrl}/v1/tasks/report`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ownerId: "user-1",
        projectId,
        taskId: "task-valid-items",
        goal: "合法 items",
        summary: "validsummary should be written",
        status: "completed",
        items: [
          {
            kind: "decision",
            title: "合法条目",
            text: "validitem should be written",
          },
        ],
      }),
    })
    assert.equal(validResponse.status, 200)
    const valid = (await validResponse.json()) as { written: number; issues: string[] }
    assert.equal(valid.written, 2)
    assert.deepEqual(valid.issues, [])

    const summaryHits = await client.recall({ projectId, text: "validsummary" })
    assert.equal(summaryHits.length, 1)
    assert.equal(summaryHits[0]?.record.kind, "task_summary")

    const itemHits = await client.recall({ projectId, text: "validitem" })
    assert.equal(itemHits.length, 1)
    assert.equal(itemHits[0]?.record.title, "合法条目")
    assert.equal((await client.stats()).total, 2)
  } finally {
    await app.close()
  }
})

test("rejects malformed task tests and occurredAt without writing", async () => {
  const app = await startServer()
  try {
    const projectId = (
      await app.service.resolveProject({ remoteUrl: "git@github.com:acme/task-validation.git" })
    ).projectId
    const post = (extra: Record<string, unknown>) =>
      fetch(`${app.baseUrl}/v1/tasks/report`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ownerId: "user-1",
          projectId,
          taskId: "task-bad",
          goal: "校验",
          summary: "summary",
          status: "completed",
          ...extra,
        }),
      })

    assert.equal((await post({ tests: { passed: true } })).status, 400)
    assert.equal(
      (await post({ tests: { command: "pnpm test", passed: "yes" } })).status,
      400,
    )
    assert.equal(
      (await post({ tests: { command: "pnpm test", passed: true, summary: 1 } })).status,
      400,
    )
    assert.equal((await post({ occurredAt: "not-a-date" })).status, 400)
    assert.equal((await app.service.stats()).total, 0)

    const valid = await post({ tests: { command: "pnpm test", passed: true } })
    assert.equal(valid.status, 200)
    const body = (await valid.json()) as { written: number; issues: string[] }
    assert.equal(body.written, 1)
    assert.deepEqual(body.issues, [])
  } finally {
    await app.close()
  }
})

test("rejects malformed session facts and profile without writing", async () => {
  const app = await startServer()
  try {
    const post = (extra: Record<string, unknown>) =>
      fetch(`${app.baseUrl}/v1/sessions/report`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ownerId: "user-1",
          sessionId: "session-bad",
          summary: "summary",
          ...extra,
        }),
      })

    assert.equal((await post({ facts: [{ title: "", text: "x" }] })).status, 400)
    assert.equal((await post({ facts: [{ title: "t", text: "   " }] })).status, 400)
    assert.equal(
      (await post({ facts: [{ title: "t", text: "x", kind: "bogus" }] })).status,
      400,
    )
    assert.equal(
      (await post({ facts: [{ title: "t", text: "x", confidence: 2 }] })).status,
      400,
    )
    assert.equal(
      (await post({ facts: [{ title: "t", text: "x", sensitivity: "open" }] })).status,
      400,
    )
    assert.equal(
      (await post({ profile: { preferences: ["ok", 1] } })).status,
      400,
    )
    assert.equal(
      (await post({ profile: { relationships: [{ name: "", relation: "同事" }] } })).status,
      400,
    )
    assert.equal((await post({ occurredAt: "nope" })).status, 400)
    assert.equal((await app.service.stats()).total, 0)

    const valid = await post({
      profile: { displayName: "小王", preferences: ["中文回复"] },
      facts: [{ title: "发布分支", text: "固定 release", kind: "convention" }],
    })
    assert.equal(valid.status, 200)
    const body = (await valid.json()) as { written: number; issues: string[] }
    assert.equal(body.written, 2)
    assert.deepEqual(body.issues, [])
  } finally {
    await app.close()
  }
})

test("bound owner rejects a different ownerId in body and feedback query", async () => {
  const app = await startServer("secret", { ownerId: "user-1" })
  try {
    const request = (path: string, body?: Record<string, unknown>) =>
      fetch(`${app.baseUrl}${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          authorization: "Bearer secret",
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })

    const mismatched = await request("/v1/recall", { ownerId: "user-2", text: "x" })
    assert.equal(mismatched.status, 403)

    const mismatchedQuery = await request("/v1/feedback?ownerId=user-2")
    assert.equal(mismatchedQuery.status, 403)

    const explicit = await request("/v1/recall", { ownerId: "user-1", text: "" })
    assert.equal(explicit.status, 200)

    const omitted = await request("/v1/context", { goal: "x" })
    assert.equal(omitted.status, 200)
  } finally {
    await app.close()
  }
})

test("later session reports keep profile fields they did not resend", async () => {
  const app = await startServer()
  try {
    const post = (body: Record<string, unknown>) =>
      fetch(`${app.baseUrl}/v1/sessions/report`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ownerId: "user-1", ...body }),
      })

    const first = await post({
      sessionId: "session-1",
      summary: "第一次",
      profile: {
        displayName: "小王",
        preferences: ["中文回复"],
        commitments: ["周五前给结论"],
        relationships: [{ name: "小李", relation: "同事" }],
      },
    })
    assert.equal(first.status, 200)

    const second = await post({ sessionId: "session-2", summary: "第二次，只给摘要" })
    assert.equal(second.status, 200)

    const hits = await app.service.recall({ ownerId: "user-1", text: "中文回复" })
    assert.equal(hits.length, 1)
    assert.equal(hits[0]?.record.kind, "profile")
    assert.match(hits[0]?.record.text ?? "", /中文回复/)
    assert.match(hits[0]?.record.text ?? "", /小李/)
    assert.equal((await app.service.stats()).total, 1)
  } finally {
    await app.close()
  }
})

test("POST /v1/recall forwards trackAccess and rankBy=salience and validates both", async () => {
  const app = await startServer()
  try {
    const post = (path: string, body: Record<string, unknown>) =>
      fetch(`${app.baseUrl}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      })

    const high = await post("/v1/remember", {
      ownerId: "user-1",
      kind: "preference",
      title: "部署规范-高置信",
      text: "部署规范：优先走灰度发布流程",
      confidence: 0.95,
    })
    assert.equal(high.status, 200)

    const low = await post("/v1/remember", {
      ownerId: "user-1",
      kind: "preference",
      title: "部署规范-低置信",
      text: "部署规范：临时跳过灰度直接发版",
      confidence: 0.2,
    })
    assert.equal(low.status, 200)

    // 开启 trackAccess 召回高置信记录，验证访问计数写回
    const tracked = await post("/v1/recall", {
      ownerId: "user-1",
      text: "部署规范",
      trackAccess: true,
    })
    assert.equal(tracked.status, 200)
    const trackedBody = (await tracked.json()) as {
      hits: Array<{ record: { title: string; facts?: { accessCount?: number } } }>
    }
    assert.equal(trackedBody.hits.length, 2)

    // 再用 rankBy="salience" 召回，高置信且已累加访问计数的记录排在首位，且能读到递增后的 accessCount
    const salient = await post("/v1/recall", {
      ownerId: "user-1",
      text: "部署规范",
      rankBy: "salience",
    })
    assert.equal(salient.status, 200)
    const salientBody = (await salient.json()) as {
      hits: Array<{ record: { title: string; facts?: { accessCount?: number } } }>
    }
    assert.equal(salientBody.hits[0]?.record.title, "部署规范-高置信")
    assert.equal(salientBody.hits[0]?.record.facts?.accessCount, 1)

    // 非法 rankBy 与非布尔 trackAccess 返回 400
    const badRank = await post("/v1/recall", {
      ownerId: "user-1",
      text: "部署规范",
      rankBy: "unknown",
    })
    assert.equal(badRank.status, 400)

    const badTrack = await post("/v1/recall", {
      ownerId: "user-1",
      text: "部署规范",
      trackAccess: "yes",
    })
    assert.equal(badTrack.status, 400)
  } finally {
    await app.close()
  }
})

test("GET /v1/audit/conflicts lists same-slot active duplicates for owner", async () => {
  const app = await startServer()
  try {
    await app.service.remember({
      ownerId: "user-1",
      scope: "user",
      kind: "preference",
      title: "回复风格",
      text: "简洁",
    })
    await app.service.remember({
      ownerId: "user-1",
      scope: "user",
      kind: "preference",
      title: "回复风格",
      text: "详细",
    })
    const response = await fetch(`${app.baseUrl}/v1/audit/conflicts?ownerId=user-1`)
    assert.equal(response.status, 200)
    const body = (await response.json()) as {
      scanned: number
      groups: Array<{ kind: string; title: string; recordIds: string[] }>
    }
    assert.equal(body.scanned, 2)
    assert.equal(body.groups.length, 1)
    assert.equal(body.groups[0]?.recordIds.length, 2)
  } finally {
    await app.close()
  }
})

