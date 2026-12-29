# HTTP 与 MCP API

服务默认地址 `http://127.0.0.1:8787`。设置 `--token` 后，除 `/health` 外所有请求必须带：

```
Authorization: Bearer <token>
```

`/health` 始终公开并返回 200。配置 `--token` 后，只有携带正确 token 的请求才返回 `total`；未带或 token 错误时只返回 `{ "ok": true, "name": "...", "version": "..." }`。未配置 token 时照旧返回 `total`。token 比较使用 `crypto.timingSafeEqual`（先比长度）。

服务用 `--owner <id>` 启动时，该 owner 即部署的唯一身份：请求可以省略 `ownerId`（按它处理），但显式传入其他值会返回 `403 ownerId is not allowed for this deployment`（`GET /v1/feedback`、`/v1/feedback/stats` 的查询串同样适用，且省略时自动按该 owner 过滤）。未配置 `--owner` 时保持原有的按请求 `ownerId` 行为。

响应均为 JSON；错误格式为 `{ "error": "message" }`。请求体上限 1 MB。

## HTTP

### GET /health

无需鉴权，始终返回 200。未配置 `--token` 时返回 `total`；配置后只有鉴权通过才返回 `total`，否则只返回 `ok`、`name`、`version`。

```json
{ "ok": true, "name": "agent-rag", "version": "0.1.0", "total": 42 }
```

配置了 token 但未带 token 或 token 错误时：

```json
{ "ok": true, "name": "agent-rag", "version": "0.1.0" }
```

SDK 的 `AgentRagHttpClient.health()` 把 `total` 标为可选，调用方需自行判断是否存在。

### POST /v1/projects/resolve

```json
{ "remoteUrl": "git@github.com:owner/repo.git", "localPath": "/path/to/repo", "name": "repo" }
```

三个字段至少一个；只给 `localPath` 且配置了 `--project-root` 时服务端才会读取 `.git/config` 的 origin。`remoteUrl` 不是可解析的 URL（含 `%zz`、`%E0%A4%A` 等畸形百分号编码）时返回 `400`。

`serve` 与 `mcp` 均可用可重复的 `--project-root <dir>` 限制 `.git` 发现范围（对应 service 选项 `projectRoots`）。配置后，只有当 `localPath` 的 realpath 位于某个根目录内（按路径分隔符判断前缀，而非裸字符串前缀）时才读取 `.git`；解析出的 gitdir 与 config 的 realpath 也必须位于根内。任一路径越界都按「非仓库」处理：不读取该文件、不补 `remoteUrl`，请求仍按 `localPath` 的 path 别名正常解析为 `projectId`，不会返回 `400`。

未配置 `projectRoots` 时一律不做本地 `.git` 发现（等价空允许列表）：只传 `localPath` 时仍按 path 别名解析为 `projectId`，不会返回 `400`；`serve` 与本地 `mcp` 启动时会打印一行警告：「未配置 --project-root，项目解析不做 .git 发现」。CLI 的 `resolve` 等直接调用 `enrichProjectLocator` 的本地命令不受此默认限制。

```json
{
  "project": {
    "projectId": "prj_ab12cd34ef56ab78",
    "key": "git:github.com/owner/repo",
    "name": "repo",
    "remoteUrl": "git@github.com:owner/repo.git",
    "aliases": ["git:github.com/owner/repo", "path:/path/to/repo"],
    "createdAt": "2026-11-27T00:00:00.000Z",
    "updatedAt": "2026-11-27T00:00:00.000Z"
  }
}
```

### GET /v1/projects

```json
{ "projects": [ /* ProjectIdentity[] */ ] }
```

### POST /v1/context

召回用户 + 项目记忆并渲染注入块。

请求：

```json
{
  "ownerId": "user_me",
  "projectId": "prj_ab12cd34ef56ab78",
  "goal": "修复登录超时",
  "files": ["src/gateway/timeout.ts"],
  "maxChars": 2500,
  "includeSensitive": false,
  "excludeRecordIds": ["rec_already_in_butler_turn"]
}
```

响应：

```json
{
  "text": "<agent-rag-memory>\n…\n</agent-rag-memory>",
  "entries": [
    {
      "id": "…",
      "scope": "project",
      "kind": "convention",
      "title": "发布分支",
      "text": "固定使用 release 分支。",
      "score": 4.2,
      "confidence": 0.9,
      "source": { "kind": "task_result", "ref": "task-1", "client": "wfxm" },
      "updatedAt": "2026-11-27T00:00:00.000Z"
    }
  ],
  "usedChars": 312,
  "truncated": false,
  "userHits": [ /* MemoryHit[] */ ],
  "projectHits": [ /* MemoryHit[] */ ]
}
```

`maxChars` 必须是整数且不小于 `MIN_CONTEXT_MAX_CHARS`（200）；小数、小于 200
或非数字的值返回 `400`，不会静默截断到下限。

### POST /v1/recall

```json
{
  "ownerId": "user_me",
  "projectId": "prj_…",
  "text": "发布",
  "limit": 10,
  "kinds": ["convention", "decision"],
  "tags": ["release"],
  "minConfidence": 0.5,
  "includeSensitive": false,
  "includeExpired": false,
  "includeCandidates": false,
  "rankBy": "score",
  "trackAccess": false
}
```

不传 `projectId` 时检索 user scope，传入则检索 project scope。响应 `{ "hits": MemoryHit[] }`。
`status="candidate"` 的记录（会话投影出的推断事实）默认不返回；只有显式传
`includeCandidates: true`（复盘 / 维护用途）才会出现在结果里，`includeCandidates`
必须是布尔值，否则返回 `400`。`rankBy` 可选 `"score"`（默认，纯检索分）、
`"salience"`（按置信度 × 时间衰减 × 访问计数重排）或 `"feedback"`（按
`检索分 × ranking_profile 权重`重排；先扩大候选再截断，非法值返回 `400`）；`trackAccess`
为 `true` 时召回命中后递增对应记录的 `facts.accessCount`（默认 `false`，非布尔值返回 `400`）。

过滤参数会由 service 统一校验与归一：`limit` 必须是 1..50 的整数，
`minConfidence` 必须在 0..1 之间，`kinds` 中每项 trim 后必须是已定义的 kind，
`tags` 必须是非空数组且每项 trim 后非空。`kinds` / `tags` 会按首次出现的顺序
去重；空元素仍返回 `400`，不会被静默丢弃。`tags` 的归一由 core 的
`normalizeTags` helper 提供，service、CLI、HTTP、MCP 与两个投影器共用同一规则。

### POST /v1/remember

```json
{
  "ownerId": "user_me",
  "scope": "project",
  "projectId": "prj_…",
  "kind": "convention",
  "title": "发布分支",
  "text": "固定使用 release 分支。",
  "facts": { "branch": "release" },
  "tags": ["release"],
  "supersedes": ["mem_old…"],
  "confidence": 0.9,
  "sensitivity": "normal",
  "client": "dsh-wfxm"
}
```

`scope` 省略时按是否传 `projectId` 推断。响应 `{ "record": MemoryRecord }`。

`kind` 必须是已定义的 `MemoryKind`，`sensitivity` 只接受 `normal` / `private` /
`secret`；非法值返回 `400`，错误信息分别以 `invalid kind` / `invalid sensitivity`
开头，不会等到核心层校验才给出模糊错误。`tags` 可选，但与 `/v1/recall` 使用同一
归一逻辑：逐项 trim、按首次出现去重；trim 后为空返回 `400`，错误信息为
`tags must contain non-empty strings`。因此写入 `" release "` 后可用 `release`
召回。

`supersedes` 可选，用于声明本条记录取代哪些旧记录：必须是字符串数组，且每项
trim 后非空；非数组、含空串或含非字符串都返回 `400`（错误信息以 `supersedes`
开头）。写入成功后新记录立即生效，旧记录的 `validTo` 由 core 的
`retireSupersededRecords` 关闭，默认 `/v1/recall` 不再返回旧记录；需要查看历史
时传 `includeExpired: true`。被取代记录必须与新记录处于同一 scope，否则由 core
抛出 `MemoryValidationError`，HTTP 同样映射为 `400`。
### POST /v1/tasks/report

```json
{
  "ownerId": "user_me",
  "projectId": "prj_…",
  "taskId": "task-123",
  "goal": "修复登录超时",
  "summary": "调整网关超时配置，测试通过。",
  "status": "completed",
  "changedFiles": ["src/gateway/timeout.ts"],
  "tests": { "command": "pnpm test", "passed": true },
  "items": [
    {
      "kind": "convention",
      "title": "网关超时",
      "text": "网关超时固定 30s，由 GATEWAY_TIMEOUT_MS 控制。",
      "tags": ["gateway"]
    }
  ],
  "client": "dsh-wfxm",
  "occurredAt": "2026-11-27T00:00:00.000Z"
}
```

