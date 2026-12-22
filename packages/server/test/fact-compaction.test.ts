import assert from "node:assert/strict"
import { test } from "node:test"
import { InMemoryProjectRegistry, type ProjectionEvent } from "@agent-rag/core"
import { InMemoryTextStore } from "@agent-rag/store-text"
import { AgentRagService } from "../src/service.ts"

test("service registers fact compaction projector and stores compacted summary records", async () => {
  const store = new InMemoryTextStore()
  const service = new AgentRagService({
    store,
    registry: new InMemoryProjectRegistry(),
    defaultOwnerId: "user-1",
    defaultClient: "fact-compaction-test",
  })

  const event: ProjectionEvent = {
    id: "facts-1",
    type: "facts.compacted",
    occurredAt: "2026-11-17T10:00:00Z",
    source: { kind: "manual", ref: "facts-1" },
    payload: {
      facts: [
        {
          id: "v1",
          subject: "用户",
          predicate: "城市",
          value: "上海",
          status: "active",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
        {
          id: "v2",
          prevId: "v1",
          subject: "用户",
          predicate: "城市",
          value: "北京",
          status: "active",
          updatedAt: "2026-01-02T00:00:00.000Z",
        },
      ],
      maxChars: 2,
    },
  }

  const report = await service.client.project("fact-compaction", [event], {
    scope: { scope: "project", ownerId: "user-1", projectId: "proj-1" },
    now: "2026-11-17T10:00:00Z",
  })

  assert.deepEqual(report.issues, [])
  assert.equal(report.written, 2)

  const stored = await store.get(report.records[0]!.id)
  assert.ok(stored, "projected record should be readable from the store")
  assert.equal(stored.facts?.["summary"], "用户 城市 北京")
  assert.equal(stored.kind, "note")
  assert.ok(stored.tags?.includes("compacted"))
})
