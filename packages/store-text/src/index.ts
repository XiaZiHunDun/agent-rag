export { TextIndex, tokenize } from "./text-index.ts"
export type { TextSearchHit } from "./text-index.ts"
export { InMemoryTextStore } from "./in-memory-text-store.ts"
export type { InMemoryTextStoreOptions } from "./in-memory-text-store.ts"
export {
  DEFAULT_TTL_DAYS,
  expiredChanges,
  filterExpiredHits,
  resolveMarkExpiredInput,
  resolveTtlDays,
} from "./expiry.ts"
export type { ResolvedMarkExpired } from "./expiry.ts"
export {
  normalizeFactValue,
  normalizeRecordFacts,
  prepareRecordForUpsert,
} from "./fact-upsert.ts"
export {
  consolidateRecords,
  consolidateRecordsSafely,
  factConsolidationHooks,
  logFactConsolidationError,
} from "./fact-consolidation.ts"
export { JsonTextStore } from "./json-text-store.ts"
export type {
  JsonTextStoreLockOptions,
  JsonTextStoreOptions,
} from "./json-text-store.ts"
export { JsonProjectRegistry } from "./json-project-registry.ts"
export { PostgresTextStore } from "./postgres-text-store.ts"
export type {
  PostgresTextStoreOptions,
  SqlClient,
} from "./postgres-text-store.ts"
export { SqliteTextStore } from "./sqlite-text-store.ts"
export type { SqliteTextStoreOptions } from "./sqlite-text-store.ts"
export {
  createAgentMemoryMirror,
  createAgentMemoryMirrorFromEnv,
  toAgentMemoryQuery,
  withAgentMemoryMirror,
} from "./agentmemory-mirror.ts"
export type {
  AgentMemoryMirror,
  AgentMemoryMirrorEvent,
  AgentMemoryMirrorMode,
  AgentMemoryMirrorOptions,
  AgentMemoryMirrorStats,
} from "./agentmemory-mirror.ts"
export { buildShadowReport, buildShadowReportFromJsonl } from "./shadow-report.ts"
export type {
  ShadowLatencyStats,
  ShadowReport,
  ShadowScopeStats,
} from "./shadow-report.ts"