`projectId` 可省略，改用 `"project": { "localPath": "/path/to/repo" }` 或 `"project": { "remoteUrl": "…" }`。响应：

```json
{ "projectId": "prj_…", "written": 2, "recordIds": ["…"], "issues": [] }
```

`items[].tags` 与手工写入共用 core 的 `normalizeTags` 规则：逐项 trim、按首次
出现去重，trim 后为空不会入库，而是写入响应的 `issues`，例如
`tags must contain non-empty strings (index 1 is empty after trimming)`。因此
item 写入 `" release "` 后可用 `recall --tag release` 命中。

`tests` 若提供必须是对象：`command` trim 后非空、`passed` 为布尔、`summary`
若存在为字符串；`occurredAt` 若提供必须能被 `Date.parse` 解析。任一非法直接返回
`400`（MCP 为 `isError`），不会出现「200 但 `written=0`」的半成功。

### POST /v1/sessions/report

```json
{
  "ownerId": "user_me",
  "sessionId": "session-1",
  "summary": "用户确认发布分支固定为 release。",
  "profile": {
    "displayName": "小王",
    "communicationStyle": "先结论后细节",
    "preferences": ["中文回复"],
    "commitments": ["本周只做稳定性修复"]
  },
  "facts": [
    { "kind": "relationship", "title": "同事小李", "text": "负责发布审批。" }
  ],
  "client": "dsh-wfxm"
}
```

响应同任务上报（无 `projectId`）。`facts[].tags` 同样走 core 的 `normalizeTags`
规则（trim、按首次出现去重）；trim 后为空时记录不会写入，原因出现在响应的
`issues` 中。

`facts[]` 的 `title` / `text` trim 后必须非空；`kind`、`confidence`（0..1）、
`sensitivity`、`status`（`candidate` / `confirmed`）非法，或 `profile` 的字符串字段/字符串数组/`relationships[].name` /
`relationships[].relation` 类型不对时，直接返回 `400`（MCP 为 `isError`），不再
静默丢弃事实。`occurredAt` 规则与 `/v1/tasks/report` 相同。

`facts[].status` 省略时按 `candidate` 写入：它是模型从会话里推断出的事实，默认不参与
召回与注入，直到 owner 用同一 `sessionId` + 同一事实标题、`status: "confirmed"` 重新上报
（`occurredAt` 需晚于上一次，否则事件 id 相同会被幂等跳过）。画像记录本身始终是
`confirmed`。

`profile` 可以只传本次变化的部分：service 会读取同一 owner 的 `user-profile` 记录，把
本次未提供的 `displayName` / `communicationStyle` / `preferences` / `commitments` /
`relationships` 合并回来，因此只上报 `summary` 的会话不会清空既有画像。直接调用嵌入式
`project("butler-session")` 不经过该合并，仍按会话覆盖。

### POST /v1/forget

> **破坏性变更：** 该接口现在必须显式发送 `"confirm": true`，省略 `confirm`、
> 传 `false` 或传非布尔值都会返回 400，请求不会删除任何记录。此前省略
> `confirm` 也能整域删除的调用方需要同步修改。

三种模式互斥，响应统一为 `{ "deleted": N }`：

| 模式 | 请求体 | 删除范围 |
| --- | --- | --- |
| 按 id 删单条 | `{ "id": "mem_…", "confirm": true }` | 全局 id 匹配的单条记录，不要求 `ownerId` / `projectId` |
| 按来源删 | `{ "source": "wfxm", "confirm": true }` | 所有 `source.client` 严格等于该值的记录，跨 user / project scope，不按 owner 或 project 过滤 |
| 按域删 | `{ "ownerId": "user_me", "projectId": "prj_…", "confirm": true }` | 该 owner 的 user scope（省略 `projectId`）或指定 project scope |

按 id 删除单条记录：

```json
{ "id": "mem_ab12cd34", "confirm": true }
```

按来源撤销某个助手的全部写入：

```json
{ "source": "wfxm", "confirm": true }
```

整域删除（不传 `id` / `source` 时走此模式）：

```json
{ "ownerId": "user_me", "projectId": "prj_…", "confirm": true }
```

- `confirm` 必须为 `true`；缺失、`false` 或非布尔值返回 400。
- `id` 与 `source` 同时出现返回 400，二者只能选一个；都不传时按域删除。
- `id` / `source` 与 `ownerId` / `projectId` 同时出现也返回 400：id/source 模式是全局删除，不接受域参数；各模式的取值互不重叠。
- 按 id 删除不存在的记录返回 200 与 `{ "deleted": 0 }`；按来源没有匹配记录时同样返回 `{ "deleted": 0 }`。
- 整域删除时省略 `projectId` 删除整个 user scope。
- SDK 的 `AgentRagHttpClient.forget` 已同步发送 `confirm: true`，并支持
  `{ id }` 与 `{ source }`；原有的 `{ ownerId, projectId }` 整域调用保持可用。
  带 `id` / `source` 时若显式传 `ownerId` / `projectId` 会在本地直接抛错；
  未显式传时按全局删除处理，不注入构造函数的默认 owner。

成功响应示例：

```json
{ "deleted": 3 }
```

### GET /v1/forgotten

列出当前 owner 可恢复的遗忘（`superseded`）记录摘要。查询参数支持
`ownerId`（与部署 owner 不一致时返回 403）、`projectId`（仅列指定项目；
省略时列出该 owner 所有 scope）与 `limit`（1..50 的整数，超出或非法返回 400）。
返回 `{ "forgotten": [{ "id", "title", "reason" }] }`，不包含因 `revised:`
而被替代的记录。

### POST /v1/expire

把当前 owner 名下的 TTL 过期记录归档为可恢复的遗忘记录。请求体为
`{ "ownerId"?: "…", "projectId"?: "…", "ttlDays"?: 180, "now"?: "2026-01-01T00:00:00Z" }`。
`ttlDays` 可选，提供时必须是有限正整数，省略时沿用 store 默认（180 天）；
`now` 可选，提供时必须是合法 ISO 时间，省略时使用服务端当前时间。传
`projectId` 只检查该 project scope；省略时检查当前 owner 的 user scope 及其
所有 project scope，不会影响其他 owner。成功返回
`{ "expired": [{ "id": "mem_…", "reason": "expired" }] }`，归档后的记录可通过
`GET /v1/forgotten` 列出并用 `POST /v1/restore` 恢复。
SDK 提供对应的 `AgentRagHttpClient.markExpired`。

### POST /v1/restore

恢复遗忘记录，请求体为 `{ "ownerId"?: "…", "projectId"?: "…", "ids": ["mem_…"] }`。
`ids` 必须是非空字符串数组，元素 trim 后不能为空；省略 `projectId` 时按 owner
范围校验，传入时记录必须属于该 project。恢复前会校验每条已知记录的所有权与
project 边界，跨 owner 或跨 project 返回 400 且不执行恢复；未知或不可恢复的 id
跳过。成功返回 `{ "restored": ["mem_…"] }`，恢复后的记录状态为 `confirmed`。
SDK 提供对应的 `AgentRagHttpClient.listForgotten`、`markExpired` 与 `restore`。

### POST /v1/compact

把当前 owner 指定作用域内的 active 记录事实压缩为摘要；默认只读，不修改或删除
任何原记录。请求体为 `{ "ownerId"?: "…", "projectId"?: "…", "maxChars"?: 2500,
"apply"?: false }`：传 `projectId` 时读取该 project scope，省略时读取 user scope；
`maxChars` 可选，必须是整数且 `>= 0`，省略时使用默认值 `2500`；`apply` 可选，必须是
布尔值，省略时为 `false`。仅 `confirmed` 或未设置 `status` 的记录参与压缩，
`candidate` 与 `superseded` 记录会被忽略。成功返回
`{ "summary": "…", "total": 2, "kept": 1, "dropped": 1, "applied": false,
"supersededIds": [] }`：`total` 是 active 事实总数，`kept` / `dropped` 分别是被保留与
被预算裁剪的事实数；`summary` 用 `; ` 连接保留的 `<subject> <predicate> <value>`，
`maxChars` 为 0 时摘要为空字符串。当 `apply` 为 `true` 时，事实全被裁剪的源记录会被
标记为 `superseded`（不写入 `revised:` 原因，因此可通过 `GET /v1/forgotten` 与
`POST /v1/restore` 恢复），其 id 按源记录顺序列在 `supersededIds` 中；只读模式返回
`applied: false` 与空的 `supersededIds`。非法 `maxChars` 或 `apply` 返回 400。

