import { homedir } from "node:os"
import { join } from "node:path"
import type { ConflictStrategy, ProjectRegistry, TextMemoryStore } from "@agent-rag/core"
import { InMemoryProjectRegistry } from "@agent-rag/core"
import {
  InMemoryTextStore,
  JsonProjectRegistry,
  JsonTextStore,
  SqliteTextStore,
} from "@agent-rag/store-text"

export type StoreKind = "json" | "sqlite" | "memory"

export interface OpenStoresOptions {
  readonly store?: StoreKind
  readonly dataDir?: string
  readonly conflictStrategy?: ConflictStrategy
}

export interface OpenedStores {
  readonly store: TextMemoryStore
  readonly registry: ProjectRegistry
  readonly dataDir: string
  readonly memoryFile?: string
  readonly sqliteFile?: string
  readonly projectsFile?: string
}

export function defaultDataDir(): string {
  return process.env["AGENT_RAG_HOME"] ?? join(homedir(), ".agent-rag")
}

/** Open the memory store and project registry used by the server/CLI. */
export async function openStores(options: OpenStoresOptions = {}): Promise<OpenedStores> {
  const dataDir = options.dataDir ?? defaultDataDir()
  const kind = options.store ?? "json"
  const storeOptions =
    options.conflictStrategy === undefined
      ? {}
      : { conflictStrategy: options.conflictStrategy }

  if (kind === "memory") {
    return {
      store: new InMemoryTextStore(storeOptions),
      registry: new InMemoryProjectRegistry(),
      dataDir,
    }
  }

  const projectsFile = join(dataDir, "projects.json")
  if (kind === "sqlite") {
    const sqliteFile = join(dataDir, "memory.sqlite")
    const [store, registry] = await Promise.all([
      SqliteTextStore.open(sqliteFile, storeOptions),
      JsonProjectRegistry.open(projectsFile),
    ])
    return { store, registry, dataDir, sqliteFile, projectsFile }
  }

  const memoryFile = join(dataDir, "memory.json")
  const [store, registry] = await Promise.all([
    JsonTextStore.open(memoryFile, storeOptions),
    JsonProjectRegistry.open(projectsFile),
  ])
  return { store, registry, dataDir, memoryFile, projectsFile }
}
