# agent-rag

个人开发助手的长期记忆库：把用户画像、偏好、项目约定、决策和任务结论沉淀下来，供任意开发助手（WFXM、dsh-wfxm、IDE Agent）**召回**与**注入**。多个助手共用同一份数据，换助手不用重新介绍自己和项目。

## 能力

- **用户 + 项目两级记忆**：user scope 存画像/偏好/承诺，project scope 存约定/决策/任务结论，严格隔离。
- **注入（injection）**：一次调用返回可直接拼进 system prompt 的 `<agent-rag-memory>` 文本块，带常驻画像、按目标召回、字符预算与截断标记。
- **召回（recall）**：BM25 文本检索，标题加权、中文单字+二元组、标签与结构化 facts；支持按 kind / tag / 置信度过滤，并可显式包含过期或 `secret` 记录。
- **多端共建**：项目身份由 git remote 解析为稳定 `projectId`，不同 clone、不同助手落到同一项目；用户身份由统一的 `ownerId` 指定。
- **三种接入**：MCP stdio、HTTP JSON API、嵌入式 SDK（现有 WFXM 适配层）。
- **可替换存储**：内存、JSON 文件（原子写）、Postgres（`tsvector`）共用同一 `TextMemoryStore` 契约。
- **幂等投影**：会话/任务事件投影成结论，稳定 id + checkpoint，重复上报不产生重复记忆。

## 快速开始

要求 Node.js ≥ 22.18（原生运行 TypeScript），推荐 Node 24。

```bash
pnpm install
pnpm test          # 294 个测试
pnpm typecheck
```

### 作为 MCP server 接入助手

```bash
node packages/server/src/cli.ts mcp \
  --owner user_me \
  --client dsh-wfxm \
  --project /path/to/current-repo
```

MCP 客户端配置示例：

```json
{
  "mcpServers": {
    "agent-rag": {
      "command": "node",
      "args": [
        "/path/to/agent-rag/packages/server/src/cli.ts",
        "mcp",
        "--owner", "user_me",
        "--client", "dsh-wfxm",
        "--project", "/path/to/current-repo"
      ]
    }
  }
}
```

远程 MCP（Streamable HTTP）不需要在每台助手侧装 Node：给共享服务加 `--mcp`，
客户端直接连 `http://<host>:8787/mcp`，用同一个 Bearer token：

```bash
node packages/server/src/cli.ts serve --owner user_me --port 8787 \
  --token "$AGENT_RAG_TOKEN" --mcp
```

```json
{
  "mcpServers": {
    "agent-rag": {
      "type": "http",
      "url": "http://127.0.0.1:8787/mcp",
      "headers": { "Authorization": "Bearer <token>" }
    }
  }
}
```

`--mcp` 与 JSON API 共用监听端口、token 和同一份记忆；服务用 `--owner` 绑定
部署的唯一 owner，请求显式传其他 `ownerId` 会得到 403（HTTP）或工具报错（MCP）。

暴露的工具：

| 工具 | 用途 |
| --- | --- |
| `memory_context` | 会话开始时取注入文本（goal + 文件列表） |
| `memory_recall` | 按关键词检索 user / project 记忆 |
| `memory_remember` | 保存一条明确结论 |
| `memory_report_task` | 任务结束后上报目标、摘要、状态与抽取的项目知识 |
| `memory_report_session` | 上报会话摘要、画像字段与显式事实 |
| `project_resolve` | remote / 路径 / 名称 → 稳定 projectId |
| `memory_feedback` | 记录命中后的 shown/referenced/adopted/corrected/ignored（审计，不影响排序） |
| `memory_stats` | 记忆规模统计（可选按 kind / source 展开） |

