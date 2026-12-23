import assert from "node:assert/strict"
import { test } from "node:test"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import {
  InMemoryProjectRegistry,
  type MemoryHit,
  type MemoryQuery,
} from "@agent-rag/core"
import { InMemoryTextStore } from "@agent-rag/store-text"
import { createMcpServer, type McpMemoryBackend } from "../src/mcp-server.ts"
import { AgentRagService } from "../src/service.ts"

function textOf(result: Awaited<ReturnType<Client["callTool"]>>): string {
  const content = result.content as readonly { type: string; text?: string }[]
  return content.map((block) => block.text ?? "").join("\n")
}

test("mcp server exposes memory tools and shares the service state", async () => {
  const service = new AgentRagService({
    store: new InMemoryTextStore(),
    registry: new InMemoryProjectRegistry(),
    defaultOwnerId: "user-1",
    defaultClient: "mcp-test",
  })
  const project = await service.resolveProject({
    remoteUrl: "git@github.com:XiaZiHunDun/agent-rag.git",
  })
  await service.remember({
    ownerId: "user-1",
    kind: "preference",
    title: "回复风格",
    text: "先结论，后细节。",
  })

  const server = createMcpServer({
    service,
    defaultOwnerId: "user-1",
    defaultProjectId: project.projectId,
    defaultClient: "mcp-test",
  })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)

  const client = new Client({ name: "test-client", version: "0.0.0" })
  await client.connect(clientTransport)

  try {
    const { tools } = await client.listTools()
    const names = tools.map((tool) => tool.name).sort()
    assert.deepEqual(names, [
      "memory_context",
      "memory_expire",
      "memory_feedback",
      "memory_history",
      "memory_list_forgotten",
      "memory_recall",
      "memory_remember",
      "memory_report_session",
      "memory_report_task",
      "memory_restore",
      "memory_revise",
      "memory_stats",
      "project_resolve",
    ])

    const recallTool = tools.find((tool) => tool.name === "memory_recall")
    assert.ok(recallTool)
    const kindsSchema = (
      recallTool.inputSchema as {
        properties?: { kinds?: { items?: { enum?: string[] } } }
      }
    ).properties?.kinds
    assert.ok(kindsSchema?.items?.enum?.includes("note"))

    const context = await client.callTool({
      name: "memory_context",
      arguments: { goal: "发布分支" },
    })
    assert.ok(textOf(context).includes("## 用户记忆"))

    const reported = await client.callTool({
      name: "memory_report_task",
      arguments: {
        taskId: "task-mcp-1",
        goal: "发布准备",
        summary: "补充发布脚本。",
        status: "completed",
        items: [{ kind: "convention", title: "发布分支", text: "固定使用 release 分支。" }],
      },
    })
    const report = JSON.parse(textOf(reported)) as { projectId: string; written: number }
    assert.equal(report.projectId, project.projectId)
    assert.ok(report.written >= 2)

    const recall = await client.callTool({
      name: "memory_recall",
      arguments: { text: "发布分支" },
    })
    const hits = JSON.parse(textOf(recall)) as { title: string }[]
    assert.ok(hits.some((hit) => hit.title === "发布分支"))

    const stats = await client.callTool({ name: "memory_stats", arguments: {} })
    const parsed = JSON.parse(textOf(stats)) as { total: number }
    assert.ok(parsed.total >= 3)
  } finally {
    await client.close()
    await server.close()
  }
})

test("mcp memory_recall forwards tags, minConfidence and includeExpired", async () => {
  const service = new AgentRagService({
    store: new InMemoryTextStore(),
    registry: new InMemoryProjectRegistry(),
    defaultOwnerId: "user-1",
    defaultClient: "mcp-test",
  })
  await service.remember({
    ownerId: "user-1",
    kind: "convention",
    title: "发布标签",
    text: "发布使用 release",
    tags: ["release"],
    confidence: 0.9,
  })
  await service.remember({
    ownerId: "user-1",
    kind: "note",
    title: "发布低置信",
    text: "发布实验",
    confidence: 0.2,
  })
  await service.remember({
    ownerId: "user-1",
    kind: "note",
    title: "发布过期",
    text: "发布旧流程",
    validTo: "2020-01-01T00:00:00.000Z",
  })

  const server = createMcpServer({
    service,
    defaultOwnerId: "user-1",
    defaultClient: "mcp-test",
  })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  const client = new Client({ name: "test-client", version: "0.0.0" })
  await client.connect(clientTransport)

  try {
    const titles = async (args: Record<string, unknown>): Promise<string[]> => {
      const result = await client.callTool({ name: "memory_recall", arguments: args })
      return (JSON.parse(textOf(result)) as { title: string }[]).map((hit) => hit.title)
    }

    assert.deepEqual(await titles({ text: "发布", tags: ["release"] }), ["发布标签"])
    assert.deepEqual(await titles({ text: "发布", minConfidence: 0.5 }), ["发布标签"])
    assert.ok(!(await titles({ text: "发布" })).includes("发布过期"))
    assert.ok((await titles({ text: "发布", includeExpired: true })).includes("发布过期"))
  } finally {
    await client.close()
    await server.close()
  }
})

