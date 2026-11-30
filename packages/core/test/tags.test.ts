import assert from "node:assert/strict"
import { test } from "node:test"
import { normalizeTags, TagValidationError } from "../src/index.ts"

test("normalizeTags trims and deduplicates by first occurrence", () => {
  assert.deepEqual(normalizeTags([" release ", "release", "gateway "]), [
    "release",
    "gateway",
  ])
  assert.deepEqual(normalizeTags(["task", " release ", "task", "release"]), [
    "task",
    "release",
  ])
  assert.equal(normalizeTags(undefined), undefined)
})

test("normalizeTags rejects empty values with a precise issue", () => {
  assert.throws(
    () => normalizeTags([]),
    (error: unknown) =>
      error instanceof TagValidationError &&
      /tags must be a non-empty array/.test(error.message),
  )
  assert.throws(
    () => normalizeTags(["release", "   "]),
    (error: unknown) =>
      error instanceof TagValidationError &&
      /tags must contain non-empty strings \(index 1 is empty after trimming\)/.test(
        error.message,
      ),
  )
})
