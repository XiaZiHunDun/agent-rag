import assert from "node:assert/strict"
import { test } from "node:test"
import { InMemoryProjectRegistry } from "@agent-rag/core"
import { InMemoryTextStore } from "@agent-rag/store-text"
import { AgentRagService } from "../src/service.ts"

function createService(): AgentRagService {
  return new AgentRagService({
    store: new InMemoryTextStore(),
    registry: new InMemoryProjectRegistry(),
    defaultOwnerId: "user-1",
    defaultClient: "report-tags-test",
  })
}

test("report task item tags are trimmed and deduplicated before recall", async () => {
  const service = createService()
  const report = await service.reportTask({
    ownerId: "user-1",
    projectId: "proj-1",
    taskId: "task-tags",
    goal: "发布准备",
    summary: "补充发布约定。",
    status: "completed",
    items: [
      {
        kind: "convention",
        title: "发布分支",
        text: "发布固定使用 release 分支。",
        tags: [" release ", "release"],
      },
    ],
  })

  assert.deepEqual(report.issues, [])
  assert.equal(report.written, 2)

  const hits = await service.recall({
    ownerId: "user-1",
    projectId: "proj-1",
    text: "发布分支",
    tags: [" release "],
  })
  assert.equal(hits.length, 1)
  assert.deepEqual(hits[0]?.record.tags, ["task", "release"])
})

test("report session fact tags are trimmed and deduplicated", async () => {
  const service = createService()
  const report = await service.reportSession({
    ownerId: "user-1",
    sessionId: "session-tags",
    summary: "确认发布约定。",
    facts: [
      {
        title: "发布分支",
        text: "发布固定使用 release 分支。",
        kind: "convention",
        tags: [" release ", "release"],
      },
    ],
  })

  assert.deepEqual(report.issues, [])
  const hits = await service.recall({
    ownerId: "user-1",
    text: "发布分支",
    tags: ["release"],
  })
  assert.equal(hits.length, 1)
  assert.deepEqual(hits[0]?.record.tags, ["butler", "release"])
})

test("report task returns a clear issue for an empty item tag", async () => {
  const service = createService()
  const report = await service.reportTask({
    ownerId: "user-1",
    projectId: "proj-1",
    taskId: "task-empty-tag",
    goal: "发布准备",
    summary: "补充发布约定。",
    status: "completed",
    items: [
      {
        kind: "convention",
        title: "发布分支",
        text: "发布固定使用 release 分支。",
        tags: ["release", "   "],
      },
    ],
  })

  assert.equal(report.written, 0)
  assert.equal(report.issues.length, 1)
  assert.match(report.issues[0] ?? "", /task-result failed on .*tags must contain non-empty strings \(index 2 is empty after trimming\)/)
})

test("report session returns a clear issue for an empty fact tag", async () => {
  const service = createService()
  const report = await service.reportSession({
    ownerId: "user-1",
    sessionId: "session-empty-tag",
    summary: "确认发布约定。",
    facts: [
      {
        title: "发布分支",
        text: "发布固定使用 release 分支。",
        tags: ["   "],
      },
    ],
  })

  assert.equal(report.written, 0)
  assert.equal(report.issues.length, 1)
  assert.match(report.issues[0] ?? "", /butler-session failed on .*tags must contain non-empty strings \(index 1 is empty after trimming\)/)
})
