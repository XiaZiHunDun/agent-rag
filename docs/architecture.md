# agent-rag 架构设计

## 1. 定位

agent-rag 是**个人开发助手的长期记忆库**：

- 以「用户 + 项目」为作用域，沉淀画像、偏好、约定、决策、任务结论等可复用知识；
- 为任意开发助手（WFXM、dsh-wfxm、未来的 CLI / IDE 插件）提供统一的**召回**与**注入**能力；
- 多个助手通过同一份数据共建、共享记忆，切换助手时无需重新构建个人信息与项目信息。

非目标：

- 不做会话原文存储、diff/日志归档 —— 这些留在各助手自己的存储里；
- 不做 SaaS 多租户计费、不做托管向量数据库；
- 不自动猜测用户身份（避免把两个人的数据误合并）。

## 2. 设计原则

| 原则 | 含义 |
| --- | --- |
| 数据归属用户 | 默认本地单用户部署；每条记录带 source 与 client 归因，可审计、可删除 |
| 作用域硬隔离 | user scope 与 project scope 严格不跨读；越界写入直接拒绝 |
| 结论入库 | projector 把运行时事件投影成结论，禁止把原始对话/diff 直灌 |
| 幂等 | 稳定 id + checkpoint：重复上报、重放事件不产生重复记忆 |
| 多端共建 | 项目身份由 git remote 等稳定锚点解析，换助手/换目录仍落到同一 projectId |
| 可演进 | schemaVersion 显式；新能力以可选字段和可插拔检索扩展 |

## 3. 分层

```
┌─────────────────────────────────────────────────────────────┐
│ 接入层    MCP stdio server │ HTTP JSON API │ 嵌入式 SDK      │
├─────────────────────────────────────────────────────────────┤
│ 应用层    AgentRagService / AgentRagClient                   │
│           召回 recall · 注入 inject · 记忆 remember          │
│           任务上报 reportTask · 会话上报 reportSession       │
├─────────────────────────────────────────────────────────────┤
│ 投影层    ButlerSessionProjector · TaskResultProjector       │
│           （可扩展：自定义 Projector）                        │
├─────────────────────────────────────────────────────────────┤
│ 核心层    MemoryRecord 模型 · 作用域 · 检索契约 · 注入构建    │
├─────────────────────────────────────────────────────────────┤
│ 存储层    InMemoryTextStore · JsonTextStore · PostgresTextStore│
│ 身份层    User ownerId · ProjectRegistry（项目身份与别名）    │
└─────────────────────────────────────────────────────────────┘
```

## 4. 数据模型

一条记忆是一个 `MemoryRecord`：

| 字段 | 说明 |
| --- | --- |
| `id` | 投影记录用 `stableMemoryId` 生成（跨重放稳定）；手工记录可指定 |
| `schemaVersion` | 当前为 1；破坏性变更才升级 |
| `scope` | `user` / `project` |
| `ownerId` | 数据归属用户（user scope 即用户本人；project scope 为项目数据归属人） |
| `projectId` | 仅 project scope 必填，且必须来自 `ProjectRegistry` 解析 |
| `kind` | profile / preference / relationship / commitment / decision / convention / recipe / issue / task_summary / note |
| `title` / `text` | 短标题（检索加权 3 倍）+ 规范化结论文本，禁止原文直灌 |
| `facts` | 结构化槽位（string/number/boolean/null）；字符串/数字/布尔值参与检索，`null` 跳过，键不参与检索 |
| `tags` | 标签，参与检索 |
| `source` | `{ kind, ref, version?, client?, excerpt? }`，client 记录由哪个助手贡献 |
| `confidence` | 0..1，低置信记录不覆盖明确事实 |
| `sensitivity` | `normal` / `private` / `secret`；`secret` 默认不召回 |
| `validFrom` / `validTo` | 有效期；过期记录默认不召回 |
| `supersedes` | 本记录取代的旧记录 id；写入后由 `retireSupersededRecords` 关闭旧记录有效期 |
| `checksum` | title + text + facts 的稳定哈希，用于跨端去重 |
| `createdAt` / `updatedAt` | ISO 时间 |

另有独立的反馈事件 `MemoryFeedback`（不进知识索引、不参与打分）：

