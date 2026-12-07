# 开发与验证

[English](development.md) | 简体中文

本页面向维护者。维护 Agent 先读 [AGENTS.md](../AGENTS.md)，使用入口见 [README](../README.zh-CN.md)，工具参数见[工具参考](tools.zh-CN.md)，存储和请求生命周期见[设计说明](design.zh-CN.md)。

## 环境与命令

Pi 直接加载 TypeScript ESM 源码，没有编译产物或 build 步骤；dreaming 按需启动独立进程，不是永久服务。独立 supervisor 目前要求 POSIX 宿主，不支持 Windows。包声明 Node.js 至少 22.19，开发基线为 Node.js 24、Pi 1.5.0、macOS，不代表声明范围中的所有环境都已测试。

```bash
npm ci --ignore-scripts
npm run check
```

`npm ci` 按锁文件安装开发依赖，忽略依赖安装脚本。coding-agent、pi-tui 和 TypeBox 是宿主提供的 peerDependencies，具体开发版本在 devDependencies；不要把它们打包成另一份运行时宿主。

```bash
# 类型检查，不输出 JavaScript
npm run typecheck

# Node 内置测试运行器执行全部测试
npm test

# 只运行单个模块
node --experimental-strip-types --test src/memory-store.test.ts

# 检查分发文件，不生成 tarball、不上传
npm pack --dry-run
```

`npm run check` 先做类型检查，再运行全部测试。没有独立 lint、formatter 或 build 命令。按名称筛选测试时，先在当前测试文件中查找真实用例名称。

## 源码导航

| 模块 | 职责 |
| --- | --- |
| `src/memory-extension.ts` | Markdown 工具、命令、开关、context 注入和后台调度 |
| `src/memory-history.ts` | 前台会话历史工具的参数、项目信任检查及来源提供器配置 |
| `src/memory-schema.ts` | Markdown 写入工具参数与作用域类型 |
| `src/memory-project.ts` | Git worktree/子模块解析、`origin` URL 与 SSH 别名归一化、可读目录名、本机 identity 映射与同仓库旧库发现 |
| `src/memory-store.ts` | 存储句柄、确定性只读回退、写时目录升格、旧库归档原语、活动文件读写、哈希冲突、历史、锁与原子替换 |
| `src/memory-search.ts` | 词法检索、文件列表和紧凑索引上下文 |
| `src/memory-worker-launch.ts` | 共享独立 POSIX supervisor、期限执行、后代清理与 worker 启动 |
| `src/memory-dream.ts` | 独立 dreaming 启动检查与私有运行记录 |
| `src/memory-dream-worker.ts` | 普通 Agent dreaming 维护提示与 worker 自主完成确认 |
| `src/memory-merge.ts` | 机制触发的同仓库旧库合并协调、零模型快路径、租约退避与指纹校验归档 |
| `src/memory-merge-worker.ts` | 专属项目级旧库合并 worker 扩展与完成收尾 |
| `src/memory-sources.ts` | 供前台历史工具使用的只读原生会话提供器，dreaming 不使用 |
| `src/memory-schedule.ts` | 实际用户消息 ID 持久去重、会话批次、legacy 迁移、租约与代次确认 |
| `src/memory-observations.ts` | 用户消息观察的有序提交、锁释放事件唤醒与失败保留 |
| `src/memory-global-schedule.ts` | 全局整理的到期规则、跨前台启动退避、租约与完成指纹 |
| `src/memory-access.ts` | 前台读取的参考统计及其 dreaming 提示摘要 |

测试与相应模块就近放在 `src/*.test.ts`，合成 fixture 放在 `test/`，不进入分发包。涉及 Pi API 时核对当前开发依赖内的文档和类型，特别是 `context`、`agent_settled`、投影与模型注册表接口，按当前 API 核对，不凭印象改动。

## 自动化检查应覆盖什么