### GET /v1/history

按记录 id 返回完整修订链，查询参数为 `id`（必填）与可选的 `ownerId`、
`projectId`。返回 `{ "history": [MemoryRecord, ...] }`，按从旧到新排序，最多
100 条；未知 id 返回空数组。`ownerId` 与部署 owner 不一致时返回 403；记录属于
其他 owner 或 `projectId` 不匹配时返回 400。

### POST /v1/revise

修订一条记录并保留旧版本，请求体为
`{ "ownerId"?: "…", "projectId"?: "…", "id": "mem_…", "patch": { ... } }`。
`patch` 必须是非空对象，只接受可变字段：`kind`、`title`、`text`、`facts`、
`tags`、`source`、`confidence`、`sensitivity`、`validFrom`、`validTo`；不可修改
`id`、`ownerId`、`scope`、`projectId`、`status`、`checksum`、`supersedes`、
`prevId`、`reason`、`createdAt`、`updatedAt` 等元数据。非法或空 patch、未知 id、
跨 owner/project 返回 400；修订已 `superseded` 的记录返回 400。成功返回
`{ "record": MemoryRecord }`：新记录分配新 id，设置 `prevId` 与 `supersedes`，
旧版本状态变为 `superseded` 且 `reason` 为 `revised:<newId>`。SDK 提供对应的
`AgentRagHttpClient.history` 与 `revise`。

### GET /v1/audit/conflicts

只读 O2 体检：在同一 `ownerId` 下，找出多个 **可注入**（`confirmed` 或 legacy 无 status）
记录共享 **同一 scope + kind + title** 的槽位。不自动 supersede。

| 参数 | 说明 |
| --- | --- |
| `ownerId` | 与写接口一致；配置 token 时可省略（用服务端默认 owner） |
| `limit` | 最多返回多少组冲突（默认 20） |

响应示例：

```json
{
  "scanned": 120,
  "groups": [
    {
      "scope": "user",
      "ownerId": "user_me",
      "kind": "preference",
      "title": "回复风格",
      "recordIds": ["rec-a", "rec-b"]
    }
  ]
}
```

`candidate` / `superseded` 记录不参与扫描。供 dsh-wfxm `mem_health` 与巡检拉取。

### GET /v1/stats

默认只返回 `total` 与 `byScope`：

```json
{
  "total": 42,
  "byScope": { "user\u0000user_me\u0000": 10, "project\u0000user_me\u0000prj_…": 32 }
}
```

可通过查询参数按需追加分组，两个参数可以同时使用：

| 参数 | 取值 | 说明 |
| --- | --- | --- |
| `byKind` | `true` / `false` / `1` / `0` | 为 `true` 或 `1` 时追加 `byKind` |
| `bySource` | `true` / `false` / `1` / `0` | 为 `true` 或 `1` 时追加 `bySource` |
| `byFeedback` | `true` / `false` / `1` / `0` | 为 `true` 或 `1` 时追加 `feedback`（反馈计数，见 §反馈） |

例如 `GET /v1/stats?byKind=true&bySource=1`：

```json
{
  "total": 42,
  "byScope": { "user\u0000user_me\u0000": 10, "project\u0000user_me\u0000prj_…": 32 },
  "byKind": { "note": 30, "decision": 12 },
  "bySource": { "wfxm": 25, "dsh-wfxm": 14, "unknown": 3 }
}
```

`bySource` 按 `source.client` 聚合；缺失或空白 `source.client` 的记录计入 `unknown`。
布尔参数只接受 `true` / `false` / `1` / `0`，其他值返回 400，错误信息会指出非法
参数名。CLI `stats` 与 MCP `memory_stats` 同样默认只输出 `total` 与 `byScope`，
需要时再分别展开。

SDK 的 `AgentRagHttpClient.stats({ byKind, bySource })` 仅在对应字段为 `true`
时附加 `?byKind=1` / `?bySource=1`；本地 `AgentRagService.stats(options)` 接受
同一选项并透传，MCP `memory_stats` 也把布尔参数下传给当前后端。

`/v1/stats` 与 `/v1/projects` 是进程级视图：同一 token 下 `byScope` 会包含所有 owner
的 scope 键，项目列表也会展示所有本地路径。它们面向单 token/单信任域部署；多租户应
每个 owner 独立部署或前置网关过滤，而不是依赖这两个接口做隔离。

### GET /v1/export

导出与 CLI `export` 相同的 JSONL（每条完整 `MemoryRecord`，含版本链字段
`supersedes` / `prevId` / `validTo` / `reason` / `tags` / `facts` / `checksum`）。

| 参数 | 取值 | 说明 |
| --- | --- | --- |
| `scope` | `user` / `project` | 可选，按 scope 过滤；非法值返回 400 |
| `ownerId` | string | 可选；部署配置了 canonical owner 时只允许该 owner |

响应：

```json
{
  "format": "agent-rag-memory-jsonl",
  "version": 1,
  "count": 3,
  "checksum": "<sha256 of jsonl>",
  "jsonl": "{\"id\":\"...\",...}\n"
}
```

### POST /v1/import

按 `id` + `checksum` 幂等导入 JSONL，语义与 CLI `import` 完全一致：校验在写入前完成，
同 `id` 同 checksum 计入 `skipped`，同 `id` 不同 checksum 默认整批拒绝（400），
`force: true` 时覆盖并计入 `overwritten`。

```json
{ "jsonl": "{\"id\":\"...\",...}\n", "force": false }
```

响应：`{ "imported": 2, "skipped": 1, "overwritten": 0 }`。

---

## 反馈（recall feedback）

反馈记录"记忆被召回/注入之后发生了什么"，是**独立事件表**：不进全文索引、不参与
排序打分，也不会改变任何记录。它用于事后评估（例如"注入的约定有多少被真正采纳"）。

| 字段 | 取值 |
| --- | --- |
| `surface` | `recall`（召回）或 `inject`（上下文注入） |
| `action` | `shown`（展示）/ `referenced`（被引用）/ `adopted`（被采纳）/ `corrected`（被修正）/ `ignored`（被忽略） |
| `recordId` | 必须存在、属于同一 `ownerId`，且不是 `candidate`（未确认的候选不参与召回，也不能收到反馈） |
| `query` / `reason` | 可选文本；`query` 为触发召回/注入的查询，`reason` 为简短说明 |
| `occurredAt` | 事件发生时间（ISO）；重试时重发同一值即可幂等 |
| `id` | 可选幂等键；省略时由 `ownerId + recordId + surface + action + query + occurredAt` 派生 |

> 幂等：同一 `id`（或同一组字段 + 同一 `occurredAt`）重复写入只会保留第一行，
> 响应里的 `duplicates` 会计数。省略 `occurredAt` 时服务端用当前时间，**重试会产生新行**，
> 因此自动重试应显式传 `occurredAt` 或 `id`。

### POST /v1/feedback

单条写入：

```json
{
  "ownerId": "user_me",
  "recordId": "mem_ab12cd34",
  "surface": "recall",
  "action": "adopted",
  "query": "发布分支",
  "reason": "owner 采用了这条约定",
  "client": "dsh-wfxm",
  "occurredAt": "2026-11-30T10:00:00.000Z"
}
```

批量写入（一次最多 100 条，任一条非法则整批不写入）：

```json
{
  "events": [
    { "recordId": "mem_a", "surface": "recall", "action": "shown", "occurredAt": "2026-11-30T10:00:00.000Z" },
    { "recordId": "mem_b", "surface": "inject", "action": "ignored", "occurredAt": "2026-11-30T10:01:00.000Z" }
  ]
}
```

响应：

```json
{ "accepted": 2, "duplicates": 0 }
```

`projectId` 省略时取记录自身的项目；显式传入但与记录不一致返回 400。

### GET /v1/feedback

按 `ownerId`（必填，或使用服务端默认 owner）读取事件，最新在前。可选过滤：
`projectId`、`recordId`、`surface`、`action`、`since`、`until`（按 `occurredAt`，
闭区间）、`limit`（1..1000，默认 100）。

```json
{ "events": [ { "id": "…", "recordId": "mem_a", "surface": "recall", "action": "shown", "occurredAt": "…", "createdAt": "…" } ] }
```

### GET /v1/feedback/stats

同一组过滤条件，返回 `{ total, byAction, bySurface }`：

```json
{ "total": 3, "byAction": { "shown": 1, "adopted": 2 }, "bySurface": { "recall": 2, "inject": 1 } }
```

### GET /v1/ranking-profile

从反馈事件推导的只读排序画像（不写 `memory_records`）。可选查询参数 `ownerId`、`now`（ISO，
用于确定性衰减/测试）。返回：