| 字段 | 说明 |
| --- | --- |
| `id` | 幂等键；省略时由 `ownerId + recordId + surface + action + query + occurredAt` 派生 |
| `ownerId` / `projectId` | 归属；`projectId` 省略时取记录自身的项目 |
| `recordId` | 被反馈的记录；必须存在、属于同一 owner，且不能是 `candidate` |
| `surface` | `recall` / `inject` |
| `action` | `shown` / `referenced` / `adopted` / `corrected` / `ignored` |
| `query` / `reason` | 可选文本：触发召回/注入的查询、简短说明 |
| `sourceClient` | 上报反馈的助手 |
| `occurredAt` / `createdAt` | 事件时间（ISO，重试需重发）/ 服务端接收时间 |

删除记录或作用域时，相关反馈一并删除，避免统计指向已不存在的记录。

## 5. 作用域与权限

- **user scope**：`ownerId` 必填，`projectId` 必须省略。
- **project scope**：`ownerId`（数据归属人）+ `projectId` 都必填。
- 读写严格匹配（scope + ownerId + projectId 三元组）；`forget` 只删除目标作用域。
- 跨作用域 `supersedes` 被拒绝，一个作用域不能废止另一个作用域的记录。
- `secret` 记录默认不进入召回与注入，必须显式 `includeSensitive`。

## 6. 项目身份解析（多端复用的关键）

不同助手可能在不同目录、用不同名称打开同一个仓库。agent-rag 用 `ProjectRegistry` 把它们收敛到同一个 `projectId`：

**定位锚点优先级**

1. `remoteUrl`：规范化为 `host/owner/repo`（去 userinfo、默认端口、`.git`、尾部斜杠；GitHub/Gitee/GitLab 等大小写不敏感主机统一小写）。
2. `localPath`：解析为绝对路径。
3. `name`：小写化名称。

**规则**

- 别名形如 `git:github.com/xiazihundun/agent-rag`、`path:/home/u/projects/agent-rag`、`name:agent-rag`；
- `projectId = "prj_" + sha256(主别名)[0:16]`，确定性、可离线计算；
- 最强定位锚点优先（remote > path > name）：命中该锚点即复用身份，并把未绑定的弱别名并入；
- 弱别名已被其他项目占用时不抢占（先绑定者优先），避免同名仓库被误合并；
- 只给 `localPath` 时，服务层读取 `.git/config` 的 origin（兼容 worktree 的 `gitdir:` 指针）后再解析；
- 注册表持久化在 `projects.json`（与记忆库同目录）。

**效果**：WFXM 在 `/home/u/wfxm-clone`、dsh-wfxm 在 `/home/u/projects/agent-rag`，只要 `git remote` 相同，就落到同一 `projectId`，任务结论、约定、决策自动共享。

## 7. 用户身份

- `ownerId` 由用户统一配置一次（例如 `user_xiazihundun`），各助手启动时通过 `--user` / `AGENT_RAG_OWNER_ID` 注入。
- 不做邮箱、平台账号的自动映射；确需合并时由用户显式指定，避免误合并隐私数据。

## 8. 写入路径

```
runtime event (task completed / session summarized / manual)
        │
        ▼
Projector.project(event, context)         # 纯函数，产出 MemoryRecord[]
        │
        ▼
projectAndStore: 去重 → upsertMany → checkpoint
        │
        ▼
retireSupersededRecords                  # 关闭被取代记录的 validTo
```

- **会话投影**（butler/assistant session）：产出用户画像 + 显式事实（偏好、承诺、关系、约定），用户作用域。
- **任务投影**（task result）：产出任务摘要 + 抽取出的项目知识（约定、决策、问题、方法），项目作用域。
- **手工记忆**：用户或助手显式 `remember`，来源 `manual`。
- **幂等**：`stableMemoryId` 基于 `scope + ownerId + projectId + dedupeKey`；checkpoint 只在上次写入成功且无 issue 时推进。

## 9. 召回与注入

### 召回

- 纯文本 BM25（标题 3 倍权重、text/tags 与 facts 的值参与、中文按单字 + 二元组、英文/数字按词）；
- 命中后再按 kind、tag、最低置信度、有效期、敏感级过滤；
- 空查询返回作用域内最近记录（按 `updatedAt`）；
- 默认 limit 10，上限 50；传入非整数、小于 1 或大于 50 时抛 `RangeError`，不再 floor/clamp。