`memory_context` 支持 `includeSensitive`，`maxChars` 必须是 >= 200 的整数；
`memory_recall` 支持 `kinds`、`tags`（any-of）、`minConfidence`、
`includeSensitive` 与 `includeExpired`，`limit` 必须是 1..50 的整数。
MCP 在参数解析期对 `kinds` 逐项 trim 后按 `MemoryKind` 枚举校验，非法值直接
返回 `invalid kind`，不会进入 service；通过校验的值再由 service 按首次出现
去重。`tags` 由 service 层 trim 后去重，空元素仍报错；非法 `maxChars` /
`limit` 直接报错，不会静默截断或收敛到边界。CLI、HTTP、MCP 行为一致。
嵌入式 SDK 复用核心层的同一校验：`AgentRagClient.inject()` 的非法 `maxChars` 与
`AgentRagClient.recall()` 的非法 `limit` 同样抛 `RangeError`，而非静默调整。
`memory_remember` 的 `kind` 与 `sensitivity` 会在写入前校验，非法值直接报错；
写入的 `tags` 也由同一个 service 归一：trim、按首次出现去重，trim 后为空则拒绝，
因此 `" release "` 写入后可直接用 `release` 召回。

`memory_stats` 默认只返回 `total` 与 `byScope`；传 `byKind: true` /
`bySource: true` 才追加对应分组，与 CLI `stats --by-kind --by-source` 对齐。
HTTP `GET /v1/stats` 同样默认只返回 `total` 与 `byScope`；查询串传
`byKind=true` / `bySource=true`（也接受 `1` / `0`）才追加对应分组，两个参数
可同时使用，其他布尔值返回 400。

### 作为 HTTP 服务运行

```bash
node packages/server/src/cli.ts serve --owner user_me --port 8787
# 跨机部署时加 --token <token>，请求需携带 Authorization: Bearer <token>
# /health 仍公开返回 200，但配置 token 后只有正确 token 才返回 total
```

```bash
curl -s http://127.0.0.1:8787/v1/context \
  -H 'content-type: application/json' \
  -d '{"goal":"发布分支怎么走","projectId":"prj_xxx"}'
```

接口明细见 [docs/api.md](docs/api.md)。

### 用 Docker 运行

镜像内置 Node 24 与 SQLite，启动即同时提供 JSON API 与 `/mcp`：

```bash
docker build -t agent-rag .
docker run -d --name agent-rag -p 8787:8787 \
  -e AGENT_RAG_OWNER_ID=user_me \
  -e AGENT_RAG_TOKEN=change-me \
  -v agent-rag-data:/data \
  agent-rag
```

入口脚本强制要求 `AGENT_RAG_TOKEN` 与 `AGENT_RAG_OWNER_ID`，避免无鉴权地把记忆
服务暴露出去；数据落在 `/data/memory.sqlite`（volume）。

生产环境推荐只跑一个共享 `serve` 进程，助手侧 MCP 用远程模式接入：

```bash
# 1) 共享服务：单进程持有 memory.json，避免多进程快照互相覆盖
node packages/server/src/cli.ts serve --owner user_me --host 127.0.0.1 --port 8787 \
  --token "$AGENT_RAG_TOKEN"

# 2) 助手侧 MCP 不再持有本地数据，只做 HTTP 转发
node packages/server/src/cli.ts mcp \
  --remote http://127.0.0.1:8787 \
  --token "$AGENT_RAG_TOKEN" \
  --owner user_me --client dsh-wfxm --project /path/to/repo
```

`--remote` 也可用 `AGENT_RAG_REMOTE`，`--token` 可用 `AGENT_RAG_TOKEN`。远程模式下 `--project`
先在本机读取 git remote，再向服务端换取同一个 `projectId`。

### 命令行

CLI 命令一览见 docs/api.md。

```bash
agent-rag resolve --remote-url git@github.com:owner/repo.git
agent-rag remember --owner user_me --kind preference --title 回复风格 --text "先结论，后细节。"
agent-rag inject --owner user_me --project . --goal "修复登录超时"
agent-rag inject --owner user_me --project . --goal "修复登录超时" --include-sensitive
agent-rag recall --owner user_me --project . 发布
agent-rag recall --owner user_me --project . 发布 \
  --kind convention --kind decision --tag release --min-confidence 0.5
agent-rag recall --owner user_me --project . 发布 --limit 20
agent-rag recall --owner user_me --include-sensitive --include-expired
agent-rag stats --by-kind --by-source
agent-rag forget --owner user_me --project . --yes
agent-rag export --out ~/agent-rag-backup.jsonl
agent-rag export --out ~/agent-rag-backup.jsonl \
  --scope project --source dsh-wfxm --since 2026-01-01 --until 2026-12-31
agent-rag export --out ~/agent-rag-backup.jsonl \
  --since 2026-1-1 --until 2026-12-31 --timezone Asia/Shanghai
agent-rag import --in ~/agent-rag-backup.jsonl
```