```json
{
  "entries": [
    { "recordId": "mem_a", "weight": 1.1, "net": 1, "shown": 0, "referenced": 0, "adopted": 1, "corrected": 0, "ignored": 0 }
  ],
  "weights": { "mem_a": 1.1 }
}
```

权重规则：`adopted` +1、`referenced` +0.5、`corrected` -1、`ignored` -0.5、`shown` 0，
按 90 天半衰期衰减；`weight = clamp(0.5, 1.5, 1 + 0.1 * net)`。`/v1/recall` 的
`rankBy: "feedback"` 与 `assembleButler` / task inject 的排序共用这份画像（无反馈时顺序不变）。

### 状态码

| 状态码 | 含义 |
| --- | --- |
| 200 | 成功 |
| 400 | 参数或记录校验失败 |
| 401 | 未带 token 或 token 错误（`/health` 除外，始终返回 200） |
| 404 | 路径不存在 |
| 405 | 方法不支持 |
| 413 | 请求体过大 |
| 500 | 内部错误（详情只写服务端日志） |

## MCP 工具

MCP 有两种传输，暴露同一组工具与同一份记忆：

- **stdio**：`agent-rag mcp --owner <id>` 由助手本地拉起，适合单机；
- **Streamable HTTP**：`agent-rag serve --owner <id> --mcp` 在 JSON API 同端口提供
  `POST /mcp`（无状态，每个请求独立 server/transport），鉴权与 JSON API 相同，
  客户端用 `Authorization: Bearer <token>`。`GET` / `DELETE /mcp` 返回 405。
  远程模式不需要在助手侧安装 Node，云端/多助手可直接连一个共享服务。

`--project <path>` 可设置默认项目；远程 MCP 的默认项目来自 `serve --project`。
工具声明了 MCP `annotations`（`memory_context` / `memory_recall` / `memory_stats` /
`memory_list_forgotten` / `memory_history` 为 `readOnlyHint: true`，
`memory_feedback` / `memory_expire` / `memory_restore` 为 `idempotentHint: true`），
`memory_context` / `memory_recall` / `memory_feedback` / `memory_stats` /
`memory_list_forgotten` / `memory_expire` / `memory_restore` / `memory_history` / `memory_revise`
同时返回 `structuredContent`，便于强类型客户端直接消费。

| 工具 | 参数 | 返回 |
| --- | --- | --- |
| `memory_context` | `goal?`, `files?`, `projectId?`, `maxChars?`, `includeSensitive?` | 注入文本块（无命中时提示 no relevant memory） |
| `memory_recall` | `text`, `scope?`, `projectId?`, `limit?`, `kinds?`, `tags?`, `minConfidence?`, `includeSensitive?`, `includeExpired?`, `includeCandidates?`, `rankBy?`, `trackAccess?` | 命中列表 JSON |
| `memory_remember` | `kind`, `title`, `text`, `scope?`, `projectId?`, `facts?`, `tags?`, `supersedes?`, `confidence?`, `sensitivity?` | 新记录 JSON |
| `memory_report_task` | `taskId`, `goal`, `summary`, `status`, `projectId?`, `project?`, `changedFiles?`, `tests?`, `items?` | `{ projectId, written, recordIds, issues }` |
| `memory_report_session` | `sessionId`, `summary`, `profile?`, `facts?`（`facts[].kind?` 须为 `MemoryKind`；`facts[].tags?`、`facts[].confidence?` 0..1、`facts[].sensitivity?` 为 `normal` / `private` / `secret`） | `{ written, recordIds, issues }` |
| `project_resolve` | `remoteUrl?`, `localPath?`, `name?` | `ProjectIdentity` |
| `memory_feedback` | `recordId`, `action`, `surface?`（默认 `recall`）, `query?`, `reason?`, `occurredAt?` | `{ accepted, duplicates }` |
| `memory_stats` | `byKind?`, `bySource?` | 默认 `{ total, byScope }`；对应参数为 `true` 时追加 `byKind` / `bySource` |
| `memory_list_forgotten` | `projectId?`, `limit?` | `{ forgotten: [{ id, title, reason }] }`；`limit` 为 1..50 |
| `memory_expire` | `projectId?`, `ttlDays?`, `now?` | `{ expired: [{ id, reason }] }`；省略 `projectId` 时覆盖当前 owner 的所有 scope，归档后可进 `memory_list_forgotten` |
| `memory_restore` | `ids`, `projectId?` | `{ restored: string[] }`；跨 owner/project 的已知 id 报错，未知 id 跳过 |
| `memory_history` | `id`, `projectId?` | `{ history: MemoryRecord[] }`；按从旧到新返回修订链，未知 id 返回空数组 |
| `memory_revise` | `id`, `patch`, `projectId?` | `{ record: MemoryRecord }`；`patch` 只接受可变字段，旧版本保留为 `superseded` |

`memory_stats` 与 CLI `stats` 对齐：默认只返回 `total` 与 `byScope`；只有
`byKind` / `bySource` 显式为 `true` 时才追加对应分组，显式 `false` 或省略均
不返回（store 无法提供时以空对象表示）。

`memory_recall` 的 `kinds` 在 MCP 参数解析期逐项 trim 后按 `MemoryKind`
枚举校验：非法值直接返回 `invalid kind`（`isError`），不会进入 service；
通过校验的值再由 service 按首次出现顺序去重。`tags` 由 service 在 trim 后
去重，空元素仍报错；`tags` 为 any-of，`minConfidence`、`includeSensitive`、
`includeExpired` 与 `limit` 也下传到同一 service 召回逻辑。
`memory_context` 的 `includeSensitive` 会同时作用于用户记忆与项目记忆的注入
查询，`maxChars` 必须是 >= 200 的整数。`memory_remember` 的 `kind` 与
`sensitivity` 同样在写入前校验，非法值直接报错；其 `tags` 也走与 recall 相同的
core `normalizeTags` 规则（trim、按首次出现去重，空元素报错），保证三端写入一致。
`memory_remember` 的 `supersedes` 会原样透传给 service：schema 接受字符串数组，
service 再校验每项 trim 后非空，并在写入前校验目标 scope；跨 scope 的 id 由
core 抛 `MemoryValidationError`，且不会留下已写入的新记录。
`memory_recall` 与 `memory_remember` 的 `scope` 必须与 `projectId` 一致：
`scope=project` 但解析后没有 `projectId`（包括默认项目也未配置）时报错；
显式传入 `projectId` 且 `scope=user` 同样报错，不会静默改查/改写 user scope。
`memory_report_task` / `memory_report_session` 的 `tests`、`facts`、`profile`
校验与 HTTP 相同，非法时返回 `isError`。
`memory_feedback` 只写反馈事件：`action` 在参数解析期按
`shown|referenced|adopted|corrected|ignored` 校验，`surface` 只能是
`recall|inject`；记录不存在、不属于当前 owner 或是 `candidate` 时返回 `isError`，
不会写入任何事件。
`memory_report_task` 的 `items[].kind` 仍只接受 `decision` / `convention` /
`recipe` / `issue` / `note` / `task_summary` 子集。`memory_report_session` 的
`facts[].kind` 则在参数解析期按完整 `MEMORY_KINDS` 枚举校验，非法值直接返回
`isError`；`facts[].confidence` 限制在 0..1，`facts[].sensitivity` 只接受
`normal` / `private` / `secret`，两者随 fact 写入记录。`memory_report_task`
的 `items[].tags` 与 `memory_report_session` 的 `facts[].tags` 使用同一规则；
trim 后为空的 tag 不会写入，原因出现在返回的 `issues` 中。

推荐的助手侧调用顺序：

1. 会话开始：`memory_context({ goal })`，把返回文本拼进 system prompt。
2. 执行中遇到明确约定/决策：`memory_remember(...)`。
3. 任务结束：`memory_report_task(...)`，把结论沉淀到项目作用域。
4. 用户画像有变化：`memory_report_session(...)`。
5. 命中记忆被采纳/修正/忽略时：`memory_feedback(...)`，带上 `occurredAt` 便于重试幂等。

## CLI

命令行入口为 `agent-rag <command>`（仓库内可直接
`node packages/server/src/cli.ts <command>`）。除 `version` 外，通用选项包括
`--data-dir <dir>`、`--store json|sqlite|memory`、`--owner <id>` 等；本地默认读写
`~/.agent-rag/`（可用 `AGENT_RAG_HOME` 覆盖）。`--store sqlite` 使用
`<data-dir>/memory.sqlite`（SQLite FTS5 原型，依赖 Node 内置 `node:sqlite`，排序暂
不含内存索引的短语加成）；`--store memory` 仅用于测试，进程退出即丢失。