**访问计数与重要度重排**（2026-12-22 接入，默认关闭、调用方显式开启）：

- `TextMemoryStore.touchAccess(ids)`：命中记录的 `facts.accessCount` 加 1（缺失置 1），不动 `updatedAt`，
  未知 id 静默忽略；SQLite 与内存两个后端同语义。
- `MemoryQuery.trackAccess: true`：`AgentRagClient.recall()` 在返回结果后把这批 id 写回访问计数，
  形成「召回 → 计数 → 下一次排序」的闭环；不传时召回完全只读。
- `MemoryQuery.rankBy: "salience"`：先按 `limit × 3` 超取（不超过上限 50），再由
  `rankHitsBySalience(hits, { now, halfLifeDays, limit })` 用
  `confidence × 时间衰减 × (1 + 0.05·ln(1+accessCount))` 重排并截回 `limit`；
  同分保持存储层原顺序。默认 `rankBy: "score"`，即保留纯 BM25 顺序。
- HTTP `POST /v1/recall` 与 MCP `memory_recall` 均已透出 `rankBy`（`"score" | "salience"`）与
  `trackAccess`（布尔值），由 `service` 与 MCP schema 统一校验（非法值返回 `400` / `isError`），
  默认均保持关闭/原序。

**写入冲突消解策略**（2026-12-23 透出到 store 构造与 CLI）：

- `InMemoryTextStore`、`JsonTextStore`、`SqliteTextStore`、`PostgresTextStore` 的构造选项与
  `openStores()` 均支持可选 `conflictStrategy?: "prefer-user" | "prefer-newer" | "prefer-confidence"`，
  下传至 `consolidateRecordsSafely()` / `resolveConflicts()`；未传时沿用默认规则
  （source 权威度 → `updatedAt` → `confidence`）。
- CLI 通用选项新增 `--conflict-strategy <strategy>`，非法值直接退出并报明确错误。

### 注入

`AgentRagClient.inject()` 组合三类结果，交给 `buildMemoryContext()`：

1. **常驻画像**：user scope 的 profile / preference / commitment（最近 3 条）；
2. **用户命中**：用 goal + 改动文件拼成的查询召回 user scope（最多 6 条）；
3. **项目命中**：同一查询召回 project scope（最多 8 条）。

渲染规则：

- 按 `scope` 分节；跨节按 `checksum/id` 去重；
- 单条约 500 字符截断，总预算 `maxChars`（默认 2500，必须是 >= 200 的整数）；非法值抛 `RangeError`，不再静默调整；
- 嵌入式 SDK 复用核心层校验：`AgentRagClient.inject()` 的非法 `maxChars` 与
  `AgentRagClient.recall()` 的非法 `limit` 同样直接报错，不会静默 clamp；
- 输出一段可直接拼进 system prompt 的文本：

```text
<agent-rag-memory>
以下为长期记忆，可能过时；与当前代码或用户最新指令冲突时以最新信息为准。

## 用户记忆
- [偏好] 回复风格：先结论，后细节。
- [承诺] 本周只做稳定性修复。

## 项目记忆
- [约定] 发布分支：固定使用 release 分支。
- [任务] 修复登录超时：调整网关超时配置，测试通过。
</agent-rag-memory>
```

- 无命中时返回空字符串，助手可跳过注入。

### 反馈

召回/注入是"读"，反馈是读之后发生的事：`shown`（展示）、`referenced`（被引用）、
`adopted`（被采纳）、`corrected`（被修正）、`ignored`（被忽略）。

- **旁路存储**：反馈写入独立的表/集合（SQLite `memory_feedback`、Postgres
  `agent_rag_feedback`、JSON snapshot `feedback[]`），不进入 FTS 索引，也不写入
  `MemoryRecord`。
- **ranking_profile（只读投影）**：`buildRankingProfile` 从反馈事件推导每条记录的
  排序权重：`adopted` +1、`referenced` +0.5、`corrected` -1、`ignored` -0.5、
  `shown` 0，按 90 天半衰期衰减，`weight = clamp(0.5, 1.5, 1 + 0.1 * net)`。
  `/v1/recall` 的 `rankBy: "feedback"`、`assembleButler` 与 task inject 的排序共用
  这份画像（无反馈时顺序不变）；可用 `GET /v1/ranking-profile` 查看。
