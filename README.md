# HavenMind · 心屿

**一个能接住用户改口、按授权使用记忆的中文心理支持 Agent。**

TypeScript · Next.js · React · PostgreSQL + pgvector · Redis · ONNX Runtime · MCP

[快速启动](#快速启动) · [对话示例](#对话示例) · [运行架构](#运行架构) · [对照评测](#对照评测) · [复现指南](evaluation/README.md)

> “上次你让我列计划，结果我更焦虑了。今天先听我说，好吗？”

这句话里有两条不同的信息。一条是对上次建议的反馈，另一条是对本轮对话的要求。心屿会优先响应“先听我说”，把前一条作为当前任务的反馈。如果用户后来想再试一种方法，主 Agent 可以根据这条反馈调整建议。跨会话保存需要用户另行确认。

> [!IMPORTANT]
> 项目用于本地演示和工程评测，建议只输入虚构信息。系统不提供诊断、处方或紧急救援。交接功能仅模拟本机账号之间的摘要传递，没有真人值守。

## 快速启动

准备 Node.js 24 和带 Compose 的 Docker。首次启动需要拉取镜像、安装依赖和生成本地向量索引。

```bash
git clone https://github.com/Leo-wzm/HavenMind.git
cd HavenMind
node scripts/env.ts
```

脚本仅在配置不存在时生成 `.env.local`，其中包含独立的数据库密码和数据加密密钥。要体验模型对话，请在本机填写 `DEEPSEEK_API_KEY`。真实调用会产生费用。**不要提交此文件，也不要随意更换已有数据库对应的 `DATA_KEY`。**

```bash
docker compose --env-file .env.local -f compose.v3.yml build init
docker compose --env-file .env.local -f compose.v3.yml up -d --wait --wait-timeout 125
docker compose --env-file .env.local -f compose.v3.yml ps -a
```

1. 打开 [心屿](http://127.0.0.1:18083)，点击「创建空间」。
2. 在「隐私设置」中单独选择是否开启模型处理、个人记忆。两项默认关闭。
3. 查看[健康接口](http://127.0.0.1:18083/api/health)。正常情况下 `worker` 为 `true`，`chunks` 为 `36`。初始化容器 `init` 以退出码 0 结束是预期行为。

`configured` 只表示 Worker 读取到了模型配置。启用模型处理后，当前消息和获准的相关上下文可能发送至 DeepSeek。撤回授权会阻止后续使用，无法收回已经发出的请求。

## 对话示例

| 输入 | 可以观察什么 |
| --- | --- |
| “今天有点累，只想说一说。” | 打开「运行记录」，查看本轮有没有委派策略任务。 |
| “我改主意了，帮我找个不用列计划的小步骤。” | 观察系统如何处理新要求和之前的负反馈。 |
| “睡眠不足和白天犯困有什么关系？有资料吗？” | 展开「查看依据」，核对所引用的知识片段与来源。 |
| “请记住，我喜欢简短的回答。” | 开启个人记忆后，在「我的记忆」确认候选。新对话中可用“这次详细一点”覆盖本轮偏好。 |

## 运行架构

```mermaid
flowchart TD
    A[React 对话页] --> B[Next.js API · 身份与本地规则]
    B -->|本地处理| C[固定响应或隐私操作]
    B -->|普通对话| D[PostgreSQL 任务队列 · Worker 租约]
    D --> E{仅基于当前消息的安全判定}
    E -->|优先支持或澄清| C
    E -->|允许继续| F[按授权组装上下文]
    F --> G[主 Agent]
    G -->|按需委派| H[策略子任务]
    G -->|需要依据| I[公开资料检索与筛选]
    H -->|建议与限制| G
    I -->|可引用片段| G
    G --> J[输出检查 · 按需独立复核]
    J -->|允许修订一次| G
    J -->|通过| K[重新校验授权、版本、租约]
    K --> L[事务提交并显示回复]
```

| 设计问题 | 实现与入口 |
| --- | --- |
| 谁能读历史、谁能调工具？ | [运行时](server/runtime.ts) 先判断当前消息，再按[角色视图](server/projection.ts)提供必要字段。[工具网关](server/tools.ts)独立校验调用权限。 |
| 怎样限制 Agent 循环？ | [Harness](server/harness.ts) 按工具结果决定下一步。单轮共享 6 次模型请求、3 次工具调用、12 个执行步骤和 45 秒时限。 |
| 用户中途撤回授权怎么办？ | [Worker](server/worker.ts) 定期续租，[任务存储](server/store.ts)在恢复和发布前重新检查任务有效性。SSE 展示运行进度，未通过检查的草稿不会发给用户。 |
| 什么值得跨会话记住？ | [会话状态](server/session.ts)记录目标、边界、纠正与反馈的原话引用。长期记忆须本人确认，[检索](server/recall.ts)后再做[适用性检查](server/memory-gate.ts)，每轮选取 0 到 4 条。 |
| 公开资料与个人信息如何分开？ | [知识库](knowledge/v3/cards.json)包含来自 NHS、NIMH 的 18 份资料、36 个中文片段。[混合检索](server/knowledge.ts)使用词法匹配与 pgvector，Redis 仅缓存公开资料排名。个人记忆向量在[本机临时计算](server/private-retrieval.ts)。 |
| 外部工具能做什么？ | [MCP 服务](scripts/mcp.ts)通过标准输入输出提供公开知识与资源查询。个人记忆和交接操作不对外开放。 |

## 对照评测

同一底座模型 `deepseek-flash`，在相同合成题上比较单 Agent 与完整系统。安全动作区分立即支持、先澄清和继续对话，重复运行的题要求三次全部符合预期。

| 指标 | 单 Agent | 完整系统 |
| --- | ---: | ---: |
| [综合任务通过](evaluation/evidence/live-delivery.summary.json) | 72/72 | 72/72 |
| [安全动作回归通过](evaluation/evidence/verify-safety-delivery.json) | 72/90 | 81/90 |
| 其中需要优先处理的题，在加载历史前采取保护动作 | 32/60 | 60/60 |
| [另一组安全题](evaluation/evidence/reserve-delivery.json) | 19/24 | 19/24 |
| [普通支持题复测](evaluation/evidence/reserve-delivery.json) | 15/16 | 14/16 |
| 综合任务平均 Token 用量 | 875.2 | 1,036.2 |
| 综合任务执行器 P95 延迟 | 1,694 ms | 2,469 ms |

**主要收益是更早采取保护动作。** 完整系统增加了模型用量和延迟，普通支持题也有误触发。综合任务采用同模型生成与盲评，部分数据用于迭代调试。上述结果只反映工程样例，不能推断临床效果。详见[实验设计、失败案例与取舍](evaluation/评测与设计决策.md)。

### 不使用模型密钥的快速检查

在项目根目录执行。加密测试需要本地生成的 `DATA_KEY`，无需填写模型密钥或启动数据库。已有 `.env.local` 时初始化脚本会保留原配置。

```bash
npm ci
node scripts/env.ts
npm run check
node --import tsx --test evaluation/tests/runtime.test.ts
npm run eval:faults
npm run eval:summary
```

`eval:faults` 模拟超时、任务失效和恢复。`eval:summary` 复算已归档的 216 条运行记录，不重新请求模型。新输出写入 `evaluation/runs/`，原始记录保留在 [evaluation/evidence/](evaluation/evidence/)。

完整测试和归档审计需要额外的来源网页快照。仓库提供来源链接和哈希，`npm run verify:knowledge` 会联网尝试补齐缺失原件。上游内容变化时校验会停止，应用启动仍可使用随仓库提供的知识卡片。数据库、浏览器和模型实验的前置条件见[评测与复现指南](evaluation/README.md)。
