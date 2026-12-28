import assert from "node:assert/strict"
import { test } from "node:test"
import { createMemoryRecord } from "../src/memory-record.ts"
import { findActiveSlotConflicts } from "../src/audit.ts"

test("findActiveSlotConflicts groups multiple active records on same kind+title+scope", () => {
  const base = {
    scope: "user" as const,
    ownerId: "owner-1",
    kind: "preference" as const,
    title: "回复风格",
    source: { kind: "manual" as const, ref: "t" },
  }
  const report = findActiveSlotConflicts([
    createMemoryRecord({ ...base, text: "简洁" }),
    createMemoryRecord({ ...base, text: "详细" }),
    createMemoryRecord({
      scope: "user",
      ownerId: "owner-1",
      kind: "note",
      title: "其他",
      text: "x",
      source: { kind: "manual", ref: "t" },
    }),
  ], { ownerId: "owner-1" })
  assert.equal(report.scanned, 3)
  assert.equal(report.groups.length, 1)
  assert.equal(report.groups[0]?.kind, "preference")
  assert.equal(report.groups[0]?.recordIds.length, 2)
})

test("findActiveSlotConflicts ignores superseded and candidate records", () => {
  const report = findActiveSlotConflicts([
    createMemoryRecord({
      scope: "user",
      ownerId: "owner-1",
      kind: "preference",
      title: "tone",
      text: "a",
      source: { kind: "manual", ref: "t" },
      status: "superseded",
    }),
    createMemoryRecord({
      scope: "user",
      ownerId: "owner-1",
      kind: "preference",
      title: "tone",
      text: "b",
      source: { kind: "manual", ref: "t" },
      status: "candidate",
    }),
    createMemoryRecord({
      scope: "user",
      ownerId: "owner-1",
      kind: "preference",
      title: "tone",
      text: "c",
      source: { kind: "manual", ref: "t" },
    }),
  ])
  assert.equal(report.scanned, 1)
  assert.equal(report.groups.length, 0)
})

test("findActiveSlotConflicts ignores records whose validTo has passed", () => {
  const base = {
    scope: "user" as const,
    ownerId: "owner-1",
    kind: "preference" as const,
    title: "tone",
    source: { kind: "manual" as const, ref: "t" },
  }
  const report = findActiveSlotConflicts([
    createMemoryRecord({ ...base, text: "old", validTo: "2026-12-01T00:00:00.000Z" }),
    createMemoryRecord({ ...base, text: "new" }),
    createMemoryRecord({
      scope: "user",
      ownerId: "owner-1",
      kind: "preference",
      title: "future",
      text: "a",
      source: { kind: "manual", ref: "t" },
      validTo: "2027-01-01T00:00:00.000Z",
    }),
    createMemoryRecord({
      scope: "user",
      ownerId: "owner-1",
      kind: "preference",
      title: "future",
      text: "b",
      source: { kind: "manual", ref: "t" },
    }),
  ], { ownerId: "owner-1", now: "2026-12-28T00:00:00.000Z" })
  assert.equal(report.groups.length, 1)
  assert.equal(report.groups[0]?.title, "future")
  assert.equal(report.groups[0]?.recordIds.length, 2)
})