# HavenMind 3.2 评测与复现

[项目入口](../README.md) · [评测结果与设计取舍](评测与设计决策.md) · [原始评测清单](evidence/release.json)

所有命令在项目根目录执行。安装依赖后，运行 `npm run eval:summary` 可本地复算综合任务记录。完整的 `npm run eval:audit` 还需要 18 份对应版本的网页原件。

| 目录 | 内容 |
|---|---|
| [tests/](tests/) | 单元测试、数据库与运行时回归测试 |
| [integration/](integration/) | 浏览器、服务、缓存及知识库原件校验 |
| [persistent/](persistent/) | 评测脚本和配套的类型化用例。仅对照实验使用 [control31/](persistent/control31/) |
| [data/](data/) | [综合对照基础用例](data/cases.json)和本机公开测试集缓存 |
| [evidence/](evidence/) | 已封存的逐题记录、报告、核验清单 |
| `runs/` | 重新执行后自动生成的结果与截图 |

## 一、按模块查找实现和评测

| 模块 | 这次保留或修改的行为 | 关键入口 | 证据或验收方式 |
|---|---|---|---|
| 01 前后端 | 沿用 TypeScript、Next.js、React。修复跨标签页、撤回、中断刷新、迟到响应造成旧内容重现 | [对话页](../app/page.tsx)、[会话同步](../app/session-client.ts)、[接口](../app/api/%5B...path%5D/route.ts) | [状态演练](evidence/service-state.txt)、[隐私演练](evidence/service-boundaries.txt) |
| 02 Harness | 当前消息先行安全判断，授权通过后读取上下文。统一执行资格、预算、超时、续跑和发布检查 | [运行时](../server/runtime.ts)、[执行器](../server/harness.ts)、[存储](../server/store.ts) | [25 个故障点](evidence/recheck-runtime-faults.txt) |
| 03 Agent Loop | 主 Agent 消费工具观察，自主选择回复、澄清、委派或再次决策。草稿受检，最多修订一次，复核失败保守结束 | [执行器](../server/harness.ts)、[按句复核](../server/grounded-review.ts) | [复核格式实验](evidence/review-study-first.json)、[恢复测试](tests/session-recovery.test.ts) |
| 04 多 Agent | 主 Agent、按需策略子代理和资料选择子任务。安全判定、独立复核看不同字段。确定性检查不计为模型 Agent | [角色](../server/contracts.ts)、[视图](../server/projection.ts)、[委派](../server/feedback-routing.ts) | [角色隔离对照](evidence/role-isolation.json)、[反馈路由对照](evidence/feedback-study-final.json) |
| 05 上下文 | 关键更正、拒绝、目标和反馈保留来源。压缩近期窗口，变化字段靠后，缺失必要资料时停止 | [会话](../server/session.ts)、[上下文](../server/domain.ts) | [128 组压力测试](evidence/context-pressure.json)、[前缀实验](persistent/prefix.ts) |
| 06 记忆 | 沿用偏好、目标、事件、策略四类。增加读取目的和适用范围，限定候选，本地语义检查，过期、冲突、撤回后再验证 | [读取条件](../server/memory-gate.ts)、[召回](../server/recall.ts)、[更新](../server/actions.ts) | [首次 64 题](evidence/memory-warrant-first.json)、[304 题回归](evidence/memory-warrant-regression.json) |
| 07 Skill | 沿用 12 项按需加载的支持技能。本轮意愿、拒绝、转述、解释和改口影响选择及约束，用户可以退出 | [技能目录](../content/skills)、[调度](../server/skills.ts)、[意愿语义](../server/support-intent.ts) | [意愿与关系](evidence/relationship-final.json)、[提示测试](tests/support-guidance.test.ts) |
| 08 RAG | 整理 18 页 NIMH 与 NHS 原件的 36 个片段。混合检索、主题排除、双主题有条件重排、来源展示和证据不足处理 | [卡片](../knowledge/v3/cards.json)、[检索](../server/knowledge.ts)、[重排](../server/facet-ranker.ts) | [单主题](evidence/retrieval.json)、[双主题](evidence/facet-transfer-regression.json)、[引用](tests/citation-display.test.ts) |
| 09 工具与 MCP | 内部工具按角色、范围和参数校验。公开 stdio 接口只提供资料和资源查询。写记忆与共享由本人操作 | [工具](../server/tools.ts)、[MCP](../scripts/mcp.ts) | [权限测试](tests/role-isolation.test.ts)、[工具集成](evidence/service-smoke.txt) |
| 10 存储 | 沿用 PostgreSQL 与 pgvector，持久化必要检查点、单调版本和授权关系。Redis 仅缓存短期公共排名，断开可降级 | [表结构](../server/schema.sql)、[存储](../server/store.ts)、[缓存](../server/cache.ts) | [数据库](tests/postgres.test.ts)、[Redis](evidence/service-cache.txt) |
| 11 心理支持 | 优先响应、拒绝与重议、避免盲目附和、不可冒充专业人员、共享摘要前确认、跨账号隔离 | [输出边界](../server/output-guard.ts)、[意愿](../server/support-guidance.ts)、[交接](../server/handoff-policy.ts) | [90 题](evidence/verify-safety-delivery.json)、[40 题](evidence/reserve-delivery.json)、[交接测试](tests/handoff-db.test.ts) |
| 12 评测与观测 | 保留 3.1 对照，按题号配对、实测模型用量、P95、审查结论和工具结果。检查数据、源码与结果版本 | [评测入口](persistent)、[汇总](persistent/summary.ts)、[核验](persistent/audit.ts) | [单 Agent 与完整系统](evidence/live-delivery.summary.json)、[版本清单](evidence/release.json) |

