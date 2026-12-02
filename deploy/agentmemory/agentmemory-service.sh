#!/bin/bash
# agentmemory's CLI starts a detached compose daemon, engine and worker, then
# exits by design. Keep the systemd cgroup alive and verify REST health.
set -u

BASE="http://127.0.0.1:3111/agentmemory/livez"

if ! curl -fsS -m 2 "$BASE" >/dev/null 2>&1; then
  /usr/local/bin/npx -y @agentmemory/agentmemory@0.9.34 || true
  for _ in $(seq 1 90); do
    if curl -fsS -m 2 "$BASE" >/dev/null 2>&1; then
      break
    fi
    sleep 2
  done
fi

if ! curl -fsS -m 2 "$BASE" >/dev/null 2>&1; then
  echo "agentmemory did not become healthy on $BASE" >&2
  /usr/local/bin/npx -y @agentmemory/agentmemory@0.9.34 stop >/dev/null 2>&1 || true
  exit 1
fi

exec sleep infinity