- **幂等**：同一 `id`（或同字段 + 同一 `occurredAt`）只保留一行，重复写入计入
  `duplicates`；自动重试应显式带 `occurredAt` 或 `id`。
- **只对可召回记录反馈**：`candidate` 默认被召回/注入过滤，因此也不能收到反馈；
  必须先确认（重新写入 `status: confirmed`）再反馈。
- **只按 owner 读**：列表与统计都带 `ownerId`，可选 `projectId`、`recordId`、
  `surface`、`action`、时间窗；`/v1/stats?byFeedback=1` 附带按 action/surface 的计数。
- **用途**：评估注入命中率、发现长期被忽略的记忆，并通过 ranking_profile 调整排序。

## 10. 多端接入

| 方式 | 适用 | 说明 |
| --- | --- | --- |
| 嵌入式 SDK | 与 Node 同进程的助手（WFXM 当前用法） | `new AgentRagClient({ store })`，注入 `butler` / `task` 端口 |
| HTTP JSON API | 独立部署、跨语言、多助手共享 | `agent-rag serve`，默认绑定 127.0.0.1，可加 Bearer token |
| MCP stdio | dsh-wfxm、支持 MCP 的 IDE/Agent | `agent-rag mcp`，暴露 context/recall/remember/report 等工具；加 `--remote <url>` 时改为 HTTP 转发，与 `serve` 共用一份数据 |
| MCP Streamable HTTP | 远程/云端助手、多助手直连 | `agent-rag serve --mcp`，在 JSON API 同端口暴露 `POST /mcp`（无状态、Bearer 鉴权）；工具与 stdio 完全一致 |

所有写入都会携带 `source.client`（`wfxm` / `dsh-wfxm` / `cli` 等），便于追溯数据来源。

## 11. 存储与演进

- **本地单用户**：`JsonTextStore`（跨进程文件锁 + 原子写、启动重建索引），`projects.json` 保存项目身份。
- **本地单文件（生产默认，2026-11-30 起）**：`SqliteTextStore`（`--store sqlite`，默认 `memory.sqlite`）。记录、tags 与 FTS5 索引同库；写入用 `BEGIN IMMEDIATE` 事务，WAL + `synchronous=NORMAL` + `busy_timeout` 支持 serve/CLI 并发，prepared statement 按 SQL 缓存；检索复用同一套中文字/二元组 tokenizer，标题权重 3。基于 Node 内置 `node:sqlite`（实验特性）；中文二元组本身已编码相邻关系，故**不另加**内存索引的整串短语加成——`bench:store` 的 6 组查询 Top-10 与 JSON 完全一致，定向探针（短语 vs 高频散词、中英混合）也仅在歧义样本上顺序不同，量化收益不足以改动排序（2026-11-30）。`agent-rag migrate --to sqlite` 可从 `memory.json` 一次性迁移并逐条 checksum 校验；项目注册表仍用 `projects.json`。
  - **回滚代价**：切换后新的写入只落在 `memory.sqlite`，`memory.json` 停在切换前快照。回切 `--store json` 只恢复切换前的数据，切换后的写入会丢失；需要保留时先 `export --out` 从 SQLite 导出，或在回切前把 SQLite 记录导入 JSON 目标。
- **共享/多用户**：`PostgresTextStore`（title/text/facts 值/tags 汇总进 tokenized `tsvector` + `simple` 配置，中文二元组可用），直接复用现有连接池。查询词按 OR 组合（与内存 BM25 一致），`tags` 条件下推到 SQL 后再 `LIMIT`，避免过滤前截断导致漏召回。
- **后续**：SQLite 迁移与备份演练、embedding 向量召回与 rerank（在不改变 `TextMemoryStore` 契约的前提下加混合检索层）。
- **`projects.json` 暂不并入 SQLite**（2026-11-30 评估）：它只有项目身份/别名，数据量小、与记忆 scope 解耦，且 SQLite 与 JSON 两种 store 共用同一份注册表；并入 SQLite 需要新增表与双向迁移，却没有召回或维护收益。需要时再单独做迁移工具，不影响当前契约。

