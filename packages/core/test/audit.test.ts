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

test("findActiveSlotConflicts groups facts-bearing records by subject+predicate over title", () => {
  const base = {
    scope: "project" as const,
    ownerId: "owner-1",
    projectId: "proj-1",
    kind: "environment" as const,
    source: { kind: "manual" as const, ref: "probe:package-manager" },
  }
  const probeFacts = {
    probe: "package-manager",
    verification: "match" as const,
    observedAt: "2026-12-28T00:00:00.000Z",
    fingerprint: "abc123",
    subject: "dsh-wfxm",
    predicate: "package-manager",
  }
  const report = findActiveSlotConflicts([
    createMemoryRecord({ ...base, title: "pnpm 版本", text: "pnpm", facts: probeFacts }),
    createMemoryRecord({ ...base, title: "包管理器", text: "pnpm", facts: probeFacts }),
    createMemoryRecord({
      ...base,
      title: "node 版本",
      text: "24",
      facts: { ...probeFacts, predicate: "node-version" },
    }),
  ], { ownerId: "owner-1" })
  assert.equal(report.scanned, 3)
  assert.equal(report.groups.length, 1)
  assert.equal(report.groups[0]?.title, "dsh-wfxm.package-manager")
  assert.equal(report.groups[0]?.recordIds.length, 2)
})

test("findActiveSlotConflicts falls back to title when facts lack subject/predicate", () => {
  const base = {
    scope: "project" as const,
    ownerId: "owner-1",
    projectId: "proj-1",
    kind: "environment" as const,
    source: { kind: "manual" as const, ref: "probe:package-manager" },
  }
  const legacyFacts = {
    probe: "package-manager",
    verification: "match" as const,
    observedAt: "2026-12-28T00:00:00.000Z",
    fingerprint: "abc123",
  }
  const report = findActiveSlotConflicts([
    createMemoryRecord({ ...base, title: "dsh-wfxm.package-manager", text: "pnpm", facts: legacyFacts }),
    createMemoryRecord({ ...base, title: "dsh-wfxm.package-manager", text: "npm", facts: legacyFacts }),
    createMemoryRecord({ ...base, title: "dsh-wfxm.node-version", text: "24", facts: legacyFacts }),
  ], { ownerId: "owner-1" })
  assert.equal(report.groups.length, 1)
  assert.equal(report.groups[0]?.title, "dsh-wfxm.package-manager")
  assert.equal(report.groups[0]?.recordIds.length, 2)
})