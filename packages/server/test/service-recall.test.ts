import assert from "node:assert/strict"
import { test } from "node:test"
import {
  InMemoryProjectRegistry,
  type MemoryHit,
  type MemoryQuery,
} from "@agent-rag/core"
import { InMemoryTextStore } from "@agent-rag/store-text"
import {
  AgentRagRequestError,
  AgentRagService,
} from "../src/service.ts"

class CapturingStore extends InMemoryTextStore {
  lastQuery: MemoryQuery | undefined

  override async search(query: MemoryQuery): Promise<readonly MemoryHit[]> {
    this.lastQuery = query
    return super.search(query)
  }
}

function createService(store: CapturingStore): AgentRagService {
  return new AgentRagService({
    store,
    registry: new InMemoryProjectRegistry(),
    defaultOwnerId: "user-1",
    defaultClient: "service-test",
  })
}

test("service recall trims and deduplicates kinds and tags before querying", async () => {
  const store = new CapturingStore()
  const service = createService(store)
  await service.remember({
    ownerId: "user-1",
    kind: "note",
    title: "发布约定",
    text: "发布使用 release 分支",
    tags: ["release"],
  })

  const hits = await service.recall({
    ownerId: "user-1",
    text: "发布",
    kinds: [" note ", "note"] as unknown as MemoryQuery["kinds"],
    tags: [" release ", "release"],
  })

  assert.equal(hits.length, 1)
  assert.deepEqual(store.lastQuery?.kinds, ["note"])
  assert.deepEqual(store.lastQuery?.tags, ["release"])
})

test("service recall still rejects empty tags and kinds after trimming", async () => {
  const service = createService(new CapturingStore())

  await assert.rejects(
    service.recall({ ownerId: "user-1", text: "发布", tags: ["release", "   "] }),
    (error: unknown) =>
      error instanceof AgentRagRequestError && /non-empty/.test(error.message),
  )
  await assert.rejects(
    service.recall({
      ownerId: "user-1",
      text: "发布",
      kinds: ["note", "   "] as unknown as MemoryQuery["kinds"],
    }),
    (error: unknown) =>
      error instanceof AgentRagRequestError && /invalid kind/.test(error.message),
  )
})
