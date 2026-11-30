# agent-rag: one container, one SQLite file, both HTTP JSON API and MCP.
#
#   docker build -t agent-rag .
#   docker run -d --name agent-rag -p 8787:8787 \
#     -e AGENT_RAG_OWNER_ID=user_me \
#     -e AGENT_RAG_TOKEN=change-me \
#     -v agent-rag-data:/data agent-rag
#
# MCP endpoint: http://<host>:8787/mcp (Streamable HTTP, Bearer token).
FROM node:24-slim

ENV PNPM_HOME=/pnpm \
    PATH=/pnpm:$PATH \
    AGENT_RAG_HOME=/data

RUN corepack enable && corepack prepare pnpm@8.15.9 --activate

WORKDIR /app
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json tsconfig.json ./
COPY packages ./packages
COPY deploy/docker-entrypoint.sh /usr/local/bin/agent-rag-entrypoint
RUN pnpm install --frozen-lockfile \
  && chmod 0755 /usr/local/bin/agent-rag-entrypoint \
  && mkdir -p /data \
  && chown -R node:node /data

USER node
VOLUME ["/data"]
EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.AGENT_RAG_PORT||8787)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["/usr/local/bin/agent-rag-entrypoint"]
