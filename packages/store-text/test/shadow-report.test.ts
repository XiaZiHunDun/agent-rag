import assert from "node:assert/strict"
import { test } from "node:test"
import { buildShadowReportFromJsonl } from "../src/index.ts"

const JSONL = [
  JSON.stringify({ event: "agentmemory-upsert", project: "project:u:p", id: "r1" }),
  JSON.stringify({ event: "agentmemory-upsert", project: "project:u:p", id: "r2" }),
  JSON.stringify({ event: "agentmemory-delete", id: "r2" }),
  JSON.stringify({ event: "agentmemory-error", message: "boom" }),
  JSON.stringify({ event: "agentmemory-reconcile", scanned: 2, mirrored: 1 }),
  JSON.stringify({
    event: "agentmemory-shadow-recall",
    project: "project:u:p",
    local: 2,
    remote: 3,
    overlap: 2,
    latencyMs: 10,
  }),
  JSON.stringify({
    event: "agentmemory-shadow-recall",
    project: "project:u:p",
    local: 1,
    remote: 1,
    overlap: 1,
    latencyMs: 30,
  }),
  JSON.stringify({
    event: "agentmemory-shadow-recall",
    project: "user:u",
    local: 0,
    remote: 2,
    overlap: 0,
    latencyMs: 20,
  }),
  "not-json",
].join("\n")

test("aggregates shadow counters, coverage and latency", () => {
  const report = buildShadowReportFromJsonl(JSONL)
  assert.equal(report.events, 8)
  assert.equal(report.recalls, 3)
  assert.equal(report.upserts, 2)
  assert.equal(report.deletes, 1)
  assert.equal(report.errors, 1)
  assert.equal(report.reconciles, 1)
  assert.equal(report.localHits, 3)
  assert.equal(report.remoteHits, 6)
  assert.equal(report.overlap, 3)
  assert.equal(report.coverage, 1)
  assert.equal(report.remoteOnly, 3)
  assert.equal(report.localOnly, 0)
  assert.deepEqual(report.latencyMs, { p50: 20, p95: 30, max: 30 })
  assert.deepEqual(report.byProject["project:u:p"], {
    recalls: 2,
    local: 3,
    remote: 4,
    overlap: 3,
  })
  assert.deepEqual(report.byProject["user:u"], {
    recalls: 1,
    local: 0,
    remote: 2,
    overlap: 0,
  })
})

test("empty input yields zeroed metrics", () => {
  const report = buildShadowReportFromJsonl("")
  assert.equal(report.events, 0)
  assert.equal(report.coverage, 0)
  assert.deepEqual(report.latencyMs, { p50: 0, p95: 0, max: 0 })
})