`serve` 与 `mcp` 支持可重复的 `--project-root <dir>`：只对 realpath 位于这些根目录内的 `localPath` 做 `.git` 发现，且 gitdir/config 的 realpath 也必须在根内；越界按非仓库处理，不会返回 `400`。未配置时一律不做本地 `.git` 发现（等价空允许列表），仍按 path 别名解析，启动时打印一行警告。CLI 的 `resolve` / `recall` / `remember` / `inject` / `forget` 同样接受可重复的 `--project-root`：传入时套用相同的根目录限制；不传时保持原有的不受限行为（本地命令不打印该警告）。

| 命令 | 说明 |
| --- | --- |
| `serve [--host <host>] [--port <port>] [--token <token>] [--project-root <dir> ...]` | 启动 HTTP API；`--project-root` 限制本地 `.git` 发现范围（可重复） |
| `mcp [--remote <url>] [--token <token>] [--project <path>] [--project-root <dir> ...]` | 运行 MCP stdio 服务；`--project-root` 限制本地 `.git` 发现范围（可重复） |
| `version [--json]` | 打印版本号 |
| `resolve` | 把仓库路径 / git remote 解析为稳定 `projectId` |
| `remember` | 写入一条记忆 |
| `recall [query]` | 按作用域召回，支持 kind / tag / 置信度过滤与过期、敏感记录开关 |
| `inject` | 生成可注入的上下文块 |
| `stats [--by-kind] [--by-source]` | 输出记录计数 |
| `feedback add\|list\|stats [--record <id>] [--action <action>] [--surface <s>] [--query <t>] [--reason <t>] [--occurred-at <ISO>] [--since <time>] [--until <time>] [--limit <n>]` | 写入/读取召回反馈，或输出按 action 的计数 |
| `export --out <path> [--scope user\|project] [--source <client>] [--since <time>] [--until <time>] [--timezone <IANA>] [--force]` | 按可选条件导出 JSONL（默认全部记录） |
| `import --in <path> [--force]` | 从 JSONL 按 id + checksum 导入；冲突默认整批不写入，`--force` 覆盖 |
| `forget [--id <id>] [--source <client>] [--dry-run] [--yes]` | 删除整个作用域、按来源撤销，或按 id 删除单条记忆（`--id` 与 `--source` 互斥） |
| `expire [--ttl-days <n>] [--now <ISO>]` | 把当前 owner 的 TTL 过期记录归档为可恢复的遗忘记录；省略 `--project` / `--project-id` 时覆盖所有 scope |
| `compact [--max-chars <n>] [--apply]` | 把作用域内 active 记录事实压缩为摘要；默认只读，`--apply` 把事实全被裁剪的源记录标为可恢复的 `superseded`；传 `--project` / `--project-id` 时读取 project scope，否则读取 user scope |
| `purge --expired [--dry-run] [--yes]` | 删除 `validTo` 已过期的记录（跨作用域） |

### `recall [query]`

按作用域召回记忆，结果以 JSON 数组输出（每项含 `record`、`score`、
`matchedTerms`）。默认检索当前 `--owner` 的 user scope；传 `--project` /
`--project-id` 时检索 project scope。不传 query 或传空字符串时，返回该作用域内的
近期记录。

过滤选项：

- `--kind <kind>`：按 kind 过滤，可重复；多个 kind 为 any-of，trim 后去重。
- `--tag <tag>`：按 tag 过滤，可重复；多个 tag 为 any-of（命中任一即可），
  trim 后去重。
- `--min-confidence <0-1>`：仅返回 `confidence >= n` 的记录，边界值包含在内。
- `--include-expired`：包含 `validTo` 已过期的记录；默认过滤。
- `--include-sensitive`：包含 `sensitivity=secret` 的记录；默认过滤。
- `--limit <n>`：最多返回 n 条，必须是 1..50 的整数，默认 10。

`--kind` / `--tag` 对 `recall` 可重复传入，值会先 trim 再去重；`remember --kind`
仍是单值选项，`remember --tag` 同样可重复，并在 service 写入前 trim、按首次出现
去重。非法 `--kind`、trim 后为空的 `--tag`、`--min-confidence` 超出 0..1 或
`--limit` 不是 1..50 的整数时，命令在 stderr 报 `[agent-rag] ...` 并以 1 退出
（`remember --tag` 的错误信息为 `tags must contain non-empty strings`）。

```bash
# kind / tag 组合过滤（多个值为 any-of）
agent-rag recall --owner user_me --project . 发布 \
  --kind convention --kind decision --tag release

# 只要置信度 >= 0.5 的记录
agent-rag recall --owner user_me --project . 发布 --min-confidence 0.5

# 限制返回条数（1..50）
agent-rag recall --owner user_me --project . 发布 --limit 20

# 显式包含过期与 secret 记录（谨慎使用）
agent-rag recall --owner user_me --include-sensitive --include-expired
```

### `inject`

生成可拼进 system prompt 的记忆块，结果写到 stdout，统计信息写到 stderr。

- `--goal <text>`：当前任务目标，也作为召回查询。
- `--max-chars <n>`：上下文字符预算，默认 2500；必须是 >= 200 的整数。
- `--include-sensitive`：注入时包含 `sensitivity=secret` 的记录；默认过滤。

`--max-chars` 为小数、小于 200 或非数字时，命令在 stderr 报
`[agent-rag] invalid --max-chars` 并以 1 退出。

```bash
agent-rag inject --owner user_me --project . --goal "修复登录超时"
agent-rag inject --owner user_me --project . --goal "修复登录超时" --include-sensitive
```

### `remember`

写入一条记忆，结果以 JSON 输出。

- `--kind <kind>`：必填，单值；必须是已定义的 `MemoryKind`。
- `--sensitivity <level>`：可选，只接受 `normal` / `private` / `secret`。
- `--tag <tag>`：可选，可重复；每项先 trim、按首次出现去重，trim 后为空则拒绝。
  例如 `--tag " release "` 写入后，`recall --tag release` 可以命中。
- `--confidence <0-1>`：可选，写入置信度，必须在 0..1 之间（含边界）。
- `--supersedes <id>`：可选，可重复；声明本条记录取代哪些旧记录。目标必须与新
  记录同 scope，跨 scope 会在写入前报错（`superseded record ... is outside scope ...`）
  并以 1 退出，且不会留下新记录。
- `--valid-from <ISO>` / `--valid-to <ISO>`：可选，写入有效期；必须是 `Date`
  可解析的 ISO 时间。两者同时给出时，`--valid-to` 必须晚于 `--valid-from`，
  否则在读取 store 之前直接拒绝。
- `--facts <json>`：可选，JSON 对象；值只接受 string / number / boolean / null，
  嵌套对象、数组等其它类型会被拒绝。
- 非法 `--kind` / `--sensitivity` / `--tag` / `--confidence` / `--valid-from` /
  `--valid-to` / `--facts` 会在 stderr 报 `invalid --kind` / `invalid --sensitivity` /
  `tags must contain non-empty strings` / `invalid --confidence` /
  `invalid --valid-from` / `invalid --valid-to` / `invalid --facts` 并以 1 退出。

```bash
agent-rag remember --owner user_me --kind preference --title 回复风格 \
  --text "先结论，后细节。" --sensitivity private \
  --confidence 0.9 --valid-from 2026-01-01T00:00:00.000Z \
  --valid-to 2026-12-31T23:59:59.999Z \
  --facts '{"source":"manual","priority":2,"active":true,"note":null}'
```

### `stats [--by-kind] [--by-source]`

默认只输出 `total` 与 `byScope`。`--by-kind` 追加 `byKind`，`--by-source` 追加
`bySource`，两个选项可以同时使用。

`bySource` 按 `source.client` 聚合记录数；缺失或空白 `source.client` 的记录统一
归入 `unknown`。空库输出 `total: 0` 与空的 `bySource` 对象。

```bash
agent-rag stats --by-source
agent-rag stats --by-kind --by-source
```

```json
{
  "total": 3,
  "byScope": { "user\u0000user_me\u0000": 1, "project\u0000user_me\u0000prj_ab12": 2 },
  "bySource": { "wfxm": 2, "unknown": 1 }
}
```

### `feedback add|list|stats`

```bash
# 记录一条"被采纳"反馈（occurredAt 固定后，重试是幂等的）
agent-rag feedback add --owner user_me --record mem_ab12cd34 \
  --action adopted --query "发布分支" --occurred-at 2026-11-30T10:00:00.000Z

# 读取最近事件（可按 record / action / surface / 时间过滤）
agent-rag feedback list --owner user_me --since 2026-11-01

# 按 action 汇总
agent-rag feedback stats --owner user_me --stats
```