test("mcp memory_stats returns byKind and bySource only when requested", async () => {
  const service = new AgentRagService({
    store: new InMemoryTextStore(),
    registry: new InMemoryProjectRegistry(),
    defaultOwnerId: "user-1",
    defaultClient: "mcp-test",
  })
  await service.remember({
    ownerId: "user-1",
    kind: "note",
    title: "统计备注",
    text: "统计备注内容",
  })
  await service.remember({
    ownerId: "user-1",
    kind: "decision",
    title: "统计决策",
    text: "统计决策内容",
  })

  const server = createMcpServer({ service, defaultOwnerId: "user-1" })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  const client = new Client({ name: "test-client", version: "0.0.0" })
  await client.connect(clientTransport)

  try {
    const stats = async (args: Record<string, unknown>): Promise<Record<string, unknown>> => {
      const result = await client.callTool({ name: "memory_stats", arguments: args })
      return JSON.parse(textOf(result)) as Record<string, unknown>
    }

    const plain = await stats({})
    assert.equal(plain.total, 2)
    assert.ok(plain.byScope)
    assert.equal("byKind" in plain, false)
    assert.equal("bySource" in plain, false)

    const byKind = await stats({ byKind: true })
    assert.deepEqual(byKind.byKind, { note: 1, decision: 1 })
    assert.equal("bySource" in byKind, false)

    const bySource = await stats({ bySource: true })
    assert.deepEqual(bySource.bySource, { "mcp-test": 2 })
    assert.equal("byKind" in bySource, false)

    const both = await stats({ byKind: true, bySource: true })
    assert.deepEqual(both.byKind, { note: 1, decision: 1 })
    assert.deepEqual(both.bySource, { "mcp-test": 2 })

    const disabled = await stats({ byKind: false, bySource: false })
    assert.equal("byKind" in disabled, false)
    assert.equal("bySource" in disabled, false)
  } finally {
    await client.close()
    await server.close()
  }
})

test("mcp memory_recall trims and deduplicates kinds and tags", async () => {
  const service = new AgentRagService({
    store: new InMemoryTextStore(),
    registry: new InMemoryProjectRegistry(),
    defaultOwnerId: "user-1",
    defaultClient: "mcp-test",
  })
  await service.remember({
    ownerId: "user-1",
    kind: "note",
    title: "发布约定",
    text: "发布使用 release 分支",
    tags: ["release"],
  })

  const server = createMcpServer({ service, defaultOwnerId: "user-1" })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  const client = new Client({ name: "test-client", version: "0.0.0" })
  await client.connect(clientTransport)

  try {
    const result = await client.callTool({
      name: "memory_recall",
      arguments: {
        text: "发布",
        kinds: [" note ", "note"],
        tags: [" release ", "release"],
      },
    })
    assert.notEqual(result.isError, true)
    const hits = JSON.parse(textOf(result)) as { title: string }[]
    assert.deepEqual(hits.map((hit) => hit.title), ["发布约定"])

    for (const args of [
      { text: "发布", tags: ["release", "   "] },
      { text: "发布", kinds: ["note", "   "] },
    ]) {
      const invalid = await client.callTool({ name: "memory_recall", arguments: args })
      assert.equal(invalid.isError, true, JSON.stringify(args))
      assert.match(textOf(invalid), /invalid kind|non-empty/i)
    }
  } finally {
    await client.close()
    await server.close()
  }
})

