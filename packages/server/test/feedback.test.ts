import assert from "node:assert/strict"
import type { AddressInfo } from "node:net"
import { test } from "node:test"
import { InMemoryProjectRegistry } from "@agent-rag/core"
import { InMemoryTextStore } from "@agent-rag/store-text"
import { createHttpServer } from "../src/http-server.ts"
import { AgentRagService } from "../src/service.ts"

interface RunningServer {
  readonly baseUrl: string
  readonly service: AgentRagService
  close(): Promise<void>
}

async function startServer(): Promise<RunningServer> {
  const service = new AgentRagService({
    store: new InMemoryTextStore(),
    registry: new InMemoryProjectRegistry(),
    defaultOwnerId: "user-1",
    defaultClient: "test",
  })
  const server = createHttpServer({ service })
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

function post(url: string, body: unknown): Promise<Response> {
  return fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  })
}

async function confirmedRecord(service: AgentRagService) {
  return service.remember({
    ownerId: "user-1",
    kind: "convention",
    title: "发布分支",
    text: "发布固定使用 release 分支",
  })
}

test("service rejects feedback for candidates and unknown records", async () => {
  const service = new AgentRagService({
    store: new InMemoryTextStore(),
    registry: new InMemoryProjectRegistry(),
    defaultOwnerId: "user-1",
    defaultClient: "test",
  })
  await service.reportSession({
    ownerId: "user-1",
    sessionId: "session-1",
    summary: "会话摘要",
    facts: [{ title: "回复偏好", text: "用户喜欢中文回复" }],
  })
  const [candidate] = await service.recall({
    ownerId: "user-1",
    text: "中文回复",
    includeCandidates: true,
  })
  assert.equal(candidate?.record.status, "candidate")
  assert.equal(
    (await service.recall({ ownerId: "user-1", text: "中文回复" })).length,
    0,
    "candidates stay out of default recall",
  )

  await assert.rejects(
    service.recordFeedback({
      ownerId: "user-1",
      recordId: candidate.record.id,
      surface: "recall",
      action: "shown",
    }),
    /candidate and cannot receive feedback/,
  )
  await assert.rejects(
    service.recordFeedback({
      ownerId: "user-1",
      recordId: "mem-missing",
      surface: "recall",
      action: "shown",
    }),
    /not found/,
  )
  await assert.rejects(
    service.recordFeedback({
      ownerId: "user-2",
      recordId: (await confirmedRecord(service)).id,
      surface: "recall",
      action: "shown",
    }),
    /another owner/,
  )
  assert.equal((await service.feedbackStats({ ownerId: "user-1" })).total, 0)
})

test("feedback writes are idempotent and do not touch the memory index", async () => {
  const service = new AgentRagService({
    store: new InMemoryTextStore(),
    registry: new InMemoryProjectRegistry(),
    defaultOwnerId: "user-1",
    defaultClient: "test",
  })
  const record = await confirmedRecord(service)
  const event = {
    ownerId: "user-1",
    recordId: record.id,
    surface: "recall" as const,
    action: "adopted" as const,
    query: "发布分支",
    reason: "owner 采用了这条约定",
    client: "dsh-wfxm",
    occurredAt: "2026-11-30T10:00:00.000Z",
  }

  assert.deepEqual(await service.recordFeedback(event), { accepted: 1, duplicates: 0 })
  assert.deepEqual(await service.recordFeedback(event), { accepted: 0, duplicates: 1 })
  assert.deepEqual(
    await service.recordFeedback([
      { ...event, action: "referenced", occurredAt: "2026-11-30T10:01:00.000Z" },
      { ...event, action: "corrected", occurredAt: "2026-11-30T10:02:00.000Z" },
    ]),
    { accepted: 2, duplicates: 0 },
  )

  assert.deepEqual(await service.feedbackStats({ ownerId: "user-1" }), {
    total: 3,
    byAction: { adopted: 1, referenced: 1, corrected: 1 },
    bySurface: { recall: 3 },
  })
  const events = await service.listFeedback({ ownerId: "user-1", action: "adopted" })
  assert.equal(events.length, 1)
  assert.equal(events[0]?.sourceClient, "dsh-wfxm")
  assert.equal(events[0]?.query, "发布分支")

  // Feedback is an audit log: the knowledge store still has exactly one record.
  assert.equal((await service.stats()).total, 1)
  assert.equal((await service.recall({ ownerId: "user-1", text: "发布" })).length, 1)
})

