# @agent-rag/core

核心层提供无 I/O 依赖的记忆记录、抽取、写入、规整、修订、压缩、历史、遗忘、冲突消解、合并与召回等纯函数能力。

## 记忆能力模块

| 模块 | 一句话职责 |
| --- | --- |
| extract | 按确定性规则从自由文本中抽取“X 的 Y 是 Z”形式的事实，并将“我/用户”统一为主语“用户”。 |
| write | 向事实列表追加新事实，并按 subject/predicate/value 对处于 active 状态的重复事实做精确去重。 |
| normalize | 将原始标量值规整为带类型的 `{ value, kind }`，支持日期、数字、布尔和文本四种类型。 |
| revision | 为指定事实创建新的 active 修订版本，同时将旧版本标记为 superseded 并通过 `prevId` 关联。 |
| compact | 按活跃优先、更新时间较新优先的顺序，在字符预算内贪心保留事实并生成拼接摘要。 |
| history | 沿 `prevId` 返回从最旧到最新的完整修订链，未知 id 返回空列表，并防止缺失、环路与过长遍历。 |
| forget | 将相对当前时间超过 TTL 的活跃事实标记为 superseded，并返回被遗忘的事实 id 列表。 |
| conflict | 对同 subject/predicate 但值不同的活跃事实，按来源权威、更新时间、置信度依次裁决，败者标记为 superseded。 |
| merge | 合并同 subject/predicate 且规范化值相同（去空白、转小写）的活跃事实，仅保留更新时间最新的一条。 |
| recall | 按查询与事实 subject/predicate/value 的词元重叠度打分排序，空查询保持输入顺序且分数全为 0。 |