test("mcp memory_remember trims and deduplicates tags for memory_recall", async () => {
  const service = new AgentRagService({
    store: new InMemoryTextStore(),
    registry: new InMemoryProjectRegistry(),
    defaultOwnerId: "user-1",
    defaultClient: "mcp-test",
  })
  const server = createMcpServer({ service, defaultOwnerId: "user-1" })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  const client = new Client({ name: "test-client", version: "0.0.0" })
  await client.connect(clientTransport)

  try {
    const remembered = await client.callTool({
      name: "memory_remember",
      arguments: {
        kind: "convention",
        title: "发布标签",
        text: "发布使用 release 分支",
        tags: [" release ", "release"],
      },
    })
    assert.notEqual(remembered.isError, true)
    const record = JSON.parse(textOf(remembered)) as { id: string; tags?: string[] }
    assert.deepEqual(record.tags, ["release"])

    const recalled = await client.callTool({
      name: "memory_recall",
      arguments: { text: "发布", tags: ["release"] },
    })
    assert.notEqual(recalled.isError, true)
    const hits = JSON.parse(textOf(recalled)) as { id: string }[]
    assert.ok(hits.some((hit) => hit.id === record.id))

    const invalid = await client.callTool({
      name: "memory_remember",
      arguments: {
        kind: "note",
        title: "空标签",
        text: "不应写入",
        tags: [" release ", "   "],
      },
    })
    assert.equal(invalid.isError, true)
    assert.match(textOf(invalid), /tags must contain non-empty strings/)
  } finally {
    await client.close()
    await server.close()
  }
})

test("mcp rejects an invalid memory kind", async () => {
  const service = new AgentRagService({
    store: new InMemoryTextStore(),
    registry: new InMemoryProjectRegistry(),
    defaultOwnerId: "user-1",
    defaultClient: "mcp-test",
  })
  const server = createMcpServer({ service, defaultOwnerId: "user-1" })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  const client = new Client({ name: "test-client", version: "0.0.0" })
  await client.connect(clientTransport)

  try {
    const result = await client.callTool({
      name: "memory_recall",
      arguments: { text: "发布", kinds: ["not-a-kind"] },
    })
    assert.equal(result.isError, true)
    assert.match(textOf(result), /invalid enum value|invalid/i)
  } finally {
    await client.close()
    await server.close()
  }
})

test("mcp rejects an invalid memory kind before reaching the service", async () => {
  class CapturingStore extends InMemoryTextStore {
    searchCalls = 0

    override async search(query: MemoryQuery): Promise<readonly MemoryHit[]> {
      this.searchCalls += 1
      return super.search(query)
    }
  }

  const store = new CapturingStore()
  const service = new AgentRagService({
    store,
    registry: new InMemoryProjectRegistry(),
    defaultOwnerId: "user-1",
    defaultClient: "mcp-test",
  })
  let recallCalls = 0
  const capturingService: McpMemoryBackend = {
    inject: (request) => service.inject(request),
    recall: async (request) => {
      recallCalls += 1
      return service.recall(request)
    },
    remember: (request) => service.remember(request),
    reportTask: (request) => service.reportTask(request),
    reportSession: (request) => service.reportSession(request),
    resolveProject: (locator) => service.resolveProject(locator),
    stats: () => service.stats(),
    recordFeedback: (request) => service.recordFeedback(request),
  }
  const server = createMcpServer({ service: capturingService, defaultOwnerId: "user-1" })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  const client = new Client({ name: "test-client", version: "0.0.0" })
  await client.connect(clientTransport)

  try {
    const invalid = await client.callTool({
      name: "memory_recall",
      arguments: { text: "发布", kinds: ["not-a-kind"] },
    })
    assert.equal(invalid.isError, true)
    assert.match(textOf(invalid), /invalid kind/)
    assert.equal(recallCalls, 0, "schema rejection must not call the service")
    assert.equal(store.searchCalls, 0, "schema rejection must not reach the store")

    const trimmed = await client.callTool({
      name: "memory_recall",
      arguments: { text: "发布", kinds: [" note "] },
    })
    assert.notEqual(trimmed.isError, true)
    assert.equal(recallCalls, 1)
    assert.equal(store.searchCalls, 1)
  } finally {
    await client.close()
    await server.close()
  }
})