`TextMemoryStore` 契约（upsert/get/delete/touchAccess/deleteScope/search/markExpired/listAll/stats/addFeedback/listFeedback/feedbackStats，以及可选 listForgotten/restore）
是存储可替换的边界。`listAll` 只供备份/导出使用，绕过作用域过滤；召回仍必须走 `search(scope)`。
反馈相关方法的三类实现：JSON 快照从 `version: 1` 升到 `version: 2`（新增 `feedback: []`，
仍可读 v1 文件；有反馈写入时才改写为 v2）、SQLite 新建 `memory_feedback` 表
（`owner_id, project_id, occurred_at_ms` 索引 + `record_id` 索引，`INSERT OR IGNORE` 幂等）、
Postgres 新建 `agent_rag_feedback` 表（`ON CONFLICT (id) DO NOTHING`）。

### 11.1 JSON 单文件写入限制

`JsonTextStore` 的写操作（`upsert` / `upsertMany` / `delete` / `deleteScope`）会先获取
`<file>.lock` 跨进程锁：获取失败时按固定间隔重试，超过超时时间报错；锁文件的 mtime
或 `createdAt` 超过陈旧阈值（默认 30s）时，下一次写入可回收，用于清理进程崩溃留下的锁。
持锁后先从磁盘重读最新快照，再应用本次变更，最后写临时文件并 `rename` 原子替换，避免
两个进程/实例互相覆盖。快照文件与 `projects.json` 注册表文件都以 `0600` 权限写入：临时
文件创建即为 `0600`，`rename` 后再对目标文件 `chmod 0600` 兜底，因此覆盖已有更宽松权限
的文件时也会收紧为仅属主可读写，避免同机其他用户读取记忆内容或本地项目路径。

`get` / `search` / `listAll` / `stats` 不加写锁，但每次读取前比较快照文件的
inode/size/mtime：变化时从磁盘重读并重建索引，因此 serve 与 CLI 并发时，CLI 的写入或
删除无需重启即可被服务看到；写入方用 `rename` 原子替换，读取只会看到旧快照或新快照。
`projects.json` 复用同一套跨进程锁：`resolve` 在锁内重读磁盘再写，`get` / `list` 同样按
文件签名刷新，两个进程并发注册不会丢别名。该锁只保证单文件写入不丢失更新，不提供跨文件
事务、读一致性或高并发吞吐；并发写入频繁时应改用 `PostgresTextStore`（后续 SQLite FTS5
同理）。

## 12. 数据生命周期

一条记忆从进入系统到被物理删除，依次经过**写入 → 投影 → 检索 → 过期 → 清理**；
导出/导入是跨阶段的旁路维护操作。除检索时按 `validTo` 过滤外，系统没有后台定时任务：
投影在请求内同步完成，过期记录只有在运行 `purge --expired` 时才真正删除。

### 12.1 各阶段

| 阶段 | 何时发生 | 触发方式 | 影响的 scope |
| --- | --- | --- | --- |
| 写入 | 请求内同步，写完才返回 | `remember`、`reportTask`、`reportSession`、嵌入式 `project`、`import` | 仅目标记录自己的 scope；`supersedes` 跨 scope 直接拒绝 |
| 投影 | 写入之前，在 `report*` / `project` 调用内 | `ButlerSessionProjector`、`TaskResultProjector` 或自定义 projector | 会话投影产出 user scope；任务投影产出 project scope |
| 检索 | 每次 `recall` / `inject` 读取时 | 只读查询 | 单次查询只读一个 scope；`inject` 分别读一次 user 和当前 project |
| 过期归档 | 手动调用 service / HTTP / MCP / CLI 时 | `markExpired`、`POST /v1/expire`、`memory_expire`、`expire` | 当前 owner 的指定 project 或全部 scope |
| 过期清理 | 手动执行维护命令时 | `purge --expired [--dry-run] [--yes]` | 全部 user / project scope，不按 owner 或 project 过滤 |
| 导出 / 导入 | 手动执行维护命令时 | `export --out`、`import --in` | 全部 scope；导入保留记录自带的 `ownerId` / `projectId` |

