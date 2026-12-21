import assert from "node:assert/strict"
import { test } from "node:test"
import { normalizeValue } from "../src/normalize.ts"

test("normalizeValue turns Chinese dates into ISO dates", () => {
  assert.deepEqual(normalizeValue("2026年12月21日"), {
    value: "2026-12-21",
    kind: "date",
  })
  assert.deepEqual(normalizeValue("2026年1月2日"), {
    value: "2026-01-02",
    kind: "date",
  })
})

test("normalizeValue strips thousands separators into a number", () => {
  assert.deepEqual(normalizeValue("3,000"), { value: 3000, kind: "number" })
  assert.deepEqual(normalizeValue("1,234,567"), {
    value: 1234567,
    kind: "number",
  })
})

test("normalizeValue maps yes/no into booleans", () => {
  assert.deepEqual(normalizeValue("是"), { value: true, kind: "boolean" })
  assert.deepEqual(normalizeValue("否"), { value: false, kind: "boolean" })
})

test("normalizeValue falls back to text for unrecognized input", () => {
  assert.deepEqual(normalizeValue("上海"), { value: "上海", kind: "text" })
  assert.deepEqual(normalizeValue("2026年12月32日"), {
    value: "2026年12月32日",
    kind: "text",
  })
})
