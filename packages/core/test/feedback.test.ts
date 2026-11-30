import assert from "node:assert/strict"
import { test } from "node:test"
import {
  FeedbackValidationError,
  MEMORY_FEEDBACK_ACTIONS,
  createMemoryFeedback,
  memoryFeedbackId,
  resolveFeedbackLimit,
  summarizeFeedback,
  validateMemoryFeedback,
  type MemoryFeedback,
} from "@agent-rag/core"

const occurredAt = "2026-11-30T10:00:00.000Z"

function feedback(overrides: Partial<Parameters<typeof createMemoryFeedback>[0]> = {}) {
  return createMemoryFeedback({
    ownerId: "user-1",
    recordId: "mem-1",
    surface: "recall",
    action: "adopted",
    occurredAt,
    ...overrides,
  })
}

test("createMemoryFeedback derives a stable id from the event fields", () => {
  const first = feedback()
  const retry = feedback()
  assert.equal(first.id, retry.id)
  assert.equal(
    first.id,
    memoryFeedbackId({
      ownerId: "user-1",
      recordId: "mem-1",
      surface: "recall",
      action: "adopted",
      occurredAt,
    }),
  )

  const later = feedback({ occurredAt: "2026-11-30T10:01:00.000Z" })
  assert.notEqual(first.id, later.id)

  const explicit = feedback({ id: "event-1" })
  assert.equal(explicit.id, "event-1")
  assert.equal(feedback({ query: "端口配置" }).id, feedback({ query: "端口配置" }).id)
})

test("createMemoryFeedback fills optional fields and rejects invalid actions", () => {
  const created = feedback({
    projectId: "prj-1",
    query: "端口配置",
    reason: "用户采用了这条约定",
    sourceClient: "dsh-wfxm",
  })
  assert.equal(created.projectId, "prj-1")
  assert.equal(created.query, "端口配置")
  assert.equal(created.reason, "用户采用了这条约定")
  assert.equal(created.sourceClient, "dsh-wfxm")
  assert.equal(created.occurredAt, occurredAt)

  assert.throws(
    () => feedback({ action: "liked" as never }),
    (error: unknown) => {
      assert.ok(error instanceof FeedbackValidationError)
      assert.match(error.message, /action must be one of/)
      return true
    },
  )
  assert.throws(
    () => feedback({ surface: "chat" as never }),
    (error: unknown) => {
      assert.ok(error instanceof FeedbackValidationError)
      assert.match(error.message, /surface must be one of/)
      return true
    },
  )
  assert.throws(() => feedback({ reason: "x".repeat(501) }), FeedbackValidationError)
  assert.throws(() => feedback({ occurredAt: "yesterday" }), FeedbackValidationError)
})

test("validateMemoryFeedback reports every malformed field", () => {
  const issues = validateMemoryFeedback({
    id: "",
    ownerId: "",
    recordId: "",
    surface: "chat",
    action: "liked",
    occurredAt: "nope",
    createdAt: "nope",
  })
  assert.deepEqual(issues, [
    "id is required",
    "ownerId is required",
    "recordId is required",
    "surface must be one of recall|inject",
    "action must be one of shown|referenced|adopted|corrected|ignored",
    "occurredAt must be an ISO date",
    "createdAt must be an ISO date",
  ])
  assert.deepEqual(validateMemoryFeedback("not-an-object"), ["feedback must be an object"])
})

test("every advertised feedback action validates", () => {
  for (const action of MEMORY_FEEDBACK_ACTIONS) {
    assert.equal(feedback({ action }).action, action)
  }
})

test("resolveFeedbackLimit defaults to 100 and rejects out-of-range values", () => {
  assert.equal(resolveFeedbackLimit(undefined), 100)
  assert.equal(resolveFeedbackLimit(1), 1)
  assert.equal(resolveFeedbackLimit(1000), 1000)
  assert.throws(() => resolveFeedbackLimit(0), RangeError)
  assert.throws(() => resolveFeedbackLimit(1001), RangeError)
  assert.throws(() => resolveFeedbackLimit(1.5), RangeError)
})

test("summarizeFeedback counts by action and surface", () => {
  const entries: MemoryFeedback[] = [
    feedback({ action: "shown", surface: "recall" }),
    feedback({ action: "shown", surface: "inject", occurredAt: "2026-11-30T10:01:00.000Z" }),
    feedback({ action: "adopted", surface: "inject", occurredAt: "2026-11-30T10:02:00.000Z" }),
  ]
  assert.deepEqual(summarizeFeedback(entries), {
    total: 3,
    byAction: { shown: 2, adopted: 1 },
    bySurface: { recall: 1, inject: 2 },
  })
})
