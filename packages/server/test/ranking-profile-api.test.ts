import assert from "node:assert/strict"
import type { AddressInfo } from "node:net"
import { test } from "node:test"
import { InMemoryProjectRegistry } from "@agent-rag/core"
import { InMemoryTextStore } from "@agent-rag/store-text"
import { createHttpServer } from "../src/http-server.ts"
import { AgentRagService } from "../src/service.ts"

async function startServer() {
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

test("POST /v1/recall rankBy=feedback and GET /v1/ranking-profile use recorded feedback", async () => {
  const server = await startServer()
  try {
    for (const index of ["one", "two"]) {
      await server.service.remember({
        ownerId: "user-1",
        kind: "convention",
        title: "部署规范",
        text: `发布前先跑测试（${index}）`,
      })
    }
    const baseline = await server.service.recall({
      ownerId: "user-1",
      text: "部署规范",
      limit: 2,
    })
    assert.equal(baseline.length, 2)
    const first = baseline[0]!.record.id
    const second = baseline[1]!.record.id

    for (const recordId of [second, second]) {
      await server.service.recordFeedback({
        ownerId: "user-1",
        recordId,
        surface: "recall",
        action: "adopted",
        occurredAt: "2026-11-01T00:00:00.000Z",
      })
    }
    for (const recordId of [first, first]) {
      await server.service.recordFeedback({
        ownerId: "user-1",
        recordId,
        surface: "recall",
        action: "corrected",
        occurredAt: "2026-11-01T00:00:00.000Z",
      })
    }

    const defaultRecall = await post(`${server.baseUrl}/v1/recall`, {
      text: "部署规范",
      limit: 2,
    })
    assert.equal(defaultRecall.status, 200)
    const defaultBody = (await defaultRecall.json()) as { hits: { record: { id: string } }[] }
    assert.deepEqual(
      defaultBody.hits.map((hit) => hit.record.id),
      [first, second],
      "default score ordering is unchanged",
    )

    const ranked = await post(`${server.baseUrl}/v1/recall`, {
      text: "部署规范",
      limit: 2,
      rankBy: "feedback",
    })
    assert.equal(ranked.status, 200)
    const rankedBody = (await ranked.json()) as { hits: { record: { id: string } }[] }
    assert.deepEqual(
      rankedBody.hits.map((hit) => hit.record.id),
      [second, first],
    )

    const profileResponse = await fetch(
      `${server.baseUrl}/v1/ranking-profile?now=2026-11-01T00:00:00.000Z`,
    )
    assert.equal(profileResponse.status, 200)
    const profile = (await profileResponse.json()) as {
      entries: { recordId: string; weight: number }[]
      weights: Record<string, number>
    }
    assert.ok(profile.weights[second]! > 1)
    assert.ok(profile.weights[first]! < 1)
    assert.deepEqual(
      profile.entries.map((entry) => entry.recordId).sort(),
      [first, second].sort(),
    )
  } finally {
    await server.close()
  }
})

test("POST /v1/recall rejects unknown rankBy values", async () => {
  const server = await startServer()
  try {
    const response = await post(`${server.baseUrl}/v1/recall`, {
      text: "部署规范",
      rankBy: "unknown",
    })
    assert.equal(response.status, 400)
  } finally {
    await server.close()
  }
})
