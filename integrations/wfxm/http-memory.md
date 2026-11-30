# WFXM 接入（HTTP 共享模式）

WFXM 通过 `AgentRagHttpClient` 读写同一个 `agent-rag serve` 实例，与 dsh-wfxm 共用 user/project 记忆。
无需给 WFXM 打补丁；只配置环境变量（WFXM Phase 8 起支持）。

## 启动服务

```bash
# 开发/联调：独立端口 + 临时数据目录，避免污染生产 ~/.agent-rag
agent-rag serve --owner user_me --port 8787 --data-dir ~/.agent-rag
```

生产由 `agent-rag.service` 托管；token 与 owner 以 root 配置为准。

## WFXM 环境变量

```bash
BUTLER_V5_MEMORY_URL=http://127.0.0.1:8787
BUTLER_V5_OWNER_ID=user_me                 # 必须与 dsh-wfxm 相同
BUTLER_V5_MEMORY_TOKEN=...                 # 服务端开启 --token 时必填；回退 AGENT_RAG_TOKEN
BUTLER_V5_MEMORY_CLIENT=wfxm               # 可选，写入 source.client
BUTLER_V5_MEMORY_PROJECT_PATH=/path/to/repo  # 项目解析；也可用 _PROJECT_REMOTE
BUTLER_V5_MEMORY_TIMEOUT_MS=15000          # 可选
```

- `BUTLER_V5_MEMORY_URL` 优先于 `BUTLER_V5_MEMORY_PATH`；两者都未设置则记忆关闭。
- 项目定位优先级：`_PROJECT_PATH` > `_PROJECT_REMOTE` > `BUTLER_V5_WORKSPACE_ROOT` > `BUTLER_V5_DEMO_WORKSPACE`。
- 没有项目定位时：用户记忆仍可读写，任务结果不上报（启动日志会提示）。

## 验证

```bash
# 服务健康（带 token 时）
curl -s -H "authorization: Bearer $BUTLER_V5_MEMORY_TOKEN" http://127.0.0.1:8787/health

# 从 dsh-wfxm / CLI 侧查看 WFXM 写入
agent-rag recall --remote http://127.0.0.1:8787 --token ... --owner user_me "pnpm"
agent-rag stats --remote http://127.0.0.1:8787 --token ... --owner user_me
```

WFXM 启动日志应出现：

```
[butler-v5] agent-rag memory enabled mode=http owner=user_me target=http://127.0.0.1:8787 project=prj_...
```

## 注意

- 两侧 owner 必须一致；不同 owner 的记录互不可见。
- WFXM 是单 owner 模型：内部微信 openid / demo 用户名都会映射到 `BUTLER_V5_OWNER_ID`，不会为每个微信用户建独立 owner。
- 本项目只使用现有 HTTP 协议（`/v1/context|recall|remember|tasks/report|sessions/report|projects/resolve`），不修改 agent-rag 存储与 schema。
- 历史本地 JSON 不会自动迁移；需要时用 `agent-rag import` 一次性导入。
- 微信网关若同时服务多个工作区，当前 `_PROJECT_PATH` 是单值配置；多项目动态解析留待后续。
