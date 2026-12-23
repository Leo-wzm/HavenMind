<div align="center">

# HavenMind · 心屿

**支持用户纠正、撤回与选择性记忆的多轮对话应用**

Next.js · TypeScript · PostgreSQL / pgvector · Redis · MCP

[对话示例](#对话示例) · [运行机制](#运行机制) · [快速启动](#快速启动) · [测试](#测试)

</div>

一个人上次希望制定计划，今天可能只想有人听。心屿把本轮意图、历史反馈与用户确认过的长期记忆分开处理，让用户能随时改变对话方向。

> 本项目用于个人反思和心理支持场景的工程演示。交接功能仅模拟本地收发，无真人值守，不提供诊断、处方或紧急救助。建议使用虚构信息体验。

## 对话示例

| 试着输入 | 可以观察什么 |
| --- | --- |
| 今天有点累，先听我说。 | 倾听模式下，主对话不委派策略任务。 |
| 上次列计划让我更焦虑，能换一种方式吗？ | 打开运行记录，查看系统怎样利用负反馈调整建议。 |
| 想了解睡眠和白天困倦的关系，有资料吗？ | 展开引用，核对来源、摘要和原文链接。 |

默认关闭个人记忆。即使用户开启记忆，候选内容仍需逐条确认。模型处理授权与长期保存授权分别管理。

## 运行机制

![对话任务经过去重和租约分配，本地回复或主对话生成的内容在授权校验后发布。](docs/runtime.png)

| 设计问题 | 代码入口 |
| --- | --- |
| 怎样限制模型的调用范围？ | [对话调度](server/harness.ts) 在每步检查执行预算，设置 12 步、45 秒和 3 次工具调用的上限。[工具注册表](server/tools.ts) 区分可用权限。 |
| 用户撤销授权时，旧任务还在运行怎么办？ | [Worker](server/worker.ts) 定时续租，[任务存储](server/store.ts) 在发布结果前校验任务归属与有效性，阻止过期结果覆盖新状态。 |
| 如何核对资料来源？ | [本地编码器](assets/encoder/README.md) 生成向量，[检索模块](server/knowledge.ts) 结合词项匹配与 pgvector 查询。公开资料来自 [16 份来源的摘要卡片](knowledge/v3/cards.json)。 |
| 外部客户端能访问什么？ | [MCP 服务](scripts/mcp.ts) 通过标准输入输出提供公开知识与资源检索。私人对话、记忆和交接操作不在工具列表中。 |

## 快速启动

需要 Node.js 24 和带 Compose 的 Docker。首次启动会拉取镜像并构建应用。

```bash
git clone https://github.com/Leo-wzm/HavenMind.git
cd HavenMind
node scripts/env.ts
```

在生成的 `.env.local` 中填写自己的 `DEEPSEEK_API_KEY`，然后启动服务。真实模型请求可能产生费用。保留生成的 `DATA_KEY`，更换它会影响已有加密数据的读取。

```bash
docker compose --env-file .env.local -f compose.v3.yml build init
docker compose --env-file .env.local -f compose.v3.yml up -d
docker compose --env-file .env.local -f compose.v3.yml ps -a
```

打开 [心屿](http://127.0.0.1:18082)，创建个人空间，在隐私设置中选择是否允许模型处理。初始化服务建表和发布索引后正常退出。可通过 [健康检查](http://127.0.0.1:18082/api/health) 查看服务状态。

## 测试

仅检查 [对话逻辑和工具边界](tests/runtime.test.ts) 时，无需配置模型密钥或启动数据库。

```bash
npm ci
npm run check
node --import tsx --test tests/runtime.test.ts
```

运行[数据库与 MCP 集成测试](tests/postgres.test.ts)时，使用独立测试环境。先按上面的步骤生成本地配置并启动空白数据库，再运行以下命令。初始化会写入数据库和公开知识索引。

```bash
docker compose --env-file .env.local -f compose.v3.yml up -d --wait db
npm run setup
npm test
```

## 设计参考

主对话的工具循环参考了 [Pi Agent Core](https://github.com/earendil-works/pi/tree/main/packages/agent)。策略子任务采用独立上下文，并限制递归委派，这一设计参考了 [learn-claude-code](https://github.com/shareAI-lab/learn-claude-code)。能力组合参考了 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)。
