#!/bin/sh
# Refuse to expose an unauthenticated memory service by accident.
set -eu

: "${AGENT_RAG_TOKEN:?AGENT_RAG_TOKEN must be set (Bearer token for HTTP and MCP)}"
: "${AGENT_RAG_OWNER_ID:?AGENT_RAG_OWNER_ID must be set (single owner of this store)}"

exec node --experimental-strip-types packages/server/src/cli.ts serve \
  --host 0.0.0.0 \
  --port "${AGENT_RAG_PORT:-8787}" \
  --store sqlite \
  --data-dir "${AGENT_RAG_HOME:-/data}" \
  --mcp
