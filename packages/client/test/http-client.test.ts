import assert from "node:assert/strict"
import { test } from "node:test"
import { AgentRagHttpClient } from "../src/index.ts"

function statsClient(): { client: AgentRagHttpClient; urls: string[] } {
  const urls: string[] = []
  const client = new AgentRagHttpClient({
    baseUrl: "http://127.0.0.1:1",
    fetch: async (input) => {
      urls.push(String(input))
      return new Response(JSON.stringify({ total: 0, byScope: {} }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    },
  })
  return { client, urls }
}

test("http-client stats sends byKind/bySource query only when true", async () => {
  const { client, urls } = statsClient()

  await client.stats()
  await client.stats({ byKind: true })
  await client.stats({ bySource: true })
  await client.stats({ byKind: true, bySource: true })
  await client.stats({ byKind: false, bySource: false })

  assert.deepEqual(urls, [
    "http://127.0.0.1:1/v1/stats",
    "http://127.0.0.1:1/v1/stats?byKind=1",
    "http://127.0.0.1:1/v1/stats?bySource=1",
    "http://127.0.0.1:1/v1/stats?byKind=1&bySource=1",
    "http://127.0.0.1:1/v1/stats",
  ])
})

function forgetClient(defaultOwnerId?: string): {
  client: AgentRagHttpClient
  bodies: Record<string, unknown>[]
} {
  const bodies: Record<string, unknown>[] = []
  const client = new AgentRagHttpClient({
    baseUrl: "http://127.0.0.1:1",
    ...(defaultOwnerId === undefined ? {} : { ownerId: defaultOwnerId }),
    fetch: async (_input, init) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
      return new Response(JSON.stringify({ deleted: 1 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    },
  })
  return { client, bodies }
}

test("http-client forget keeps source/id mode global even with a default owner", async () => {
  const { client, bodies } = forgetClient("user-default")

  assert.equal(await client.forget({ source: "wfxm" }), 1)
  assert.equal(await client.forget({ id: "mem_1" }), 1)

  assert.deepEqual(bodies, [
    { source: "wfxm", confirm: true },
    { id: "mem_1", confirm: true },
  ])
})

test("http-client forget rejects explicit ownerId/projectId with source/id", async () => {
  const { client, bodies } = forgetClient("user-default")

  await assert.rejects(
    async () => client.forget({ source: "wfxm", ownerId: "user-1" }),
    /mutually exclusive/,
  )
  await assert.rejects(
    async () => client.forget({ id: "mem_1", projectId: "prj_1" }),
    /mutually exclusive/,
  )
  assert.deepEqual(bodies, [])
})
