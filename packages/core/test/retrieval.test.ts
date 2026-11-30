import assert from "node:assert/strict"
import { test } from "node:test"
import {
  DEFAULT_MEMORY_LIMIT,
  MAX_MEMORY_LIMIT,
  resolveLimit,
} from "../src/index.ts"

test("defaults limit when omitted", () => {
  assert.equal(DEFAULT_MEMORY_LIMIT, 10)
  assert.equal(resolveLimit(undefined), DEFAULT_MEMORY_LIMIT)
})

test("accepts integer limits at the 1..50 boundaries", () => {
  assert.equal(resolveLimit(1), 1)
  assert.equal(resolveLimit(10), 10)
  assert.equal(resolveLimit(MAX_MEMORY_LIMIT), 50)
})

test("rejects invalid limits instead of clamping", () => {
  for (const limit of [NaN, 10.5, 0, 199, 51, -1, Number.POSITIVE_INFINITY]) {
    assert.throws(
      () => resolveLimit(limit),
      {
        name: "RangeError",
        message: "limit must be an integer between 1 and 50",
      },
      `limit ${String(limit)} must be rejected`,
    )
  }
})