`export` 默认导出全部记录；`--scope user|project`、`--source <client>`、
`--since <time>`、`--until <time>` 可组合过滤（AND）。时间比较记录的 `createdAt`，
闭区间。时间值支持：

- **纯日期** `YYYY-M-D`（月、日各 1-2 位，如 `2026-2-3`）按 `--timezone <IANA>`
  解释，默认使用**进程本地时区**：`--since` 取当天 `00:00:00.000`；`--until`
  取**次日本地 `00:00` 起始减 1ms**（含全天，且 DST 当天 `23:59` 不存在或
  本地 `00:00` 缺失时仍正确）。
- **ISO 日期时间** `YYYY-M-D[T|t|空格]HH:MM[:SS[.f+]]`，偏移支持 `Z`、`z`、
  `±HH:MM`、`±HHMM`；月、日、时、分、秒均允许 1-2 位。小数秒 1 位及以上，
  按毫秒截断/补齐（`.5`→500ms、`.1234`→123ms），与 `Date.parse` 一致；
  `T24:00:00`（分、秒、毫秒均为 0）折算为次日 `00:00`。带偏移按偏移计算；
  无偏移按 `--timezone` 解释（默认进程本地时区）。例如
  `2026-2-3T12:00:00+08:00` 等价于 `2026-02-03T04:00:00.000Z`。
- 其他可被 `Date` 解析的格式保持原行为。

任何以 `YYYY-M-D` 开头且后接 `T`、`t`、空格或字符串结束的值，都会先校验年月日
（含闰年）；非法日期（如 `2026-02-30`、`2026-2-30t00:00:00Z`、
`2026-02-29T12:00:00+08:00`）报 `invalid --since` / `invalid --until`
（`not a valid calendar date`）；非法时间/偏移（如 `T25:00`、`+25:00`、
`+08:60`）分别报 `not a valid time` / `not a valid time offset`，均以 1 退出且
不写输出文件；非法时区报
`invalid --timezone`。显式 `--timezone` 用 Intl 计算，同一参数在不同机器上结果
一致。`--since` 晚于 `--until` 也会报错。`--since`、`--until`、`--timezone`
只属于 `export`，`stats`、`recall` 等其他命令传入会报 `Unknown option` 并以 1
退出。过滤后没有匹配记录时仍会写出空 JSONL 并以 0 退出，输出保持
`{ "exported": N, "out": "..." }`；目标文件已存在时仍需 `--force` 覆盖。

数据默认保存在 `~/.agent-rag/`（`AGENT_RAG_HOME` 可覆盖）：

```
~/.agent-rag/
├── memory.json     # 记忆记录
└── projects.json   # 项目身份与别名
```

## agentmemory dry-run（可选）

本地 store 始终是正本。设置 `AGENT_RAG_AGENTMEMORY_URL` 后进入 shadow 模式：
确认态、非 `secret`、未过期的记录会异步镜像到 agentmemory，召回时并行对比并写
JSONL，不改变 `/v1/*` 响应。

```bash
AGENT_RAG_AGENTMEMORY_URL=http://127.0.0.1:3111/agentmemory \
AGENT_RAG_AGENTMEMORY_TOKEN=$AGENTMEMORY_SECRET \
AGENT_RAG_AGENTMEMORY_LOG=/var/log/agent-rag/agentmemory-shadow.jsonl \
AGENT_RAG_AGENTMEMORY_STATE=/var/lib/agent-rag/agentmemory-mirror.json \
node packages/server/src/cli.ts serve --owner user_me --port 8787
```