| 层面 | 主要断言 |
| --- | --- |
| 存储 | 项目与全局隔离、Git worktree/bare 仓库/子模块 identity 解析、`origin` URL 与 `~/.ssh/config` 别名归一化、可读目录名、本机映射、确定性只读回退与双锁写时迁移、同仓库旧库发现、活跃租约/锁/损坏 fail-closed、路径和 identity 校验、明文 Markdown、哈希冲突、历史保留与容量、锁、取消和原子替换 |
| 同仓库旧库合并 | 区别于 dreaming 的机制触发合并：单旧克隆零模型升格与空旧库归档并折入 v2 调度、专属项目级合并 worker 拒绝全局作用域、与项目 dreaming 互斥、按内容指纹失效的退避、校验指纹后原子归档至 `.merged-legacy/` 并写 `.merge-manifest.json`，以及 `--pi-memory-no-dream` 提示不启动 |
| 检索与索引 | 英文词、汉字和日文假名双字检索、无 query 列表、只注入 MEMORY.md、不自动注入命中正文、预算与临时性 |
| 前台 Markdown 接口 | 三个工具 schema、默认值、轻量用途与自主选择提示、无固定正文模板，保留工具操作说明；行范围内 Unicode 码点分页与 8 KiB 页上限、长单行读取、完整 JSON 输出、全局自主写入、项目信任和仅元数据写入回执；唯一 `/memory` 命令的空参数用法、原话转交与忙时 follow-up，无旧命令别名或管理子命令 |
| 后台调度 | 启动时建立已有用户 ID 基线，settled 只观察新增实际用户消息；跨会话持久按 ID 去重，累计 50 条待处理消息领取，不依赖已有笔记；会话 ID 与文件提示；v1 待处理轮数迁移为一次性 legacy 工作，不计作实际用户；开关独立、无手动入口、只读启动不建库 |
| 调度并发与恢复 | 每项目一个有效的 1830 秒租约；仅 worker 确认领取代次，保留后续工作；FIFO 观察在锁竞争与模块重载后不重复消息 ID；退出警告未保存观察；失败保留待处理状态，过期租约可领取，损坏状态不重置 |
| supervisor 生命周期 | 30 分钟墙钟期限包含启动，先终止再于清理宽限后强制杀死进程组与已捕获的后代进程，包括 worker 退出后仍存活的 detached bash；前台输入、切换、reload 与退出均不停止活跃运行；无永久守护进程；运行目录状态/事件/诊断/自身会话，不复制来源会话，不误计自身历史 |
| 前台会话历史工具 | 离线 CLI 默认注册；启用 `--pi-memory-no-history` 或在 worker 中均不注册；拒绝不受信任项目的调用；同项目跨会话搜索和读取；不返回其他项目的结果；每次调用捕获当前活动分支 |
| 会话历史投影 | 同项目文件头 `cwd` 校验、跨会话与压缩前原文、当前活动分支和历史最后父链、上下文删除与替换、稳定 ID、完整可见文本哈希与 8 KiB Unicode 码点分页；不读 thinking、签名、图片、系统内容和直接归属于记忆工具的结果 |
| 会话历史发现与扫描 | 宿主根目录与自定义会话目录、当前未落盘会话、精确 ID 不依赖搜索页、空页仍可继续、预算和警告、继承条目重复标识、安全路径、损坏与超限拒绝、不改写原始历史 |
| 独立 worker | 相同所选 provider/model/thinking，重新加载正常配置与凭证，显式记忆和 worker 扩展，普通资源与默认工具，无自定请求/工具/输出上限；启动回执不是完成，状态通知去重及重载/退出清理，worker 自主确认，部分写入保留 |
| 全局整理与访问统计 | 首次笔记数门槛、7 天变化与 30 天规则、6 小时启动退避、不抢有效租约、失败后仍到期、损坏状态不重置；真实离线 CLI 全局 worker 在自己的运行目录运行、拒绝项目记忆、归档合成重复笔记并记录完成；前台第一页读取计数，续页、缺失与 worker 读取不计，独立统计锁不阻塞写入也不建库 |
| 合成集成闭环 | 脚本模型从未写入笔记的历史反馈创建首份记忆，跨会话回读来源纠正旧假设、合并归档重复笔记并修复索引；新会话读取落盘 Markdown，不证明模型判断质量 |
| 真实 CLI | 从包清单加载扩展，离线检查启动 flags 与空 `/memory` 用法，不发模型请求；长活 RPC 配合合成 provider 检查空闲请求、忙时 follow-up、工具写入和新会话索引召回，不请求真实模型提供商 |

这个表是维护时的检查范围，不是某次执行全部通过的回执。交付时应报告实际命令和结果，以及尚未覆盖的行为。

历史来源测试只在临时宿主目录内写合成 v3 会话，包括跨项目、分支、压缩与上下文编辑的反例。扫描前后比较原始文件内容及目录清单，确认不会迁移、补写或生成会话文件；缺失根目录保持缺失。调度测试应让不同会话或独立调度调用共享同一项目存储，覆盖新实例读取已落盘轮数，而不只测试内存中的累计。