## 二、先核验已经做过的测试

从仓库根目录执行 `npm ci` 和 `node scripts/env.ts`。Git 不跟踪网页快照，`npm run verify:knowledge` 首次联网补齐原件并比对哈希。若来源网页已变化，原件核验可能失败，应核实版本差异并保留已有清单。缺少对应快照时仍可通过 `npm run eval:summary` 复算综合结果。最后两条命令用于查看已启动的服务。

```powershell
npm run verify:knowledge
npm run eval:audit
docker compose -p havenmind_persistent --env-file .env.local -f compose.v3.yml ps -a
Invoke-RestMethod -Uri 'http://127.0.0.1:18083/api/health'
```

| 项目 | 交付前的检查结果 |
|---|---|
| [类型检查](evidence/typecheck-final.txt)与[自动化测试](evidence/persistent-tests-final.txt) | 通过 241 项，失败 0，跳过 0 |
| [不调用外部模型的分项实验](evidence/offline-final.txt) | 24 组全部执行成功，关注每组的具体得分与失败题 |
| [构建](evidence/docker-build.txt)与[原件检查](evidence/service-knowledge.txt) | 独立镜像构建完成，初始化进程正常退出，18 个原件分别对应 2 个片段 |
| [真实服务链路](evidence/service-smoke.txt)与[浏览器](evidence/service-browser.txt) | 真实模型、授权、SSE、委派、检索、记忆、不同账号和交接演练通过 |
| [配对总表](evidence/release.json) | 72 题 × 3 方案共 216 条。90 题 × 3 模式 × 3 次共 810 条，含本地规则对照。另 40 题 × 2 方案 × 3 次共 240 条。这些是执行记录，不等于请求次数 |

`eval:audit` 核对程序和样本摘要、重复和缺失、支持题判分、实际动作、逐题配对、用量、时间及服务日志。`sourceSha256` 和 `evidenceSha256` 是文件指纹。`paired` 对应本次交付，`beforeCitationDisplay` 和 `beforeKnowledgeExpansion` 对应两个较早版本。`changeVsComponentManifests` 显示早期组件实验和原交付版本的差别。清单可检测意外漂移，不能替代签名、独立审计或专业验收。

### 最后复核时发现并修正的报告问题

[双主题排序实验](evidence/facet-experiment.json)旧说明写了 32 个片段。实际检索使用了已核对的 18 个来源、36 个有效片段。现在[生成器](persistent/facet-experiment.ts)按实际加载数量写入数字，[核验脚本](persistent/audit.ts)会分别检查数量、说明和语料版本。独立重跑 140 道题的 9 种排序方案后，逐题返回的证据编号、次序和分数保持一致，耗时按新一轮记录。