`add` 要求 `--record` 与 `--action`；记录不存在、不属于当前 owner 或是 `candidate`
时退出码为 1，不写入任何事件。`list` 默认最新在前，`--limit` 范围 1..1000。
`stats` 子命令与 `--stats` 等价。

### `export --out <path>`

导出记忆记录为 JSONL：每行一个完整的 `MemoryRecord` JSON 对象，记录按 `id` 排序，
文件以换行结尾。默认导出 store 中的**全部**记录，不区分 user / project 作用域，
也不过滤 `secret` 或已过期记录。

导出文件含 secret，权限 0600：文件内容保留 `secret` 记录（备份需要，不做脱敏），
因此写入后权限固定为 `0600`（仅属主可读写）；新建文件与 `--force` 覆盖已有文件
都会收紧到 `0600`。

可选过滤条件，可任意组合，全部按 AND 生效：

- `--scope user|project`：只导出指定作用域；其他值报错。
- `--source <client>`：只导出 `source.client` 严格等于 `<client>` 的记录；空值报错。
- `--since <time>`：只导出 `createdAt >= time` 的记录（闭区间）。
- `--until <time>`：只导出 `createdAt <= time` 的记录（闭区间）。
- `--timezone <IANA>`：纯日期边界及无偏移日期时间使用的 IANA 时区；默认进程
  本地时区。

`--since` / `--until` 接受以下时间值：

- **纯日期** `YYYY-M-D`（月、日各 1-2 位，如 `2026-2-3`）按 `--timezone`
  指定的时区解释，默认**进程本地时区**：`--since` 取当天 `00:00:00.000`；
  `--until` 取**次日本地 `00:00` 起始减 1ms**，因此会包含当天全天，且在
  DST 当天 `23:59` 不存在或本地 `00:00` 缺失的时区仍覆盖完整本地日。
- **ISO 日期时间** `YYYY-M-D[T|t|空格]HH:MM[:SS[.f+]]`，偏移支持 `Z`、`z`、
  `±HH:MM`、`±HHMM`；月、日、时、分、秒均允许 1-2 位。小数秒 1 位及以上，
  按毫秒截断/补齐（`.5`→500ms、`.1234`→123ms），与 `Date.parse` 一致；
  `T24:00:00`（分、秒、毫秒均为 0）折算为次日 `00:00`。带偏移时按偏移计算
  （例如 `2026-2-3T12:00:00+08:00` 即 `2026-02-03T04:00:00.000Z`）；
  无偏移时按 `--timezone` 解释，未指定时使用进程本地时区。
- 其他可被 `Date` 解析的格式保持原行为。

显式 `--timezone UTC` 与 `--timezone Asia/Shanghai` 得到不同的 UTC 边界；
实现使用 `Intl`，结果不依赖 CLI 进程自身的 `TZ`，跨机可复现。非法时区
（如 `Mars/Olympus`）报 `invalid --timezone` 并以 1 退出，不写输出文件。

任何以 `YYYY-M-D` 开头且后接 `T`、`t`、空格或字符串结束的值（纯日期及 ISO
日期时间等），都会**先校验年月日（含闰年）**：`2026-02-30`、
`2026-2-30t00:00:00Z`、`2026-02-29T12:00:00+08:00`、`2026-04-31T00:00:00Z`
等非法日期报 `invalid --since` / `invalid --until`（`not a valid calendar date`），
以 1 退出且不写输出文件。ISO 日期时间的非法时间或偏移（如 `T25:00`、
`+25:00`、`+08:60`）分别报 `not a valid time` / `not a valid time offset`。
`--since` 晚于 `--until` 也会报错。

`--since`、`--until`、`--timezone` 只属于 `export`；`stats`、`recall`、`inject`、
`remember`、`forget`、`purge`、`import` 等命令传入时会由参数解析报
`Unknown option` 并以 1 退出，不会静默忽略。

```bash
agent-rag export --out ~/agent-rag-backup.jsonl
agent-rag export --data-dir /srv/agent-rag --out /tmp/memory.jsonl

# 组合过滤：project scope、来源 dsh-wfxm、createdAt 在 2026 年内
agent-rag export --out ~/agent-rag-2026.jsonl \
  --scope project --source dsh-wfxm --since 2026-01-01 --until 2026-12-31

# 单数字月/日 + 指定时区（与进程 TZ 无关）
agent-rag export --out ~/agent-rag-q1.jsonl \
  --since 2026-1-1 --until 2026-3-31 --timezone Asia/Shanghai
```

目标文件已存在时默认拒绝覆盖并以非 0 退出；确认覆盖需加 `--force`。覆盖已有文件后
权限同样收紧为 `0600`。

```bash
agent-rag export --out ~/agent-rag-backup.jsonl --force
```

成功时输出 `{ "exported": N, "out": "..." }`（JSON）。过滤后没有匹配记录时
`exported` 为 `0`，仍会写出空 JSONL 文件并以退出码 0 结束。

### `import --in <path> [--force]`

逐行读取 JSONL，先完整校验所有行，再在**写入前**逐条与目标库按 `id` 比对：

- 目标库没有该 `id`：新增，计入 `imported`；
- 同 `id` 且 `checksum` 相同：视为重复导入，跳过，计入 `skipped`；
- 同 `id` 但 `checksum` 不同：冲突；
  - 默认（不带 `--force`）只要有冲突就**整体不写入**，stderr 报冲突数量与
    示例（记录 id 及双方 checksum），退出码 `1`；
  - 带 `--force` 时覆盖冲突记录，计入 `overwritten`。
- 记录没有 `checksum` 时按 `title` / `text` / `facts` 计算，兼容旧备份；
- 文件内同一 `id` 出现多次时，后面的行覆盖前面的行，只按最终一条比对；
- 空行忽略；
- 任意一行非法（JSON 解析失败或字段校验失败）时，以
  `第 N 行: 原因` 报错并以非 0 退出，**整批不写入**（N 为原始 1-based 行号）。

```bash
agent-rag import --in ~/agent-rag-backup.jsonl
agent-rag import --in ~/agent-rag-backup.jsonl --force
```

成功时输出 `{ "imported": N, "skipped": N, "overwritten": N }`（JSON），其中
`imported` 只统计新增记录；`overwritten` 在未带 `--force` 时为 `0`。导入不校验
记录是否属于当前 `--owner`，备份中的 `ownerId` / `projectId` 原样保留，便于跨机器迁移。

### `migrate`

把同一数据目录下的 `memory.json` 复制到 `memory.sqlite`：

```bash
agent-rag migrate --to sqlite
agent-rag migrate --to sqlite --dry-run
agent-rag migrate --to sqlite --force
```

- 源文件不存在时报 `JSON snapshot not found: <path>` 并以 1 退出；
- 目标已有记录时必须带 `--force`，否则拒绝并退出 1；`--force` 按 id 覆盖合并；
- 源记录先由 JSON store 完整校验，再分批写入 SQLite；写完后逐条读回并比较
  `checksum`，任一不一致即报错退出；
- `--dry-run` 只输出 `sourceRecords` / `existingRecords`，不会创建目标文件；
- 成功输出 `{ sourceFile, targetFile, sourceRecords, existingRecords, migrated, verified, dryRun }`；
- `projects.json` 不迁移：SQLite store 与 JSON store 共用同一份项目注册表。

`node:sqlite` 首次打开时会打印实验警告，属预期行为。

### `forget`

三种模式（`--id` 与 `--source` 互斥）：

- **整域删除**（原有语义）：不带 `--id` / `--source` 时，按 `--project` /
  `--project-id` 选择 project scope，否则删除 user scope；`--owner` 必填，
  实际删除需要 `--yes`；带 `--dry-run` 时只预览匹配条数，不写入。
- **按来源撤销**：带 `--source <client>` 时，删除 `source.client` 严格等于
  `<client>` 的全部记录，跨 user / project scope，不按 `owner` 或 `project`
  过滤。
- **按 id 删除**：带 `--id <id>` 时，删除 id 严格等于 `<id>` 的单条记录。
  id 全局唯一，因此不要求 `--owner`，也不按 `--project` 或 scope 过滤。

按来源撤销时：

- 未带 `--yes` 只预览匹配条数，不写入；
- `--dry-run` 即使同时带 `--yes` 也只预览，不写入；
- 只删除 `source.client` 等于目标的记录；`source.client` 不同或缺失的记录
  保持不变；
- 没有匹配记录时输出 `matched: 0`、`deleted: 0`，退出码仍为 0。

成功时输出 `{ "source": "...", "matched": N, "deleted": M, "dryRun": true|false }`
（JSON）。`matched` 是匹配条数，`deleted` 是实际删除条数；预览时
`deleted` 为 0。

