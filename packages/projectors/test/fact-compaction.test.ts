import assert from "node:assert/strict"
import { test } from "node:test"
import type { ProjectionContext, ProjectionEvent } from "@agent-rag/core"
import { FactCompactionProjector, type FactCompactionInput } from "../src/index.ts"

const context: ProjectionContext = {
  scope: { scope: "project", ownerId: "user-1", projectId: "proj-1" },
  now: "2026-11-17T10:00:00Z",
}

const chain: FactCompactionInput[] = [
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
  {
    id: "v3",
    prevId: "v2",
    subject: "用户",
    predicate: "城市",
    value: "深圳",
    status: "superseded",
    updatedAt: "2026-01-03T00:00:00.000Z",
  },
]

function event(facts: readonly FactCompactionInput[], maxChars?: number): ProjectionEvent {
  return {
    id: "event-1",
    type: "facts.compacted",
    occurredAt: "2026-11-17T10:00:00Z",
    source: { kind: "manual", ref: "facts-1" },
    payload: { facts, ...(maxChars === undefined ? {} : { maxChars }) },
  }
}

test("摘要正确：按 compactFacts 的预算与优先级生成摘要字段", () => {
  const projector = new FactCompactionProjector()
  const records = projector.project(event(chain, 4), context)

  assert.equal(records.length, 3)
  for (const record of records) {
    assert.equal(record.facts?.["summary"], "用户 城市 北京; 用户 城市 上海")
  }

  const result = projector.projectFacts(chain, { maxChars: 4 })
  assert.equal(result.summary, "用户 城市 北京; 用户 城市 上海")
  assert.deepEqual(result.kept.map((fact) => fact.id), ["v2", "v1"])
  assert.deepEqual(result.dropped.map((fact) => fact.id), ["v3"])
})

test("版本链计数正确：每条事实带 versionCount 与 prevId", () => {
  const projector = new FactCompactionProjector()
  const result = projector.projectFacts(chain)

  assert.deepEqual(
    result.facts.map((fact) => fact.id),
    ["v1", "v2", "v3"],
  )
  assert.deepEqual(
    result.facts.map((fact) => fact.versionCount),
    [1, 2, 3],
  )
  assert.deepEqual(
    result.facts.map((fact) => fact.prevId),
    [undefined, "v1", "v2"],
  )

  const records = projector.project(event(chain), context)
  const v3 = records.find((record) => record.source.ref === "v3")
  assert.equal(v3?.facts?.["versionCount"], 3)
  assert.equal(v3?.facts?.["prevId"], "v2")
  const v1 = records.find((record) => record.source.ref === "v1")
  assert.equal(v1?.facts?.["versionCount"], 1)
  assert.equal(v1?.facts?.["prevId"], undefined)
})

test("空输入安全：空事实列表不报错且不产出记录", () => {
  const projector = new FactCompactionProjector()

  const result = projector.projectFacts([])
  assert.equal(result.summary, "")
  assert.deepEqual(result.facts, [])
  assert.deepEqual(result.kept, [])
  assert.deepEqual(result.dropped, [])

  assert.deepEqual(projector.project(event([]), context), [])
})