test("mcp memory_context forwards includeSensitive", async () => {
  const service = new AgentRagService({
    store: new InMemoryTextStore(),
    registry: new InMemoryProjectRegistry(),
    defaultOwnerId: "user-1",
    defaultClient: "mcp-test",
  })
  await service.remember({
    ownerId: "user-1",
    kind: "preference",
    title: "秘密偏好",
    text: "只给本人看",
    sensitivity: "secret",
  })

  const server = createMcpServer({ service, defaultOwnerId: "user-1" })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  const client = new Client({ name: "test-client", version: "0.0.0" })
  await client.connect(clientTransport)

  try {
    const withoutSecret = await client.callTool({
      name: "memory_context",
      arguments: { goal: "秘密偏好" },
    })
    assert.ok(!textOf(withoutSecret).includes("秘密偏好"))

    const withSecret = await client.callTool({
      name: "memory_context",
      arguments: { goal: "秘密偏好", includeSensitive: true },
    })
    assert.ok(textOf(withSecret).includes("秘密偏好"))
  } finally {
    await client.close()
    await server.close()
  }
})

test("mcp memory_context enforces maxChars as an integer >= 200", async () => {
  const service = new AgentRagService({
    store: new InMemoryTextStore(),
    registry: new InMemoryProjectRegistry(),
    defaultOwnerId: "user-1",
    defaultClient: "mcp-test",
  })
  const server = createMcpServer({ service, defaultOwnerId: "user-1" })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  const client = new Client({ name: "test-client", version: "0.0.0" })
  await client.connect(clientTransport)

  try {
    for (const maxChars of [199, 0, -1, 200.5]) {
      const result = await client.callTool({
        name: "memory_context",
        arguments: { goal: "release", maxChars },
      })
      assert.equal(result.isError, true, `maxChars ${maxChars} must be rejected`)
      assert.match(textOf(result), /maxChars|too_small|expected int/i)
    }

    const boundary = await client.callTool({
      name: "memory_context",
      arguments: { goal: "release", maxChars: 200 },
    })
    assert.notEqual(boundary.isError, true)
    assert.match(textOf(boundary), /no relevant memory/)
  } finally {
    await client.close()
    await server.close()
  }
})

test("mcp memory_report_session rejects invalid fact kind, confidence and sensitivity", async () => {
  const service = new AgentRagService({
    store: new InMemoryTextStore(),
    registry: new InMemoryProjectRegistry(),
    defaultOwnerId: "user-1",
    defaultClient: "mcp-test",
  })
  let reportSessionCalls = 0
  const capturingService: McpMemoryBackend = {
    inject: (request) => service.inject(request),
    recall: (request) => service.recall(request),
    remember: (request) => service.remember(request),
    reportTask: (request) => service.reportTask(request),
    reportSession: (request) => {
      reportSessionCalls += 1
      return service.reportSession(request)
    },
    resolveProject: (locator) => service.resolveProject(locator),
    stats: () => service.stats(),
    recordFeedback: (request) => service.recordFeedback(request),
  }
  const server = createMcpServer({ service: capturingService, defaultOwnerId: "user-1" })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  const client = new Client({ name: "test-client", version: "0.0.0" })
  await client.connect(clientTransport)

  try {
    const invalidFacts = [
      { kind: "not-a-kind", title: "title", text: "text" },
      { kind: "note", title: "title", text: "text", confidence: 1.5 },
      { kind: "note", title: "title", text: "text", sensitivity: "top-secret" },
    ]
    for (const fact of invalidFacts) {
      const result = await client.callTool({
        name: "memory_report_session",
        arguments: { sessionId: "session-invalid", summary: "摘要", facts: [fact] },
      })
      assert.equal(result.isError, true, JSON.stringify(fact))
      assert.match(textOf(result), /invalid enum value|too_big|invalid/i)
    }
    assert.equal(
      reportSessionCalls,
      0,
      "schema rejection must not call the service",
    )
  } finally {
    await client.close()
    await server.close()
  }
})

test("mcp memory_report_session persists fact confidence and sensitivity", async () => {
  const service = new AgentRagService({
    store: new InMemoryTextStore(),
    registry: new InMemoryProjectRegistry(),
    defaultOwnerId: "user-1",
    defaultClient: "mcp-test",
  })
  const server = createMcpServer({ service, defaultOwnerId: "user-1" })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  const client = new Client({ name: "test-client", version: "0.0.0" })
  await client.connect(clientTransport)

  try {
    const reported = await client.callTool({
      name: "memory_report_session",
      arguments: {
        sessionId: "session-confidence",
        summary: "确认发布约定。",
        facts: [
          {
            kind: "convention",
            title: "发布置信度",
            text: "发布固定使用 release 分支。",
            tags: [" release ", "release"],
            confidence: 0.42,
            sensitivity: "private",
          },
        ],
      },
    })
    assert.notEqual(reported.isError, true)
    const report = JSON.parse(textOf(reported)) as {
      written: number
      recordIds: string[]
    }
    const records = []
    for (const id of report.recordIds) {
      const record = await service.get(id)
      assert.ok(record)
      records.push(record)
    }
    const fact = records.find((record) => record.kind === "convention")
    assert.ok(fact, "session fact must be persisted")
    assert.equal(fact.confidence, 0.42)
    assert.equal(fact.sensitivity, "private")
    assert.deepEqual(fact.tags, ["butler", "release"])
    assert.equal(fact.text, "发布固定使用 release 分支。")
  } finally {
    await client.close()
    await server.close()
  }
})