**写入**：所有路径最终都落到 `TextMemoryStore.upsert` / `upsertMany`。`JsonTextStore`
每次写入操作都先获取跨进程文件锁、从磁盘重读最新快照，再整文件原子重写（临时文件 +
rename），锁文件在完成后删除，进程退出后数据仍在；`InMemoryTextStore`
只存在于当前进程；`PostgresTextStore` 按 `id` 做行级 upsert。`supersedes` 指向的旧记录
在新记录写入之后由 `retireSupersededRecords` 关闭有效期（写入 `validTo`），不是删除。

**候选事实**：`reportSession` / 嵌入式 `project("butler-session")` 投影出的
`facts[]` 默认写 `status="candidate"`；画像记录与手动 `remember`、任务回执始终是
`confirmed`。`status` 缺省的存量记录按 `confirmed` 处理。`recall` 与 `inject` 默认过滤
候选，只有显式 `includeCandidates: true` 才能在复盘时看到；owner 确认后，用同一
session + 同一事实标题、`status: "confirmed"` 重新上报即可原地转正（稳定 id 保证不重复）。

**投影**：`projectAndStore` 先跑纯函数 projector，按 `id` 去重后批量 upsert，最后在
「写入成功且无 issue」时推进 checkpoint。projector 抛错只记入 `issues`，不中断整批，
checkpoint 不前进，同一批事件可重放；稳定 `stableMemoryId` 保证重放不会产生重复记录。
默认的 `AgentRagService` 使用进程内 checkpoint，重启后事件可重放，仍靠稳定 id 保持幂等。

**检索**：`recall` / `inject` 只走 `search(scope)`，不会读全库。默认过滤
`sensitivity = secret`、`validTo <= now` 和 TTL 过期记录（按 `updatedAt` 计算，
`ttlDays` 默认 180，可通过 query 或 store 配置传入）。读取路径调用 core 的
`forgetExpired` 过滤，但不改写存储。`recall` 可通过 `includeSensitive` /
`includeExpired` 显式放开敏感级与 `validTo`；`inject` 只能通过 `includeSensitive`
放开敏感级，过期记录始终不注入。`listAll()` 绕过作用域与过滤，只用于统计、维护和
导出，不能用于召回。需要把 TTL 命中的记录真正标记为 `status="superseded"` 时，
显式调用 store 的 `markExpired({ now?, ttlDays?, scope? })`；该方法返回本次标记的
`ForgottenFact[]` 并持久化状态，普通读取不会触发写库。`AgentRagService.markExpired`
在此之上提供 owner 校验、`ttlDays`（有限正整数，省略沿用 store 默认）与 `now` 校验，
并在省略 `projectId` 时汇总该 owner 的 user scope 与各 project scope；该能力透传到
HTTP `POST /v1/expire`、MCP `memory_expire` 与 CLI `expire`。归档后的记录进入
`listForgotten`，可用 `restore` 恢复。

**回收站**：可选方法 `listForgotten(scope?, limit?)` 列出可恢复的 `superseded` 记录
（不包含 `reason` 为 `revised:` 的修订旧版本）；`restore(ids, now?)` 将命中的记录
`status` 改回 `confirmed`、把 `updatedAt` 更新为 `now`，持久化并重建索引，未知或
不可恢复的 id 会被跳过，返回实际恢复的 id。目前 in-memory、JSON 与 SQLite store
实现了这两个方法；core 提供纯函数 `listForgotten` / `restoreRecords` 复用过滤与
状态转换规则。

**过期清理**：过期首先是**读时语义**：`validTo` 到点或超过 `ttlDays` 后记录不再被召回，但仍占用存储、
仍出现在 `stats` 与导出结果中。`purge --expired` 通过 `listAll()` 跨 scope 找出
`validTo <= now` 的记录，按 `id` 逐条删除；没有 `validTo` 或尚未到期的记录保留。
TTL 命中的记录可用 `markExpired` 显式落库为 `superseded`，不会删除记录。
默认只预览，必须带 `--yes` 才删除；`--dry-run` 即使同时带 `--yes` 也永不写入。
注意这是物理删除，不保留墓碑，无法通过检索恢复（只能靠清理前的导出）。

