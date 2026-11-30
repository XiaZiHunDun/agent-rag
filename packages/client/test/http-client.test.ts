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
