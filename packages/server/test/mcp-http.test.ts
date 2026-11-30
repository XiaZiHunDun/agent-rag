import assert from "node:assert/strict"
import type { AddressInfo } from "node:net"
import { test } from "node:test"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { InMemoryProjectRegistry } from "@agent-rag/core"
import { InMemoryTextStore } from "@agent-rag/store-text"
import { createHttpServer } from "../src/http-server.ts"
import { AgentRagService } from "../src/service.ts"

const TOKEN = "mcp-http-token"

async function startServer(): Promise<{
  baseUrl: string
  close(): Promise<void>
}> {
  const service = new AgentRagService({
    store: new InMemoryTextStore(),
    registry: new InMemoryProjectRegistry(),
    defaultOwnerId: "user-1",
    defaultClient: "mcp-http-test",
  })
  const server = createHttpServer({
    service,
    token: TOKEN,
    ownerId: "user-1",
    mcp: true,
  })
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

test("serves MCP over Streamable HTTP with the shared service", async () => {
  const app = await startServer()
  const transport = new StreamableHTTPClientTransport(new URL(`${app.baseUrl}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${TOKEN}` } },
  })
  const client = new Client({ name: "http-mcp-test", version: "0.0.0" })

  try {
    await client.connect(transport)

    const { tools } = await client.listTools()
    const recall = tools.find((tool) => tool.name === "memory_recall")
    assert.equal(recall?.annotations?.readOnlyHint, true)
    const remember = tools.find((tool) => tool.name === "memory_remember")
    assert.equal(remember?.annotations?.destructiveHint, false)

    await client.callTool({
      name: "memory_remember",
      arguments: { kind: "preference", title: "回复风格", text: "先结论，后细节。" },
    })

    const recalled = await client.callTool({
      name: "memory_recall",
      arguments: { text: "回复风格" },
    })
    const hits = (recalled.structuredContent as { hits: { title: string }[] }).hits
    assert.ok(hits.some((hit) => hit.title === "回复风格"))

    const context = await client.callTool({
      name: "memory_context",
      arguments: { goal: "回复风格" },
    })
    const structured = context.structuredContent as {
      text: string
      entries: number
      usedChars: number
    }
    assert.ok(structured.text.includes("回复风格"))
    assert.ok(structured.entries >= 1)
    assert.ok(structured.usedChars > 0)

    const stats = await client.callTool({ name: "memory_stats", arguments: {} })
    const total = (stats.structuredContent as { total: number }).total
    assert.ok(total >= 1)
  } finally {
    await client.close()
    await app.close()
  }
})

test("MCP HTTP endpoint requires the token and only accepts POST", async () => {
  const app = await startServer()
  try {
    const unauthorized = await fetch(`${app.baseUrl}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    })
    assert.equal(unauthorized.status, 401)

    const get = await fetch(`${app.baseUrl}/mcp`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    })
    assert.equal(get.status, 405)
    const payload = (await get.json()) as { error: { message: string } }
    assert.match(payload.error.message, /Method not allowed/)
  } finally {
    await app.close()
  }
})
