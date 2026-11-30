import { MemoryValidationError, type MemoryRecord } from "./memory-record.ts"
import type { TextMemoryStore } from "./retrieval.ts"

export interface RetireSupersededOptions {
  readonly now?: string
}

function assertSameSupersedeScope(previous: MemoryRecord, record: MemoryRecord): void {
  if (
    previous.scope !== record.scope ||
    previous.ownerId !== record.ownerId ||
    previous.projectId !== record.projectId
  ) {
    throw new MemoryValidationError([
      `superseded record ${previous.id} is outside scope ${record.scope}/${record.ownerId}`,
    ])
  }
}

/**
 * Reject cross-scope `supersedes` before the replacement is written.
 *
 * Checking first keeps a failed request side-effect free: without this, the new
 * record was already stored when `retireSupersededRecords` rejected the scope.
 * Unknown ids are skipped, matching the retire behavior.
 */
export async function assertSupersedeTargetsInScope(
  store: Pick<TextMemoryStore, "get">,
  record: MemoryRecord,
): Promise<void> {
  for (const id of record.supersedes ?? []) {
    if (id === record.id) continue
    const previous = await store.get(id)
    if (!previous) continue
    assertSameSupersedeScope(previous, record)
  }
}

/**
 * Marks records named in `record.supersedes` as no longer valid.
 *
 * The replacement record is expected to be written first; this only closes the
 * validity window of the old ones. Cross-scope supersedes are rejected so one
 * scope can never retire another scope's memory.
 */
export async function retireSupersededRecords(
  store: Pick<TextMemoryStore, "get" | "upsert">,
  record: MemoryRecord,
  options: RetireSupersededOptions = {},
): Promise<readonly string[]> {
  const targets = record.supersedes ?? []
  if (targets.length === 0) return []

  const now = options.now ?? record.createdAt
  const validTo = record.validFrom ?? now
  const validToMs = Date.parse(validTo)
  const retired: string[] = []

  for (const id of targets) {
    if (id === record.id) continue
    const previous = await store.get(id)
    if (!previous) continue
    assertSameSupersedeScope(previous, record)
    // Already retired, or never valid before the replacement.
    if (previous.validFrom !== undefined && Date.parse(previous.validFrom) >= validToMs) {
      continue
    }
    if (previous.validTo !== undefined && Date.parse(previous.validTo) <= validToMs) {
      continue
    }

    await store.upsert({ ...previous, validTo, updatedAt: now })
    retired.push(id)
  }

  return retired
}