脚本集成至少包括两种起点：已有待纠正笔记，以及只有历史反馈、尚无 Markdown 的项目。前者验证检查历史依据后的修订与归档，后者验证无需前台 memory_write 也能创建笔记和索引。脚本预先指定模型响应，只证明能力与数据流，不证明真实模型能自主选对经验。保留的来源提供器测试不能证明新的完整 Agent worker 具有过滤或隔离能力。

### 隔离要求

单元测试使用临时目录和合成来源，不读取真实用户会话、日常记忆库、凭证或私有路径。worker 与 supervisor 测试使用可控制子进程或模拟 provider，普通测试不得调用真实模型。

真实 CLI 测试使用独立 Pi 配置、临时项目、临时 `PI_MEMORY_DIR`、离线模式并禁用其他扩展和资源。前台 RPC 检查使用 `--no-session`，worker 集成检查只使用临时运行目录下的会话目录。空命令检查不启动模型；RPC 工具闭环仅额外加载测试用合成 provider，不请求真实模型提供商。仅设置 `PI_MEMORY_DIR` 不足以隔离宿主配置、凭证或网络。测试不能为了获得一条来源而扫描真实会话文件。

临时目录先规范化真实路径，避免 macOS 的 `/var` 与 `/private/var` 别名造成 identity 不一致。并发测试必须明确等待机制和清理方式，不依赖任意延迟碰运气。

### 文档与包检查

文档改动后检查本地 Markdown 链接及标题锚点，按注册的工具 schema 校验 JSON 示例，确认占位哈希没有被描述成可直接执行的值。目录示例应与当前实际布局一致。

`npm pack --dry-run` 的清单应包含中英文 README、AGENTS.md、docs 下的中英文用户文档及其本地链接目标，不包含测试和 fixture。AGENTS.md 保持单份中文维护指令。工具参考若链接到源码，也要确认源码进入包。打包检查不能代替行为测试或真实模型效果评测。

### 文章对齐 review

本地维护工作区若有 `references/components-of-agent-memory/`，其中保存文章图文快照。该目录不进入 Git 或 npm 包，因此全新克隆不含它。若缺失，查阅原始文章并明确离线材料或读图覆盖的限制，不能宣称已检查缺失的快照。目录存在时，先读该目录 README，运行 `python3 references/components-of-agent-memory/verify-archive.py` 核对保全文件，再读完整 `article.md` 和其中的 15 张内容原图。文本、alt 和哈希校验都不能代替实际看图；无法读取某张图时，应明确未覆盖，不能宣称完成图文审阅。原文和图片属于第三方内容，不受本项目 MIT 授权覆盖。

