import assert from "node:assert/strict"
import type { AddressInfo } from "node:net"
import { test } from "node:test"
import {
  createMemoryRecord,
  InMemoryProjectRegistry,
  type MemoryRecord,
} from "@agent-rag/core"
import { InMemoryTextStore } from "@agent-rag/store-text"
import { createHttpServer } from "../src/http-server.ts"
import { AgentRagService } from "../src/service.ts"

const NOW = "2026-12-29T00:00:00.000Z"

function base(id: string, ownerId = "user-1") {
  return {
    id,
    ownerId,
    source: { kind: "manual" as const, ref: `test:${id}` },
    createdAt: "2026-12-28T00:00:00.000Z",
    updatedAt: "2026-12-28T00:00:00.000Z",
  }
}

async function setup(): Promise<{
  store: InMemoryTextStore
  service: AgentRagService
}> {
  const registry = new InMemoryProjectRegistry()
  const known = await registry.resolve({ name: "known-project" })
  const records: MemoryRecord[] = [
    createMemoryRecord({
      ...base("conflict-a"),
      scope: "project",
      projectId: known.projectId,
      kind: "convention",
      title: "same slot",
      text: "pnpm",
    }),
    createMemoryRecord({
      ...base("conflict-b"),
      scope: "project",
      projectId: known.projectId,
      kind: "convention",
      title: "same slot",
      text: "npm",
    }),
    createMemoryRecord({
      ...base("expired"),
      scope: "user",
      kind: "note",
      title: "old window",
      text: "expired",
      validTo: "2026-01-01T00:00:00.000Z",
    }),
    createMemoryRecord({
      ...base("no-source"),
      scope: "user",
      kind: "note",
      title: "no confidence",
      text: "zero",
      confidence: 0,
    }),
    createMemoryRecord({
      ...base("orphan"),
      scope: "project",
      projectId: "missing-project",
      kind: "note",
      title: "orphan",
      text: "missing project",
    }),
    createMemoryRecord({
      ...base("stale"),
      scope: "project",
      projectId: known.projectId,
      kind: "environment",
      title: "dsh.package-manager",
      text: "pnpm",
      facts: {
        probe: "package-manager",
        verification: "match",
        observedAt: "2025-01-01T00:00:00.000Z",
        fingerprint: "abc",
        subject: "dsh",
        predicate: "package-manager",
      },
    }),
    createMemoryRecord({
      ...base("candidate"),
      scope: "user",
      kind: "note",
      title: "candidate",
      text: "skip",
      status: "candidate",
    }),
    createMemoryRecord({
      ...base("other-owner", "user-2"),
      scope: "user",
      kind: "note",
      title: "other",
      text: "skip",
    }),
  ]
  const store = new InMemoryTextStore()
  await store.upsertMany(records)
  const service = new AgentRagService({
    store,
    registry,
    defaultOwnerId: "user-1",
    defaultClient: "audit-test",
  })
  return { store, service }
}

test("auditRun reports the five O2 checks over active owner records", async () => {
  const { service } = await setup()
  const result = await service.auditRun({
    ownerId: "user-1",
    now: NOW,
    expiredDays: 90,
  })
  assert.equal(result.scanned, 6)
  assert.equal(result.status, "warn")
  assert.deepEqual(result.counts, {
    conflict: 2,
    expired: 1,
    "no-source": 1,
    orphan: 1,
    stale: 1,
  })
  const byId = new Map(result.findings.map((finding) => [`${finding.check}:${finding.recordId}`, finding]))
  assert.ok(byId.has("conflict:conflict-a"))
  assert.ok(byId.has("conflict:conflict-b"))
  assert.ok(byId.has("expired:expired"))
  assert.ok(byId.has("no-source:no-source"))
  assert.ok(byId.has("orphan:orphan"))
  assert.ok(byId.has("stale:stale"))
  assert.ok(!byId.has("conflict:candidate"))
  assert.ok(!byId.has("expired:other-owner"))
})

test("HTTP /v1/audit/run validates input and returns the audit report", async () => {
  const { service } = await setup()
  const server = createHttpServer({ service, ownerId: "user-1" })
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  const { port } = server.address() as AddressInfo
  const baseUrl = `http://127.0.0.1:${port}`
  const post = (body: Record<string, unknown>) =>
    fetch(`${baseUrl}/v1/audit/run`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    })
  try {
    const response = await post({ ownerId: "user-1", now: NOW, expiredDays: 90, limit: 10 })
    assert.equal(response.status, 200)
    const body = (await response.json()) as {
      status: string
      counts: Record<string, number>
      findings: unknown[]
    }
    assert.equal(body.status, "warn")
    assert.equal(body.counts["conflict"], 2)
    assert.equal(body.findings.length, 6)

    const clean = await post({
      ownerId: "user-1",
      now: NOW,
      expiredDays: 3650,
    })
    assert.equal(clean.status, 200)

    for (const invalid of [{ expiredDays: -1 }, { limit: 0 }, { now: "not-a-date" }]) {
      const rejected = await post({ ownerId: "user-1", ...invalid })
      assert.equal(rejected.status, 400, JSON.stringify(invalid))
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})