- 启动时 `reconcile` 只补齐远端未映射的记录；agentmemory 数据盘丢失时，删除
  state 文件后重启即可从本地正本全量重建。
- state 文件与日志以 `0600` 创建；多实例部署需保证只有一个 `serve` 写进程。
- `AGENT_RAG_AGENTMEMORY_MODE=off` 可一键停止镜像，本地读写完全不受影响。
- 中文查询在发送前会按 CJK 二元组展开（如 `日期按哪个时区算` →
  `日期 期按 按哪 哪个 个时 时区 区算`），否则整句会被当成单个 token。
- 启用 embedding 后把 `AGENT_RAG_AGENTMEMORY_TIMEOUT_MS` 提到 `10000`，
  首次加载模型可能超过默认 2 秒。

评估工具：

```bash
pnpm analyze:shadow /var/log/agent-rag/agentmemory-shadow.jsonl
AGENT_RAG_OWNER=user_me pnpm eval:agentmemory
AGENT_RAG_OWNER=user_me pnpm verify:agentmemory-ttl -- --seconds 90
```

agentmemory 侧 embedding：
- 本机 Ollama 的 `bge-m3`（1024 维）可直接用于中文，配置见
  [deploy/agentmemory/agentmemory.env.example](deploy/agentmemory/agentmemory.env.example)：
  `EMBEDDING_PROVIDER=openai`、`OPENAI_EMBEDDING_BASE_URL=http://127.0.0.1:11434/v1`。
- `EMBEDDING_PROVIDER=local` 固定使用 MiniLM，中文同义改写效果弱，仅作基线。
- MiniMax `embo-01` 有 1536 维中文向量，但接口是 `texts/type/vectors` 且需要
  `GroupId`，不是 OpenAI 格式，接入需要额外适配层；DeepSeek 官方无 embedding 模型。
- 开启向量后历史记录用 `AGENTMEMORY_VECTOR_BACKFILL=all` 回填。TTL 清理周期由
  `AUTO_FORGET_INTERVAL_MS` 控制（默认 1 小时，最小 60000）。
- systemd / logrotate 示例见 [deploy/agentmemory](deploy/agentmemory)。

## 多端共建数据

1. 用户在各助手里配置同一个 `--owner user_me`。
2. 各助手用当前仓库的路径或 git remote 调用 `project_resolve`；配置 `--project-root` 后，服务端才会读取本地 `.git/config` 的 origin，把不同 clone 归一到同一个 `projectId`。未配置时只按 path 别名解析，不再做 `.git` 发现。
3. 任务结束调用 `memory_report_task`，项目知识进入 project scope；会话结束调用 `memory_report_session`，画像与偏好进入 user scope。
4. 任一助手在会话开始时调用 `memory_context`，即可拿到其他助手沉淀的用户与项目记忆。

```text
WFXM（/home/u/wfxm-clone）─┐
                           ├─ project_resolve(remote) → prj_ab12… → 同一份项目记忆
dsh-wfxm（/home/u/agent-rag）┘
```

## 设计文档

- [架构设计](docs/architecture.md)：数据模型、作用域、投影、注入、身份解析、存储演进。
- [HTTP / MCP API](docs/api.md)：请求响应字段与错误码。
- [助手集成](docs/integration.md)：嵌入式、MCP、HTTP 三种接入方式与排障。

## 隐私与安全

- 默认只监听 `127.0.0.1`；跨机访问必须配置 token。配置后 `/health` 仍公开返回 200，但只有正确 token 才返回记忆总数 `total`；token 使用 `crypto.timingSafeEqual` 常量时间比较。
- `sensitivity=secret` 的记忆默认不召回、不注入。
- 不做遥测，不向第三方发送数据；仓库本身不包含任何用户数据。
- 支持按作用域 `forget` 整段删除。

## 状态

当前 `0.1.0`：文本检索、单用户、任务/会话投影、MCP/HTTP/嵌入式接入已可用；维护能力已交付 `stats --by-source`、`purge --expired`、`export/import`、`forget --source`。后续计划：向量混合检索与 rerank、SQLite FTS5 适配、多用户鉴权与审计。

## License

[MIT](LICENSE)