**导出 / 导入**：`export` 导出全部记录（含 `secret` 与已过期），按 `id` 排序写成 JSONL，
目标文件存在时需 `--force`；`import` 先整文件解析校验，任一非法行则整批不写入；
写入前再按 `id` 比对目标库的 `checksum`，相同则跳过，不同则视为冲突并默认整批
不写入（`--force` 才覆盖），文件内后出现的同 `id` 行覆盖先出现的。导入不按当前 `--owner`
校验归属，也不改写记录里的 `ownerId` / `projectId`，因此会影响备份中涉及的每一个
scope；它不经过 projector，不推进 checkpoint，也不触发 `supersedes` 的旧记录关闭，
记录里的 `validTo` 原样保留。

### 12.2 示例：从写入到过期清理

以一次任务上报为例（HTTP / MCP / 嵌入式调用等价）：

1. 助手调用 `reportTask`，参数含 `ownerId=user_me`、`projectId=prj_ab12`、`taskId=t1`、
   `status=completed`；服务把它包装成 project scope 的投影事件。
2. `TaskResultProjector` 产出 `task_summary`：`validFrom = occurredAt`、不设 `validTo`，
   `id` 由 scope + owner + project + taskId 稳定生成。
3. `projectAndStore` 去重后 `upsertMany`，`JsonTextStore` 持锁重读最新快照后原子落盘；无 issue 时推进
   checkpoint。响应返回 `written` 与 `recordIds`，记录立即可查。
4. 之后的 `recall` / `inject` 能召回这条记录；`secret` 与已过期记录默认被过滤。
5. 后续结论取代它时，在同一 scope 写入新记录并在 `supersedes` 中列出旧 `id`；旧记录
   `validTo` 被设为新记录的生效时间，从此不再被默认召回，但仍在库中。
6. 到达 `validTo` 后，`recall` / `inject` 不再返回它；`stats`、`export`、`listAll()`
   仍能看到它。
7. 维护者先预览再实际清理，记录被物理删除：

```bash
# 预览：列出 user / project 两个 scope 中已过期的条数，不写入
agent-rag purge --expired

# 确认后物理删除（跨 scope）
agent-rag purge --expired --yes
```

8. 如需留档或迁移，在清理前导出；需要回滚时按 `id` + `checksum` 导入（相同
   checksum 跳过，冲突默认整批不写入，确认覆盖需 `--force`；已过期记录导入后
   仍然不会被召回，因为 `validTo` 原样保留）：

```bash
agent-rag export --out ~/agent-rag-backup.jsonl
agent-rag import --in ~/agent-rag-backup.jsonl
```

## 13. 安全与隐私

- 默认只监听 `127.0.0.1`；跨机部署必须配置 `--token`。
- 不采集遥测，不向第三方发送数据。
- `secret` 默认不召回；删除支持整作用域 `forget`。
- 仓库本身不包含任何用户数据；运行数据默认在 `~/.agent-rag/`，请勿提交。
- 开源仓库的 issue/PR 中不要粘贴真实记忆内容。

## 14. 版本与兼容

- `MEMORY_SCHEMA_VERSION = 1`。新增可选字段属于兼容变更；删除/改语义需升版本并提供迁移脚本。
- 当前 0.1.0 的能力边界：文本检索、单用户、任务/会话两类投影、MCP/HTTP/嵌入式三种接入。
- 已知限制：
  - 画像合并只在 HTTP/MCP/CLI 的 `reportSession` 路径生效（未传的 displayName / preferences / commitments / relationships 会从既有 `user-profile` 记录回填）；直接调用嵌入式 `project("butler-session")` 仍按会话覆盖，需要助手侧累积画像。
  - `PostgresTextStore.upsertMany` 逐条执行、没有跨语句事务，中途失败可能半写；共享部署建议单写者，或在调用方事务中包装。
  - `/v1/stats` 的 `byScope` 与 `/v1/projects` 是进程级视图：同一 token 可看到所有 owner 的 scope 键与本地路径。多租户应每个 owner 独立部署/token，或在前置网关做过滤。
  - 中文检索为字/二元组近似，未做分词；未实现多用户鉴权与审计日志。
- 已交付的维护能力：`stats --by-source`、`purge --expired`、`export/import`、`forget --source`。