[修正前归档](evidence/before-facet-count.zip)保留了原始清单、原始报告和两份评测脚本。原清单的 SHA-256 为 `ae12917fe1bf7b82ebcebe0d7d12530ba855cf4f8bd4543daead7a7ef94e9fca`。应用代码和全部真实模型的评测记录均未因这次修正而改变。最后一次复核重跑了 241 项自动化测试、24 组离线实验和服务流程。付费模型只做小规模连通与功能验证，完整模型对照使用原始逐题记录复算。

## 三、怎样重新运行

先按 [README](../README.md) 启动隔离环境。宿主机需要 Node.js 24 及项目依赖，首次安装可用 `npm ci`。独立项目名 `havenmind_persistent`，Web 端口 18083，PostgreSQL 端口 18464，Redis 仅容器网络可访问。已有配置中含本地数据密钥，不要覆盖或对外分发。请用虚构测试账号和合成内容。

**结果隔离**　`evaluation/evidence/` 保存原始记录，`release.json` 保留当时的路径及指纹。`layout.json` 记录当前目录相对于原始版本的变化和补充日志的指纹。重跑的报告、日志和截图写入 `evaluation/runs/`，不会覆盖原始记录。重复执行同一离线命令会更新新结果。

运行 `npm run eval:summary` 可本地复算已保存的综合对照。原始清单仍记载旧位置，所以会显示 3 处路径相关变化，包括基础用例迁移和两个评测脚本的路径调整。运行 `npm run eval:live -- newrun` 时必须指定新批次名。缓存检查使用新镜像中的 `evaluation/integration/cache-check.ts`，请按项目入口的构建与启动命令操作。

### 不调用付费模型

```powershell
npm run check
npm run verify:knowledge
npm test
npm run eval:offline
docker compose -p havenmind_persistent --env-file .env.local -f compose.v3.yml exec -T worker node --import tsx evaluation/integration/cache-check.ts
```

数据库测试需要本地隔离库。离线脚本在子进程中清空模型密钥，公开测试集若不在本地缓存，会按指定版本下载并校验。无法联网时先确认 `evaluation/data/external` 中已有所需文件。公开测试集有其自身许可和隐私约束，不要将原始对话提交到公开仓库。

### 会使用模型接口或运行真实服务的测试

使用 `deepseek-flash`，长批次有实际费用。`newrun` 和 `hold2` 表示不同实验名称。每次新实验换用新的小写名称，保留同一批内的对应关系。先跑综合组生成快照，再让 40 题对照引用同一快照。脚本对相同配置与标签可读取已有进度，代码或题目变化后不要沿用原标签。

```powershell
npm run eval:live -- newrun
npm run eval:summary -- newrun
npm run eval:reserve -- hold2 newrun
npm run eval:verify-safety -- newrun
```

想单独比较决策，可选择一项运行。前缀、复核、单 Agent 自检、策略触发、跨轮意愿与关系对照均沿用同一底座。当前程序重跑的是新实验，不能重建旧时间点的模型和缓存。

```powershell
npm run eval:prefix -- newrun
npm run eval:review -- newrun
npm run eval:self-check -- newrun
npm run eval:feedback -- newrun
npm run eval:relation -- newrun
npm run eval:shift -- newrun wishes
```

浏览器脚本需要可用的本机 Chrome 或 Playwright Chromium。`test:boundaries` 和 `test:state` 对原始隔离测试目录与本地数据库均有断言，在其他路径下会主动停止。脚本使用虚构账号，运行时保留服务与 Worker。检查面板中可确认资料来源、运行阶段和交接对象。

```powershell
npm run test:smoke
npm run test:browser
npm run test:boundaries
npm run test:state
```

## 四、验收边界

- 通过脚本只表示脚本执行及相应断言成立。留意[具体误差与取舍](评测与设计决策.md)，尤其是过度升级、资料不充分、记忆漏取和同模型判分偏差。
- 真实模型实验的输入为合成数据。两套公开中文数据仅做本机分析。没有真实来访者成效、独立专业标注、临床认证或服务等级证明。
- 人工协同为本机模拟收件箱。未接通真实值守人员、医疗机构或紧急救援。当前适用范围为本机工程演示和研究。