对照 [design 中的文章理解](design.zh-CN.md#与参考文章怎样对应)检查当前代码，区分前台用途指导与后台维护任务、来源与笔记、能力与真实模型效果。架构图的箭头不是强制流水线，具体任务的指令优化、预算和图谱规模不是通用最低要求。报告应注明取样、实际读图范围、代码与测试范围；文章 benchmark 不能作为扩展效果的验证结果。

## 手工验收

以下步骤需要另行决定是否调用模型。它们不是已完成的 UI 或效果验证。

在独立测试项目中显式指定测试记忆目录：

```bash
PI_MEMORY_DIR=/absolute/path/to/scratch-memory \
  pi -e /absolute/path/to/pi-memory --pi-memory-no-dream
```

这只隔离记忆目录，仍使用正常 Pi 配置和提供商凭证，正常对话仍可能联网。自动 dreaming 先关闭，避免在检查其他功能时意外产生额外请求。不要把 scratch 路径指向真实库。

建议按以下顺序验收：

1. 输入 `/memory <自然语言说要记住的一件事>`，用合成反馈让 Agent 自主新建 Markdown，再维护索引，确认命令处理器没有直接生成笔记。空 `/memory` 应只显示用法、不调用模型；前台忙时提交保存请求，应在当前运行结束后作为 follow-up 处理，而不是中断或 steering。
2. 用自然语言让 Agent 通过 `memory_search`、`memory_read` 查找和读取笔记；检查索引很小，详细笔记只有按需读取时才进入上下文。这些是模型工具，不是扩展管理子命令。
3. 重开同项目会话，确认共享记忆；换独立项目检查隔离，再显式让 Agent 查看全局记忆。
4. 先读取哈希，再从另一写入者修改同一文件，确认旧哈希被拒绝，且不会丢失新内容。
5. 让 Agent 归档普通笔记，确认活动搜索移除、旧正文保留、索引需单独维护，MEMORY.md 不能归档。
6. 用 `--pi-memory-no-recall` 重启，确认工具仍能读写；不带该参数重启后恢复索引召回。不要把 recall 开关当成 dreaming 开关，两者没有运行时切换命令。
7. 另行获得模型调用授权后，不带 `--pi-memory-no-dream` 重启。跨合成会话累计 50 条新的实际用户消息，观察独立启动、额外请求与普通 Agent 工具和资源；启动时已有历史不得计数。分别检查旧笔记需纠正，以及只有合成历史、尚无笔记的项目。v1 待处理批次迁移后应可触发一次整理，不能把旧轮数伪装成用户消息。没有手动 dreaming 命令。
8. 运行中输入消息、导航或切换会话、reload 并退出前台，确认 worker 继续处理原项目，并可在前台退出后成功确认。检查 `.dream-runs/<run>/status.json`、`events.jsonl`、`supervisor.log` 和 worker 自身 `sessions/`，不凭启动回执判断完成。确认领取代次后，新工作必须仍待处理。
9. 通过可控制子进程测试期限、启动失败与 worker 失败：确认先终止再强制杀死进程组与已捕获的后代进程（包括 worker 退出后仍存活的 detached 工具）、保留待处理工作和部分写入、有效租约下不重复启动。确认关闭自动整理仍记录新用户消息，但不启动新 worker；活跃 worker 仍继续，全部前台关闭时未触发的工作不得自行启动。普通测试授权不包含真实模型超时试验。

### 交互式与长活 RPC 的验收边界

非空 `/memory` 在交互式 Pi 中使用，自动化验收用保持进程存活并持续消费事件的 RPC 客户端。Pi 1.5.0 的一次性 `pi -p '/memory ...'` 存在宿主 preflight 与扩展 `void sendUserMessage` 异步请求之间的竞态，不作为非空命令的支持验收路径，也不在扩展中补丁式绕过。空 `pi -p '/memory'` 只检查用法，不涉及后续模型运行。

合成 CLI/RPC 检查位于 `src/memory-cli.test.ts`，可单独执行：

```bash
node --experimental-strip-types --test src/memory-cli.test.ts
```

需要模型的 RPC 验收应明确以下顺序和断言：

1. 在隔离环境启动长活客户端，先订阅事件并设置完成超时，再提交非空 `/memory`。忙时场景先启动普通任务，等实际流式事件后再提交保存请求，不靠固定延迟猜测。
2. `/memory` 的 RPC `handled` 只表示命令处理器返回，不是保存完成。命令自身未启动普通 prompt 运行，但会通过 `sendUserMessage` 另行触发前台运行；继续消费其事件，直到这次后续运行的 `agent_settled`。空 `/memory` 不应等待这个模型完成事件。
3. 检查保存请求保留用户原话、模型确实调用 `memory_write`、正文与索引已落盘。忙时还要确认原任务先结束，保存请求随后执行，没有 steering 或中止原任务。模型声称保存或仅收到 `handled` 都不够。
4. 等保存运行完成后，用 `newSession` 建立同项目的新会话，再发一条不含待记内容的普通问题，检查新请求收到落盘 `MEMORY.md` 的临时注入。不要复用旧消息当作跨会话召回证据。

合成 provider 只验证该事件和工具流程，不能算真实模型效果或人工 TUI 验收。真实 provider 的验收也需保留相同完成边界，另行取得调用授权，使用独立临时 Pi 配置、仅供测试的凭证、合成材料和独立记忆目录，并记录实际结果。

自动 dreaming 的计数、独立生命周期和期限边界优先由模拟 provider 与可控制子进程测试验证。真实模型试验需单独记录输入材料、模型与版本、请求成本、完成写入和失败情况，不能用一次成功整理推断普遍收益。

## 如何报告验证结果

分别报告类型检查、单元测试、真实 CLI 加载、人工 TUI 验收和真实模型记忆效果。前三者通过，只证明已断言的程序行为，不证明模型会保存正确知识、读对笔记或得到更好的任务结果。

没有共同任务的对照实验，就不声称复现 Anthropic 文章中的提升。公开效果结论需要可复现的任务集、无记忆基线、模型与预算、来源和结果记录。

安装到个人配置、全局配置修改、模型调用、提交、推送和发布都不是普通检查的默认授权。`npm pack --dry-run` 不发布，也不证明拥有 npm 同名包。