test("mcp memory_remember exposes and forwards supersedes", async () => {
  const service = new AgentRagService({
    store: new InMemoryTextStore(),
    registry: new InMemoryProjectRegistry(),
    defaultOwnerId: "user-1",
    defaultClient: "mcp-test",
  })
  const server = createMcpServer({ service, defaultOwnerId: "user-1", defaultClient: "mcp-test" })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  const client = new Client({ name: "test-client", version: "0.0.0" })
  await client.connect(clientTransport)

  try {
    const { tools } = await client.listTools()
    const rememberTool = tools.find((tool) => tool.name === "memory_remember")
    assert.ok(rememberTool)
    const properties = (
      rememberTool.inputSchema as { properties?: Record<string, unknown> }
    ).properties
    assert.ok(properties?.["supersedes"], "memory_remember schema must expose supersedes")

    const oldResult = await client.callTool({
      name: "memory_remember",
      arguments: {
        kind: "convention",
        title: "发布旧约定",
        text: "发布使用 old 分支",
      },
    })
    const old = JSON.parse(textOf(oldResult)) as { id: string }

    const replacementResult = await client.callTool({
      name: "memory_remember",
      arguments: {
        kind: "convention",
        title: "发布新约定",
        text: "发布使用 new 分支",
        supersedes: [old.id],
      },
    })
    assert.notEqual(replacementResult.isError, true)
    const replacement = JSON.parse(textOf(replacementResult)) as {
      id: string
      supersedes?: string[]
    }
    assert.deepEqual(replacement.supersedes, [old.id])

    const storedOld = await service.client.get(old.id)
    assert.ok(storedOld?.validTo, "old record must get validTo")

    const recall = await client.callTool({
      name: "memory_recall",
      arguments: { text: "发布" },
    })
    const hits = JSON.parse(textOf(recall)) as { id: string }[]
    assert.deepEqual(
      hits.map((hit) => hit.id),
      [replacement.id],
    )
  } finally {
    await client.close()
    await server.close()
  }
})

test("mcp memory_remember rejects invalid kind and sensitivity", async () => {
  const service = new AgentRagService({
    store: new InMemoryTextStore(),
    registry: new InMemoryProjectRegistry(),
    defaultOwnerId: "user-1",
    defaultClient: "mcp-test",
  })
  const server = createMcpServer({ service, defaultOwnerId: "user-1" })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  const client = new Client({ name: "test-client", version: "0.0.0" })
  await client.connect(clientTransport)

  try {
    const invalidWrites: Record<string, unknown>[] = [
      { kind: "not-a-kind", title: "title", text: "text" },
      { kind: "note", title: "title", text: "text", sensitivity: "top-secret" },
    ]
    for (const args of invalidWrites) {
      const result = await client.callTool({ name: "memory_remember", arguments: args })
      assert.equal(result.isError, true, JSON.stringify(args))
      assert.match(textOf(result), /invalid enum value|invalid/i)
    }

    const boundary = await client.callTool({
      name: "memory_remember",
      arguments: {
        kind: "note",
        title: "title",
        text: "text",
        sensitivity: "secret",
      },
    })
    assert.notEqual(boundary.isError, true)
    const record = JSON.parse(textOf(boundary)) as { kind: string; sensitivity: string }
    assert.equal(record.kind, "note")
    assert.equal(record.sensitivity, "secret")
  } finally {
    await client.close()
    await server.close()
  }
})

function makeMcpService(): AgentRagService {
  return new AgentRagService({
    store: new InMemoryTextStore(),
    registry: new InMemoryProjectRegistry(),
    defaultOwnerId: "user-1",
    defaultClient: "mcp-test",
  })
}