按 id 删除时：

- 未带 `--yes` 只预览，不写入；
- `--dry-run` 即使同时带 `--yes` 也只预览，永不写入；
- 只删除 id 完全相等的记录，其他记录保持不变；
- 指定 id 不存在时打印 `memory not found: <id>` 并以退出码 1 结束；
- 成功时输出 `{ "id": "...", "matched": 1, "deleted": 0|1, "dryRun": true|false }`
  （JSON）。预览时 `deleted` 为 0。

```bash
# 按来源预览 / 删除
agent-rag forget --source wfxm
agent-rag forget --source wfxm --yes
# 按来源显式 dry-run
agent-rag forget --source wfxm --dry-run --yes
# 按 id 预览 / 删除
agent-rag forget --id mem_abc123
agent-rag forget --id mem_abc123 --yes
# 按 id 显式 dry-run
agent-rag forget --id mem_abc123 --dry-run --yes
```

### `expire [--ttl-days <n>] [--now <ISO>]`

把当前 `--owner` 名下的 TTL 过期记录归档为 `superseded`，随后可从遗忘记录中列出并恢复；
不会物理删除记录，也不会触及 `validTo` 过期记录（后者由 `purge --expired` 清理）。

- `--ttl-days <n>`：可选，必须是有限正整数，表示 `updatedAt` 早于 `now - n 天` 的记录
  归档；省略时使用 store 默认 180 天。非法值以退出码 1 报错。
- `--now <ISO>`：可选，必须是合法 ISO 时间，用于计算过期；省略时使用当前时间。
- 传 `--project` 或 `--project-id` 时只处理该 project scope；否则处理当前 owner 的
  user scope 与所有 project scope，不影响其他 owner。
- 成功时输出 `{ "expired": [{ "id": "mem_…", "reason": "expired" }] }`（JSON）。

```bash
agent-rag expire --owner user_me --ttl-days 180
agent-rag expire --owner user_me --project . --ttl-days 30
agent-rag expire --owner user_me --now 2026-12-21T00:00:00Z
```

### `compact [--max-chars <n>] [--apply]`

把当前 `--owner` 指定作用域内的 active 记录事实压缩为摘要；默认只读，不修改、不删除
原记录。仅 `confirmed` 或未设置 `status` 的记录参与，`candidate` 与 `superseded`
记录会被忽略。传 `--project` 或 `--project-id` 时读取 project scope，否则读取
user scope。

- `--max-chars <n>`：可选，必须是整数且 `>= 0`，默认 `2500`；非法值以退出码 1 报错。
- `--apply`：可选布尔开关；开启后，事实全被裁剪的源记录会被标记为 `superseded`（不写入
  `revised:` 原因，因此可通过 forgotten/restore 流程恢复）。
- 成功时输出 `{ "summary": "...", "total": N, "kept": M, "dropped": K, "applied":
  boolean, "supersededIds": [...] }`（JSON）：`total` 是 active 事实总数，`kept` /
  `dropped` 是保留与被裁剪的事实数；`summary` 用 `; ` 连接保留的
  `<subject> <predicate> <value>`，`maxChars` 为 0 时为空字符串；`supersededIds`
  仅包含本次被标记为 `superseded` 的源记录 id。

```bash
agent-rag compact --owner user_me --project . --max-chars 1200
agent-rag compact --owner user_me --apply --max-chars 1200
```

### `purge --expired`

维护命令，用于清理已经过期的记忆：删除 `validTo` 早于或等于当前时间的记录，
**不区分 user / project scope**，也不按 `owner` 或 `project` 过滤。

- `--expired` 必填；未带该选项时命令报错并以非 0 退出。
- 未带 `--yes` 时只预览匹配/删除条数，不写入。
- `--dry-run` 即使同时带 `--yes` 也只预览，永不写入。
- 没有 `validTo` 的记录和尚未过期的记录都会保留。
- 没有匹配记录时输出 `matched: 0`、`deleted: 0`，退出码仍为 0。

成功时输出 `{ "matched": N, "deleted": M, "dryRun": true|false }`（JSON）。
`matched` 是匹配条数，`deleted` 是实际删除条数；预览时 `deleted` 为 0。

```bash
# 预览
agent-rag purge --expired
# 实际删除
agent-rag purge --expired --yes
# 显式 dry-run
agent-rag purge --expired --dry-run --yes
```

### export / import 快速示例

五条常用命令：

```bash
# 1) 导出全部记录（目标文件不存在时创建）
agent-rag export --out ~/agent-rag-backup.jsonl

# 2) 按作用域 / 来源 / createdAt 组合过滤导出（条件之间是 AND）
agent-rag export --out ~/agent-rag-2026.jsonl \
  --scope project --source dsh-wfxm --since 2026-01-01 --until 2026-12-31

# 3) 从备份导入（先整批校验并比对 id/checksum，冲突或非法行则不写入）
agent-rag import --in ~/agent-rag-backup.jsonl

# 4) 导入时覆盖同 id 不同 checksum 的冲突记录
agent-rag import --in ~/agent-rag-backup.jsonl --force

# 5) 导出目标文件已存在时显式覆盖
agent-rag export --out ~/agent-rag-backup.jsonl --force
```

命令成功时分别输出 `{ "exported": N, "out": "..." }` 与
`{ "imported": N, "skipped": N, "overwritten": N }`（JSON）。

JSONL 每一行是一个完整的 `MemoryRecord` JSON 对象：记录按 `id` 排序，一行一条，
文件以换行结尾。每行的关键字段：

| 字段 | 说明 |
| --- | --- |
| `id` | 记录唯一 id；导入时按 `id` + `checksum` 判断新增、跳过或冲突 |
| `schemaVersion` | 记录结构版本，当前固定为 `1` |
| `scope` | `user` 或 `project` |
| `ownerId` | 所属用户；project scope 下为工作区/租户 owner |
| `projectId` | project scope 必填；user scope 必须省略 |
| `kind` | `profile` / `preference` / `relationship` / `commitment` / `decision` / `convention` / `recipe` / `issue` / `task_summary` / `note` / `environment`（仅 `scope=project`，`facts` 须含 `probe` / `verification` / `observedAt` / `fingerprint`） |
| `title` / `text` | 标题（≤200 字符）与可检索正文（≤20000 字符） |
| `source` | 来源对象，至少含 `kind`、`ref`，可选 `client`、`version`、`excerpt` |
| `confidence` | 0..1 的置信度 |
| `sensitivity` | `normal` / `private` / `secret` |
| `createdAt` / `updatedAt` | ISO 时间 |
| `validFrom` / `validTo` | 可选有效期（ISO 时间） |
| `facts` / `tags` / `supersedes` / `checksum` | 可选：结构化槽位、标签、被替代记录 id、内容校验和 |

导入时每行都必须是完整合法记录：空行忽略；任意一行非法（JSON 解析失败或字段
校验失败）会以 `第 N 行: 原因` 报错并以非 0 退出，**整批不写入**。写入前还会
按 `id` 与目标库比对 `checksum`：相同则跳过，不同则视为冲突，默认整批不写入，
只有带 `--force` 才覆盖。导入不按 `--owner` 过滤，备份中的 `ownerId` /
`projectId` 原样保留，便于跨机器迁移。

## Core 公开 API

下列 helper 由 `@agent-rag/core` 根入口（`packages/core/src/index.ts`）导出，可直接从包入口导入。

### `extractFacts`

```ts
function extractFacts(text: string): ExtractedFact[]

interface ExtractedFact {
  subject: string
  predicate: string
  value: string
  confidence: number
}
```

按确定性规则从中文句子中抽取事实：支持「我的属性是值」「用户的属性是值」以及「X的Y是Z」句式；第一人称主语「我」会归一为「用户」。按 `subject` + `predicate` + `value` 去重，结果顺序与文本中出现顺序一致，`confidence` 固定为 `0.9`。非字符串、空字符串或没有匹配句式时返回空数组 `[]`，不抛错。

### `updateFact`

```ts
function updateFact<F extends RevisionFact>(
  facts: readonly F[],
  id: string,
  patch: Partial<F>,
): readonly F[]

interface RevisionFact {
  readonly id: string
  readonly status?: string
  readonly reason?: string
  readonly prevId?: string
  readonly updatedAt?: string | number | Date
  readonly [key: string]: unknown
}
```

对 `facts` 中 `id` 匹配的事实做版本化更新，返回新数组：旧版本保留在原位置，但被替换为 `status: "superseded"`、`reason: "revised:<newId>"` 的副本；新版本追加在数组末尾，继承旧版本字段并应用 `patch`，拥有新的 `id`、`status: "active"`、当前 ISO 时间的 `updatedAt`，且 `prevId` 指向旧版本的 `id`。连续更新时，每次新版本的 `prevId` 都指向上一次 active 版本，形成可回溯的版本链。输入数组与其中的事实对象都不会被原地修改；`id` 不存在时原样返回传入的数组引用。