test("HTTP feedback endpoints accept single and batch writes and expose stats", async () => {
  const app = await startServer()
  try {
    const record = await confirmedRecord(app.service)
    const event = {
      ownerId: "user-1",
      recordId: record.id,
      surface: "recall",
      action: "shown",
      occurredAt: "2026-11-30T10:00:00.000Z",
    }

    const single = await post(`${app.baseUrl}/v1/feedback`, event)
    assert.equal(single.status, 200)
    assert.deepEqual(await single.json(), { accepted: 1, duplicates: 0 })

    const retry = await post(`${app.baseUrl}/v1/feedback`, event)
    assert.deepEqual(await retry.json(), { accepted: 0, duplicates: 1 })

    const batch = await post(`${app.baseUrl}/v1/feedback`, {
      events: [
        {
          ...event,
          action: "referenced",
          occurredAt: "2026-11-30T10:01:00.000Z",
        },
        {
          ...event,
          surface: "inject",
          action: "ignored",
          occurredAt: "2026-11-30T10:02:00.000Z",
        },
      ],
    })
    assert.equal(batch.status, 200)
    assert.deepEqual(await batch.json(), { accepted: 2, duplicates: 0 })

    const listed = await fetch(`${app.baseUrl}/v1/feedback?ownerId=user-1&surface=inject`)
    assert.equal(listed.status, 200)
    const listedBody = (await listed.json()) as { events: { action: string }[] }
    assert.deepEqual(listedBody.events.map((entry) => entry.action), ["ignored"])

    const stats = await fetch(`${app.baseUrl}/v1/feedback/stats?ownerId=user-1`)
    assert.equal(stats.status, 200)
    assert.deepEqual(await stats.json(), {
      total: 3,
      byAction: { shown: 1, referenced: 1, ignored: 1 },
      bySurface: { recall: 2, inject: 1 },
    })

    const combined = await fetch(`${app.baseUrl}/v1/stats?byFeedback=true`)
    assert.equal(combined.status, 200)
    const combinedBody = (await combined.json()) as {
      total: number
      feedback?: { total: number; byAction: Record<string, number> }
    }
    assert.equal(combinedBody.total, 1)
    assert.deepEqual(combinedBody.feedback, {
      total: 3,
      byAction: { shown: 1, referenced: 1, ignored: 1 },
      bySurface: { recall: 2, inject: 1 },
    })

    const plain = await fetch(`${app.baseUrl}/v1/stats`)
    assert.equal("feedback" in ((await plain.json()) as Record<string, unknown>), false)
  } finally {
    await app.close()
  }
})

test("HTTP feedback rejects malformed events with 400 and writes nothing", async () => {
  const app = await startServer()
  try {
    const record = await confirmedRecord(app.service)
    const base = {
      ownerId: "user-1",
      recordId: record.id,
      surface: "recall",
      action: "shown",
    }

    const invalidBodies: { name: string; body: unknown }[] = [
      { name: "unknown action", body: { ...base, action: "liked" } },
      { name: "unknown surface", body: { ...base, surface: "chat" } },
      { name: "missing recordId", body: { ...base, recordId: undefined } },
      { name: "batch is not an array", body: { events: "nope" } },
      { name: "batch item is not an object", body: { events: ["nope"] } },
      { name: "missing record", body: { ...base, recordId: "mem-missing" } },
    ]
    for (const invalid of invalidBodies) {
      const response = await post(`${app.baseUrl}/v1/feedback`, invalid.body)
      assert.equal(response.status, 400, invalid.name)
    }
    assert.equal((await app.service.feedbackStats({ ownerId: "user-1" })).total, 0)

    const badFilter = await fetch(`${app.baseUrl}/v1/feedback?ownerId=user-1&action=liked`)
    assert.equal(badFilter.status, 400)
    const badLimit = await fetch(`${app.baseUrl}/v1/feedback?ownerId=user-1&limit=0`)
    assert.equal(badLimit.status, 400)
  } finally {
    await app.close()
  }
})
