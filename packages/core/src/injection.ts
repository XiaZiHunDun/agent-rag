import type { MemoryKind, MemoryScope, MemorySource } from "./memory-record.ts"
import type { MemoryHit } from "./retrieval.ts"

/**
 * Context injection rendering.
 *
 * The caller is responsible for ordering and selecting hits (query recall plus
 * always-on profile records); this module dedupes, budgets and renders a block
 * that can be prepended to a system prompt as-is.
 */

export const DEFAULT_CONTEXT_MAX_CHARS = 2500
export const MAX_CONTEXT_ITEM_CHARS = 500
const MAX_CONTEXT_TITLE_CHARS = 200
/** Smallest accepted character budget for the injectable block. */
export const MIN_CONTEXT_MAX_CHARS = 200
const OPEN_TAG = "<agent-rag-memory>"
const CLOSE_TAG = "</agent-rag-memory>"
const DISCLAIMER = "以下为长期记忆，可能过时；与当前代码或用户最新指令冲突时以最新信息为准。"

const KIND_LABELS: Readonly<Record<MemoryKind, string>> = {
  profile: "画像",
  preference: "偏好",
  relationship: "关系",
  commitment: "承诺",
  decision: "决策",
  convention: "约定",
  environment: "环境",
  recipe: "方法",
  issue: "问题",
  task_summary: "任务",
  note: "记录",
}

export interface MemoryContextInput {
  /** User-scope hits, already ordered by the caller. */
  readonly user?: readonly MemoryHit[]
  /** Project-scope hits, already ordered by the caller. */
  readonly project?: readonly MemoryHit[]
  readonly maxChars?: number
}

export interface MemoryContextEntry {
  readonly id: string
  readonly scope: MemoryScope
  readonly kind: MemoryKind
  readonly title: string
  readonly text: string
  readonly score: number
  readonly confidence: number
  readonly source: MemorySource
  readonly updatedAt: string
}

export interface MemoryContextResult {
  /** Empty string when there is nothing to inject. */
  readonly text: string
  readonly entries: readonly MemoryContextEntry[]
  readonly usedChars: number
  readonly truncated: boolean
}

function dedupeKey(hit: MemoryHit): string {
  return hit.record.checksum ?? hit.record.id
}

/** Resolve the context budget, rejecting invalid values instead of clamping. */
function resolveMaxChars(value: number | undefined): number {
  if (value === undefined) return DEFAULT_CONTEXT_MAX_CHARS
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < MIN_CONTEXT_MAX_CHARS
  ) {
    throw new RangeError(`maxChars must be an integer >= ${MIN_CONTEXT_MAX_CHARS}`)
  }
  return value
}

/**
 * Collapse whitespace, neutralize the block's own tags, then truncate.
 *
 * Titles and text come from remembered content. A literal `</agent-rag-memory>`
 * (or a newline that creates one) would close the block early and move the rest
 * of the line outside the tags, so the opening `<` is rewritten to a full-width
 * lookalike. Only this tag is touched; ordinary angle brackets stay readable.
 */
function inlineText(text: string, maxChars: number): string {
  const collapsed = text
    .replace(/<(\/?agent-rag-memory)/gi, "＜$1")
    .replace(/\s+/g, " ")
    .trim()
  if (collapsed.length <= maxChars) return collapsed
  return `${collapsed.slice(0, maxChars - 1)}…`
}

function toEntry(hit: MemoryHit): MemoryContextEntry {
  const record = hit.record
  return {
    id: record.id,
    scope: record.scope,
    kind: record.kind,
    title: inlineText(record.title, MAX_CONTEXT_TITLE_CHARS),
    text: inlineText(record.text, MAX_CONTEXT_ITEM_CHARS),
    score: hit.score,
    confidence: record.confidence,
    source: record.source,
    updatedAt: record.updatedAt,
  }
}

/** Build the injectable memory block. Returns "" when no entries fit. */
export function buildMemoryContext(input: MemoryContextInput): MemoryContextResult {
  const maxChars = resolveMaxChars(input.maxChars)
  const seen = new Set<string>()
  const entries: MemoryContextEntry[] = []
  const userEntries: MemoryContextEntry[] = []
  const projectEntries: MemoryContextEntry[] = []
  let truncated = false

  const collect = (hits: readonly MemoryHit[] | undefined, target: MemoryContextEntry[]): void => {
    for (const hit of hits ?? []) {
      const key = dedupeKey(hit)
      if (seen.has(key)) continue
      seen.add(key)
      target.push(toEntry(hit))
    }
  }

  collect(input.user, userEntries)
  collect(input.project, projectEntries)
  if (userEntries.length === 0 && projectEntries.length === 0) {
    return { text: "", entries: [], usedChars: 0, truncated: false }
  }

  const lines: string[] = [OPEN_TAG, DISCLAIMER]
  let used = lines.join("\n").length
  // The closing tag is always appended after the last kept entry, so reserve
  // its newline plus its own length up front; otherwise the rendered block can
  // exceed maxChars by that amount.
  const closeCost = CLOSE_TAG.length + 1
  const fitsLine = (base: number, line: string): boolean =>
    base + line.length + 1 + closeCost <= maxChars

  const renderSection = (title: string, sectionEntries: readonly MemoryContextEntry[]): void => {
    if (sectionEntries.length === 0) return
    const heading = `## ${title}`
    // Appending ["", heading] costs one newline for the blank line and one for
    // the heading itself.
    const headerCost = heading.length + 2
    let headerPrinted = false
    for (const entry of sectionEntries) {
      const line = `- [${KIND_LABELS[entry.kind]}] ${entry.title}：${entry.text}`
      const base = headerPrinted ? used : used + headerCost
      if (!fitsLine(base, line)) {
        truncated = true
        break
      }
      if (!headerPrinted) {
        lines.push("", heading)
        used += headerCost
        headerPrinted = true
      }
      lines.push(line)
      used += line.length + 1
      entries.push(entry)
    }
  }

  renderSection("用户记忆", userEntries)
  renderSection("项目记忆", projectEntries)

  if (entries.length === 0) {
    return { text: "", entries: [], usedChars: 0, truncated: truncated || seen.size > 0 }
  }

  lines.push(CLOSE_TAG)
  const text = lines.join("\n")
  return { text, entries, usedChars: text.length, truncated }
}