test("mcp rejects malformed task tests and session facts", async () => {
  const service = makeMcpService()
  const server = createMcpServer({ service, defaultOwnerId: "user-1" })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  const client = new Client({ name: "test-client", version: "0.0.0" })
  await client.connect(clientTransport)

  try {
    const badTask = await client.callTool({
      name: "memory_report_task",
      arguments: {
        taskId: "task-bad",
        goal: "g",
        summary: "s",
        status: "completed",
        projectId: "prj_mcp_validation",
        tests: { passed: true },
      },
    })
    assert.equal(badTask.isError, true)

    const badSession = await client.callTool({
      name: "memory_report_session",
      arguments: {
        sessionId: "session-bad",
        summary: "s",
        facts: [{ title: "", text: "x" }],
      },
    })
    assert.equal(badSession.isError, true)
    assert.equal((await service.stats()).total, 0)

    const goodTask = await client.callTool({
      name: "memory_report_task",
      arguments: {
        taskId: "task-good",
        goal: "g",
        summary: "s",
        status: "completed",
        projectId: "prj_mcp_validation",
        tests: { command: "pnpm test", passed: true },
      },
    })
    assert.notEqual(goodTask.isError, true)
    assert.ok(textOf(goodTask).includes("\"written\": 1"))
  } finally {
    await client.close()
    await server.close()
  }
})

test("mcp enforces scope and projectId coherence", async () => {
  const service = makeMcpService()
  const server = createMcpServer({ service, defaultOwnerId: "user-1" })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  const client = new Client({ name: "test-client", version: "0.0.0" })
  await client.connect(clientTransport)

  try {
    const projectWithoutId = await client.callTool({
      name: "memory_recall",
      arguments: { text: "x", scope: "project" },
    })
    assert.equal(projectWithoutId.isError, true)

    const userWithProjectId = await client.callTool({
      name: "memory_recall",
      arguments: { text: "x", scope: "user", projectId: "prj_ignored" },
    })
    assert.equal(userWithProjectId.isError, true)

    const rememberUserWithProjectId = await client.callTool({
      name: "memory_remember",
      arguments: {
        kind: "note",
        title: "t",
        text: "x",
        scope: "user",
        projectId: "prj_ignored",
      },
    })
    assert.equal(rememberUserWithProjectId.isError, true)
    assert.equal((await service.stats()).total, 0)
  } finally {
    await client.close()
    await server.close()
  }
})

test("mcp memory_recall forwards trackAccess and rankBy=salience and rejects invalid values", async () => {
  const service = makeMcpService()
  const server = createMcpServer({ service, defaultOwnerId: "user-1" })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  const client = new Client({ name: "test-client", version: "0.0.0" })
  await client.connect(clientTransport)

  try {
    await service.remember({
      ownerId: "user-1",
      kind: "preference",
      title: "发布规范-高置信",
      text: "发布规范：先跑门禁再发版",
      confidence: 0.95,
    })
    await service.remember({
      ownerId: "user-1",
      kind: "preference",
      title: "发布规范-低置信",
      text: "发布规范：跳过门禁直接发版",
      confidence: 0.2,
    })

    const tracked = await client.callTool({
      name: "memory_recall",
      arguments: { text: "发布规范", trackAccess: true },
    })
    assert.notEqual(tracked.isError, true)

    const salient = await client.callTool({
      name: "memory_recall",
      arguments: { text: "发布规范", rankBy: "salience" },
    })
    assert.notEqual(salient.isError, true)
    const hits = JSON.parse(textOf(salient)) as Array<{ title: string }>
    assert.equal(hits[0]?.title, "发布规范-高置信")

    // 验证 trackAccess 确实把 accessCount 写回了底层存储
    const rawHits = await service.recall({ ownerId: "user-1", text: "发布规范" })
    assert.ok(rawHits.every((hit) => hit.record.facts?.accessCount === 1))

    // 非法 rankBy 与非布尔 trackAccess 被 MCP schema 拒绝
    const badRank = await client.callTool({
      name: "memory_recall",
      arguments: { text: "发布规范", rankBy: "invalid" },
    })
    assert.equal(badRank.isError, true)

    const badTrack = await client.callTool({
      name: "memory_recall",
      arguments: { text: "发布规范", trackAccess: "yes" },
    })
    assert.equal(badTrack.isError, true)
  } finally {
    await client.close()
    await server.close()
  }
})