## 错误码与排查

### 退出码

CLI 进程的退出码约定如下：

| 退出码 | 含义 |
| --- | --- |
| `0` | 成功。命令正常完成；未带 `--yes` 或带 `--dry-run` 的预览类命令也属于成功。 |
| `1` | 执行失败。CLI 捕获到错误后，在 stderr 以 `[agent-rag] ` 前缀输出原因，并把退出码置为 1。参数缺失/非法、未知命令、记录不存在、JSONL 校验失败、导入冲突（未带 `--force`）、文件或目录无权限等目前都归入这一档。 |
| `2` | 用法错误（预留档位）。约定用于未知命令、未知选项、缺少必填参数等“调用方式不对”的情况，便于脚本把它和运行期失败区分开。 |

> 当前 `0.1.0` 实现中，用法错误与运行期错误一样由入口的 `main().catch` 统一设为
> 退出码 `1`，`2` 这一档尚未启用。脚本若需要严格区分两类失败，请同时检查 stderr
> 文本（例如 `unknown command:`、`Unknown option` 等）。

### 常见错误信息

除 `version`、`--help` 等直接输出到 stdout 的命令外，错误信息统一写到 stderr，
格式为 `[agent-rag] <原因>`。下表按常见程度列出：

| 错误信息（stderr） | 常见原因 | 排查 / 处理 |
| --- | --- | --- |
| `memory not found: <id>` | `forget --id <id>` 指定的记录不存在。 | id 全局唯一，先确认 id 没有多余空白；再用 `agent-rag stats` 或 `agent-rag export --out <path>` 核对记录是否在预期的 store 中。注意 `--data-dir`、`--store`、`AGENT_RAG_HOME` 是否指向同一份数据。 |
| `第 N 行: <原因>`（invalid JSONL） | `import --in <path>` 的 JSONL 第 N 行不是合法 JSON，或缺少/写错必填字段。 | N 是原始文件中的 1-based 行号，空行会被跳过但行号仍按原文件计算。修正该行，或重新 `export` 生成备份后再导入。校验在写入前完成，失败时整批不写入。 |
| `import conflict: <N> record(s) already exist with a different checksum; example: <id> (existing <checksum>, incoming <checksum>); use --force to overwrite` | `import` 发现同 `id` 记录在目标库中已存在，但 `checksum` 不同；未带 `--force`。 | 先确认是否应覆盖该记录：保留目标库内容就改用新的 `id` 或先 `export` 备份；确认覆盖则重新执行并加 `--force`。默认情况下冲突会让整批导入不写入，目标库不会只写入一部分。 |
| `EACCES: permission denied, open '<path>'` | 数据目录、导出目标或导入源文件没有读写权限。 | 检查路径属主与权限（`ls -l`、`namei -l <path>`）；确保 CLI 运行用户与数据目录属主一致，避免用 `sudo` 运行后留下 root 属主的文件；必要时修正 `chmod` / `chown`。 |
| `refusing to overwrite existing file: <path> (use --force)` | `export --out` 的目标文件已存在。 | 换一个输出路径，或确认后加 `--force` 覆盖；`export` 的 `--force` 控制目标文件，`import` 的 `--force` 控制同 id 冲突记录。 |
| `owner is required: pass --owner <id> or set AGENT_RAG_OWNER_ID` | 命令需要 owner，但没有传 `--owner`。 | 补 `--owner <id>`，或设置 `AGENT_RAG_OWNER_ID`；多助手复用时所有助手应使用同一个 owner。 |
| `unknown command: <cmd>` | 子命令拼写错误，或把选项放在了命令位置。 | `agent-rag --help` 查看命令列表；命令必须是第一个参数，例如 `agent-rag stats --by-source`。 |
| `Unknown option '--x'` / `Option '--x' argument missing` | 选项名拼错、需要值的选项没有跟值，或把 `--since` / `--until` / `--timezone` 用在了 `export` 以外的命令。 | 对照 `agent-rag --help`；这三个时间选项仅 `export` 接受；含空格的值要加引号；以 `-` 开头的参数可放在 `--` 之后作为位置参数。 |
| `export requires --out <path>` / `import requires --in <path>` / `purge requires --expired` | 缺少该子命令的必填选项。 | 补齐对应选项；`forget` 未带 `--id` / `--source` 时按整域删除处理，需要 `--owner` 与 `--yes`。 |
| `forget accepts either --id or --source, not both` | 同时传了互斥选项。 | 按 id 删单条用 `--id`，按来源撤销用 `--source`，二选一。 |
| `invalid --kind: ...` / `invalid --tag: ...` / `invalid --min-confidence: ...` / `invalid --limit: ...` | `recall` 的过滤参数非法。 | `--kind` 必须是已定义的 kind；`--tag` 不能为空；`--min-confidence` 需在 0..1 之间；`--limit` 需为 1..50 的整数。 |
| `invalid --kind: ...` / `invalid --sensitivity: ...` / `invalid --confidence: ...` / `invalid --valid-from: ...` / `invalid --valid-to: ...` / `invalid --facts: ...` / `tags must contain non-empty strings`（`remember`） | `remember` 的写入字段非法。 | `--kind` 必须是已定义的 `MemoryKind`；`--sensitivity` 只接受 `normal` / `private` / `secret`；`--tag` trim 后不能为空；`--confidence` 必须是 0..1 的数字；`--valid-from` / `--valid-to` 必须是 ISO 时间，且 `--valid-to` 晚于 `--valid-from`；`--facts` 必须是 JSON 对象，值只能为 string / number / boolean / null。 |
| `invalid --max-chars: ...` | `inject --max-chars` 非法。 | 必须是 >= 200 的整数；小数、更小的值或非数字都会被拒绝。 |
| `invalid --scope: ...` / `invalid --since: ...` / `invalid --until: ...` / `invalid --timezone: ...` | `export` 的过滤参数非法。 | `--scope` 只接受 `user` 或 `project`；`--source` 不能为空；`--timezone` 必须是合法 IANA 时区；`--since` / `--until` 接受纯日期、ISO 日期时间（偏移支持 `Z`/`z`/`±HH:MM`/`±HHMM`）及其他 `Date` 可解析值。以 `YYYY-M-D` 开头的值先校验年月日（含闰年），再校验时间/偏移；纯日期和无偏移日期时间按 `--timezone`（默认本机时区）解释，`--until` 取次日本地 `00:00` 减 1ms。非法时报 `not a valid calendar date` / `not a valid time` / `not a valid time offset` / `expected an IANA time zone`，且不写文件。 |
| `--since must not be later than --until (...)` | `export` 的时间区间颠倒。 | 确认 `--since` 不晚于 `--until`；闭区间允许两者相同。 |
| `refusing to delete memory without --yes` | 整域删除未带确认。 | 先用 `--dry-run` 预览匹配条数，确认后加 `--yes`。 |

### 排查顺序

1. **看 stderr 与退出码**：先读 `[agent-rag]` 开头的那一行；不要只看 stdout，
   很多错误不会输出 JSON。
2. **确认作用域**：检查 `--owner`、`--project` / `--project-id` 是否与写入时一致；
   项目记忆为空时先用 `agent-rag resolve` 核对 `projectId`。
3. **确认数据位置**：默认 `~/.agent-rag/`，`--data-dir` 与 `AGENT_RAG_HOME` 可覆盖；
   `--store memory` 是进程内存储，进程结束即丢失，排查“写完就没了”时先确认是否
   误用了内存 store；`--store sqlite` 的数据在 `<data-dir>/memory.sqlite`（实验）。
4. **先备份再导入/删除**：`export --out` 生成 JSONL 备份；`import` 按 id +
   checksum 比对，checksum 相同会跳过，不同则视为冲突并默认整批不写入（确认
   覆盖加 `--force`），非法行同样让整批回滚；`forget` / `purge` 先用 `--dry-run`
   预览，再加 `--yes`。
5. **HTTP 侧看状态码**：`400` 参数/记录校验失败、`401` token 缺失或错误（`/health`
   始终 200，仅隐藏 `total`）、`404` 路径不存在、`405` 方法不支持、`413` 请求体超过 1 MB、`500` 内部错误（详情只写
   服务端日志）。HTTP 响应体形如 `{ "error": "message" }`。
6. **MCP 侧不要污染 stdout**：MCP 模式下 stdout 只跑协议，日志和错误都走 stderr；
   自定义调试输出请用 `console.error`，否则会出现“无响应/协议错乱”。
