# 更新日志 · Changelog

本项目所有重要变更都会记录在此文件中。

格式基于 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循[语义化版本](https://semver.org/lang/zh-CN/)。

This project's notable changes are documented here, following [Keep a Changelog](https://keepachangelog.com/) and [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.5.4] — 2026-12-31

Closure 0.5.4 重构了写作、结构与人物关系图谱工作区，新增作者情绪流与作者灵魂引擎、酒馆兼容预检、深度共读对话工具、全应用白话去味清洗与原生 Rust 加速核心，升级运行时至 Electron 45.8.2 / Pi 1.11.0，并修复了主进程高 CPU 假死、写章续跑死锁、草案页加载失败与分片导出等已知问题。

### 新功能 / New Features

- **写作页与工作台融合**：整合写章链实时进度、单章 3 档 / 批量 4 档自动化控制、写章中途实时纠偏指令、默认静默的 5 信号审稿与正文行内高亮托盘，以及导演参考面板（空间小雷达、世界推演快览、视觉锚点、8 章节奏图与角色认知盲区悬停），支持写章自动跳转与一键专注写作。
- **作者情绪流与作者灵魂引擎**：新增三轨情绪时间轴与作者情绪流（重点章判定、作者情绪脉搏、双高潮与重点章字数扩容）、新鲜度与防复读引擎（增量上下文折叠、描绘曝光台账、双粒度复读扫描）、作者底味与反口味设置（含跨章修改差分品味学习），以及独立宏观审阅中心（L1–L4 / L5 跨章体检与设定回修桥接）。
- **结构页、人物关系图谱 v2 与世界沙盒**：重构结构页四标签工作台（叙事流、情绪与信息流、故事时序、伏笔与弧光，整合统一承诺账本与章节 POV 核查），重构人物关系图谱 v2，并将世界沙盒升级为独立全屏页面，同步更新 `00000` 示范书数据。
- **自定义模型手动录入（#9）**：设置 → 模型支持在不依赖 `/models` 列表接口的情况下手动添加自定义模型 ID，并补充三档请求超时策略。
- **酒馆兼容与智能适配**：新增单源 Dry-Run 预检、75/25 智能适配工作台与 8 标记上下文适配，对齐 SillyTavern 提示词、宏、正则与 XML 裁剪行为。
- **深度共读与设定协同**：深度共读新增对话优先工具与任意文件选取收件箱；补充承诺修订与地图冲突收件箱。
- **全应用去 AI 味白话清洗与章节标题预设**：清理 10 语界面、9 份核心 Agent 提示词、内置技能与 39 篇手艺库中的工程黑话与 AI 套话（移除界面内部评级代号），新增 9 套章节标题预设并加固聊天人设隔离。
- **原生加速与分片存储**：引入 `@closure/native-core`（Rust napi-rs）加速查重、去 AI 味与向量计算，并将作品主体升级为 `canon/*.yaml` v2 分片存储与统一 `workspace.sqlite`。
- **切页流畅度、渲染提速与运行时升级**：实现真两阶段异步切页消除真实大书卡顿，10 语词包拆分为 4 核心 + 12 懒加载分片，聊天流式输出改用 rAF 批处理并提速读上下文缓存与写章链；运行时升级至 `Electron 45.8.2` 与 `Pi 1.11.0`。

### 修复 / Fixed

- **主进程高 CPU 假死与内存飙升（#15）**：停止暂停任务在空闲期的 2 秒无限轮询，补全 `pi-durable.sqlite` 核心索引并跳过零写事务全表扫描，加入跨代向量内容复用与只读文档缓存，显著降低空闲占用、写章卡顿与 MCP 握手超时。
- **写章链续跑与规划审核死锁（#14）**：修复 `write_chapter` 暂停经 `ask_author` 收集答复后同回合续调失败、规划审核反复回环、第 1 章新建/删章重来报 `native-chapter-checkpoint-current-unavailable` 及章节来源核对错位问题。
- **全书只读检索与影响诊断（#10，感谢 #16）**：将已验证的只读 `readContext` 透传至 `inspect_world(mode="impacts")` 及同源只读工具链，修复无故拒调问题。
- **系统面板写前检查（#11）**：修复系统面板流已建表且含初值行时仍被写前检查误拦的问题，并清理无效推荐工具名。
- **新建项目注册与重路径恢复（#12）**：修复新建项目时 `ensureProjectRegistration` 异常被吞导致缺少元数据及同名旧路径残留冲突问题，并向界面显式报出失败原因。
- **草案页读取与人设保护锁（#13）**：修复「草案」页因严格校验漏字段导致的加载失败，以及设定卡开启「保护核心人设」后无法自由切换选项或编辑未锁定字段的问题。
- **分片作品导出与本地运行库提示**：修复 v2 分片作品导出 MD / TXT / EPUB 3 / DOCX 时报章节列表不匹配的问题，并将本地运行库缺失从误报链接穿越修正为明确不可用状态。

### 升级提示 / Upgrade Notes

- 可从 0.5.3 直接升级；现有项目会在打开时自动补建数据库索引并兼容原有分片与配置，无需手动迁移。

---

Closure 0.5.4 redesigns the Writing, Structure, and Character Graph workspaces, adds the Authorial Soul Engine and emotion flow, SillyTavern dry-run and smart-adapt tools, chat-first Deep Reading, app-wide plain-language cleanup, and a native Rust acceleration core, upgrades Electron 45.8.2 and Pi 1.11.0, and fixes main-process CPU freezes, chapter-chain resume deadlocks, Drafts loading errors, and sharded exports.

### New Features

- **Writing workspace & Workbench fusion**: Integrated live chapter-chain progress, 3-tier single-chapter / 4-tier batch autonomy controls, mid-run steering directives, default-quiet 5-signal review with inline text-highlight trays, and a Director Reference panel (spatial mini-radar, world-sim snapshot, visual anchors, 8-chapter pacing chart, and character blind-spot hover), plus auto-jump on drafting and one-click distraction-free writing.
- **Authorial emotion flow & Soul Engine**: Added a 3-track emotion timeline with author emotion flow (key-chapter detection, author emotion pulse, dual-climax and key-chapter word expansion), a freshness and anti-repetition engine (incremental context folding, depiction exposure ledger, dual-granularity repetition scanning), authorial taste / anti-taste settings (with cross-chapter diff-based taste learning), and an independent macro review center (L1–L4 / L5 cross-chapter audits with canon-amend bridging).
- **Structure workspace, Character Graph v2 & World Sandbox**: Rebuilt StructurePage into a four-tab layout (Narrative Flow, Emotion & Info Flow, Story Timeline, Foreshadowing & Arcs, alongside unified promises and chapter POV audit), rebuilt Character Graph v2, promoted World Sandbox to a full-screen page, and refreshed the `00000` demo book.
- **Manual custom model entry (#9)**: Added manual custom model ID entry in Settings → Models for HTTP providers without a `/models` endpoint, along with a 3-tier request timeout policy.
- **SillyTavern compatibility & smart adapt**: Added single-source dry-run preview, a 75/25 smart-adapt workbench, and 8-marker context bridging aligned with SillyTavern prompts, macros, regexes, and XML pruning.
- **Deep Reading & canon coordination**: Added chat-first tools and an any-file picker/inbox to Deep Reading, plus commitment revisions and an Atlas conflict inbox.
- **App-wide plain-language de-slop & chapter title presets**: Cleaned engineering jargon and AI clichés across 10-locale UI copy, 9 core agent prompts, built-in skills, and all 39 craft-kb guides (removing internal rating codes from UI), added 9 chapter-title presets, and hardened chat persona isolation.
- **Native acceleration & sharded storage**: Added `@closure/native-core` (Rust napi-rs) for lint, plagiarism, and vector kernels, and moved project storage to v2 `canon/*.yaml` shards and unified `workspace.sqlite`.
- **Navigation fluidity, rendering speed & runtime upgrades**: Implemented true 2-phase async page switching to remove large-book stalls, split 10-locale dictionaries into 4 core + 12 lazy-loaded shards, batched streaming chat updates via rAF while speeding up read-context caching and chapter chains, and upgraded to `Electron 45.8.2` and `Pi 1.11.0`.

### Fixed

- **Main-process CPU freezes & memory spikes (#15)**: Stopped 2-second idle polling on paused goals, added missing `pi-durable.sqlite` indexes with zero-write transaction hook skipping, enabled content-addressed cross-generation vector reuse and stat-verified readonly YAML caching, reducing idle load, writing stalls, and MCP handshake timeouts.
- **Chapter-chain resume & planning deadlocks (#14)**: Fixed same-turn `write_chapter` resume failures after `ask_author`, planning-review recompile loops, `native-chapter-checkpoint-current-unavailable` after deleting and recreating Chapter 1, and chapter-source mismatch stalls.
- **Whole-book read-only impact diagnosis (#10, thanks #16)**: Propagated qualified read-only `readContext` to `inspect_world(mode="impacts")` and sibling read-only tools so valid inspections are no longer refused.
- **System-panel pre-write check (#11)**: Fixed false blocks in `world.system_panel_ready` when custom system tables already exist with initial rows, and cleaned up invalid suggested tool names.
- **Project registration & path reuse (#12)**: Fixed swallowed `ensureProjectRegistration` failures and stale directory-path collisions when recreating a project at a previously deleted path, surfacing actionable UI errors.
- **Drafts loading & character protection lock (#13)**: Fixed strict schema mismatches breaking the Drafts page and fixed setting cards with core-character protection enabled blocking tab switching or unlocked field edits.
- **Sharded exports & local runtime diagnostics**: Fixed `manuscript-export:chapter-list-mismatch` on v2 sharded projects across MD, TXT, EPUB 3, and DOCX exports, and stopped reporting missing local runtimes as symlink traversal errors.

### Upgrade Notes

- Direct upgrade from 0.5.3; existing projects automatically create the new SQLite indexes on launch with no manual migration required.

## [0.5.3] — 2026-12-23

Closure 0.5.3 带来首页全局入口、超长篇合批拆书、文风提取 v2、角色设计管线、工作台默认执行模式与云同步备份，并修复了人物关系页卡顿、界面动效及旧库升级问题。

### 新功能 / New Features

- **首页全局入口**：无需先打开项目，在首页左侧即可直接使用全局材料库、拆书与手艺面板（项目内原有入口保留）。
- **超长篇合批拆书**：支持 300 万字以上小说线性分章、AI 自动识别章节正则、多章合批与按卷审读，新增 GB18030 编码支持与 P1a 实体词典实时预览。
- **文风范段提取 v2**：升级为全书 8 桶采样与两段式完整精华段精选，支持轻量纯文风拆书、原作范段直导及写前文风硬拦截。
- **工作台执行模式与授权**：设置 → 通用新增默认工作模式（记住上次选择 / 执行 / 讨论），空白新会话可直接切换盾牌，确认卡片新增「本会话都允许」。
- **角色设计管线**：新增多流派角色设计方法论、灵魂核心卡、A 阶成长曲线、洋葱雷达图与 10 语内置手艺库。
- **全局酒馆预设与拒答重跑**：酒馆预设升级为跨项目全局复用（支持按模型/渠道覆盖），新增非正文任务破限兜底与三阶拒答自动重跑阶梯。
- **云同步与备份**：新增 S3 兼容对象存储（R2 / MinIO / OSS）与 Git / GitHub 私有仓库后端，支持跨设备作品同步、不可变快照与全局非敏感配置同步。
- **世界图册与模型工具**：世界图册新增零模型开销的水文、自然分区与地名生成；补充模型连通探测、异常分类重试与润色守恒检查。

### 修复 / Fixed

- **人物关系页**：消除打开人物关系页时的主进程卡顿（引入统计缓存、无锁热读、索引优化与图谱按需懒加载）。
- **设定与拆书界面**：移除设定页冗余的 `[AI 补充]` 标识；修复全局材料拆书归属报错，补齐每秒实时耗时/进度推送并清理多余 Token 提示与布局重叠。
- **界面动效与设置精简**：恢复设置面板、折叠卡及弹窗/抽屉的对称开合动效；精简设置 → 模型分工中的冗余与冲突项。
- **旧版数据库升级**：修复旧库升级时的 `chapter_content_hash` 迁移顺序与损坏 FTS 索引自愈，避免启动报错。
- **工作台与多平台稳定性**：修复 `setting_md_update` 误判死锁、优雅退出误报检查点失败、双轨缓存串轨及窄屏滚动与路径门控问题。

### 升级提示 / Upgrade Notes

- 可从 0.5.2 直接升级；旧版数据库会在启动时自动迁移，云同步默认关闭，原有项目与配置保持不变。

---

Closure 0.5.3 adds the Home Global Hub, ultra-long batched deconstruction, Style Exemplar v2, a character design pipeline, default workbench execution modes, and cloud sync backup, along with fixes for Character Graph freezes, UI motion, and legacy database upgrades.

### New Features

- **Home Global Hub**: Access global Materials, Deconstruction, and Craft directly from the home sidebar without opening a project first (in-project entries remain).
- **Ultra-long batched deconstruction**: Supports 3M+ character novels with linear chapter mapping, AI chapter-regex detection, multi-chapter batching, arc-grouped reviews, GB18030 support, and live P1a entity previews.
- **Style Exemplar Extraction v2**: Upgraded to 8-bucket full-book sampling and two-stage full-passage curation, with style-only deconstruction, direct passage import, and a pre-write style gate.
- **Workbench execution mode & approval**: Added Settings → General default mode (`remember` / `execution` / `discussion`), unlocked shield toggling on empty draft sessions, and added "Allow for this session" to confirmation cards.
- **Character design pipeline**: Added multi-school character methodologies, soul core cards, A-tier growth curves, an onion radar chart, and 10-locale built-in craft guides.
- **Global SillyTavern presets & refusal retry**: Promoted presets to global cross-project reuse with per-model/channel overrides, plus rescue fallback for background tasks and a 3-tier refusal auto-retry ladder.
- **Cloud sync & backup**: Added S3-compatible object storage (R2 / MinIO / OSS) and Git / GitHub private repo backends with project sync, immutable snapshots, and non-sensitive global config sync.
- **World Atlas & model utilities**: Added zero-LLM hydrology, natural regions, and naming to World Atlas, plus model probing, classified retries, and polish conservation checks.

### Fixed

- **Character Graph**: Eliminated multi-second main-process freezes via stat-validated caching, lock-free reads, SQLite index optimization, and lazy canvas loading.
- **Setting & deconstruction UI**: Removed redundant `[AI 补充]` badges on the Setting page; fixed global material deconstruction routing, added real-time elapsed/progress updates, and cleaned up redundant token labels and layout overlap.
- **UI motion & settings cleanup**: Restored symmetric open/close animations across Settings, collapsible cards, and dialogs/drawers; removed redundant and conflicting toggles in Settings → Model Roles.
- **Legacy database upgrades**: Fixed `chapter_content_hash` migration ordering and automatic FTS index self-healing to prevent startup errors.
- **Workbench & cross-platform reliability**: Fixed false `setting_md_update` deadlocks, false checkpoint errors on graceful shutdown, dual-track cache isolation, and narrow-viewport/path-guard edge cases.

### Upgrade Notes

- Direct upgrade from 0.5.2; legacy databases migrate automatically on launch, cloud sync stays off by default, and existing projects and settings are preserved.

## [0.5.2] — 2026-12-18

Closure 0.5.2 是面向稳定性与隐私控制的维护版本：修复 R18 工作台历史归档反复失败、官方 Google Gemini 4 在原生 Agent 循环中被本地误拦、新建小说选择外部目录失败，以及添加供应商时选择「继续编辑」后的输入与下拉失灵；同时新增「仅本地模型」能力与运行记录的供应商、回退原因展示。

### 新功能 / New Features

- **仅本地模型组与本地服务连接**：模型分工预设（模型组）可在设置中标记为「本地模型组」，保存或切换标记时自动校验整组任务槽位与回退链是否全部解析到本地连接；未通过校验时不得标记，并指出不合规槽位。本地连接包括回环地址 `127.0.0.1`、`localhost`、`::1`，或用户显式标为「本地服务」的 HTTP 兼容连接，Google 原生、ChatGPT Plan 与 CLI 通道永不视为本地。连接设置新增仅对 HTTP 兼容连接可见的「本地服务」开关。
- **项目级仅本地约束与全链路校验**：对话框模型菜单新增随项目保存、默认关闭的「本项目仅使用本地模型」开关；开启后置顶可选本地模型组与本地模型，其余置灰排到底部，未配置本地组时直接提示并可前往设置，发送入口拦截不合规配置。主进程在模型解析与网关边界强制仅本地，覆盖任务槽位、子代理、讨论池、显式模型覆盖、槽位/网关/安全回退、决策路由及 embedding、rerank、vision，绝不静默回退至云端模型。
- **运行记录供应商与回退原因**：链运行卡显示各环节实际使用的模型与供应商，并在发生模型切换时展示最近一次回退的 from→to 与原因（含安全回退）；工作台任务详情按每次尝试显示实际供应商与模型，并关联对应的回退记录（from→to、原因与 attempt）。用量页最近调用列表的模型列同时显示供应商名与模型 ID；全部沿用现有账本数据，不迁移、不回填历史记录。

### 修复 / Fixed

- **新建小说选择外部目录失败（#1）**：新增新建项目专用的父目录选择与绑定当前窗口的 5 分钟单次临时授权，不再把所选父目录永久加入全局可写范围；拒绝文件系统/卷根、系统敏感目录、Closure 自身数据目录、示范书目录与已有项目内部，并校验符号链接/junction 逃逸及已存在目标。创建成功后仅放行新建项目目录本身；打开已有项目与导入外部目录的旧入口保留，并同样拦截危险目录。
- **原生 R18 工作台历史归档反复失败（#2）**：历史检查点迁移、旧审阅归档与讨论材料读取均补传真实项目路径，讨论草稿按所属会话轨道判定成人资格；全年龄与公开轨道仍保持拒写保护。
- **官方 Gemini 4 在原生 Agent 循环中被本地误拦（#4）**：官方 Google Gemini Developer 连接下新增的 Gemini 4 系列（`gemini-4-neon`、`gemini-4-hydrogen`、`gemini-4-carbon` 等）按协议与渠道放行进入原生工具调用循环，不再只认固定模型列表；Vertex、Studio 等其他渠道仍按原有资格校验拒绝。补充真实工具调用→执行→收尾闭环回归测试。
- **添加供应商时「继续编辑」后输入与下拉失灵（#5）**：点击遮罩弹出未保存确认后，选择「继续编辑」时保持输入焦点与页面可操作性，阻止遮罩按下阶段抢走焦点；取消离开确认后草稿可继续编辑，输入框与下拉框保持正常。

### 升级提示 / Upgrade Notes

- 可从 0.5.1 直接升级；现有项目、模型与预设配置无需迁移。「本项目仅使用本地模型」默认关闭，不会自动改动既有连接或模型组。安装包继续通过公仓 Release 提供，覆盖现有 Windows、macOS 与 Linux 产物矩阵。

---

Closure 0.5.2 is a stability and privacy-control maintenance release. It fixes repeated native R18 workbench history archival failures, local blocking of official Google Gemini 4 models in the native Agent loop, external-directory failures when creating a novel, and lost input and dropdown interaction after choosing to keep editing an unsaved provider; it also adds local-only model controls and shows actual providers and fallback reasons in run records.

### New Features

- **Local-only model groups and local service connections**: Model-role presets (model groups) can be marked as a “Local model group” in Settings. Saving or switching the mark validates that every task slot and fallback chain in the group resolves to a local connection; groups that fail validation cannot be marked, and the offending slots are identified. Local connections are loopback addresses `127.0.0.1`, `localhost`, and `::1`, or HTTP-compatible connections the user explicitly marks as a “local service”; native Google, ChatGPT Plan, and CLI channels are never treated as local. Connection settings add a “Local service” switch that is shown only for HTTP-compatible connections.
- **Project-level local-only constraint and end-to-end enforcement**: The dialog model menu adds a “Use only local models in this project” switch, saved with the project and off by default. When enabled, local model groups and local models are prioritized and selectable while the rest are disabled at the bottom; with no local group configured, the menu shows a direct prompt and a shortcut to Settings, and the send entry blocks non-compliant configurations. The main process enforces local-only operation at model resolution and gateway boundaries across task slots, subagents, discussion pools, explicit model overrides, slot/gateway/safety fallbacks, decision routing, and embedding, rerank, and vision; it never silently falls back to a cloud model.
- **Providers and fallback reasons in run records**: Chain run cards show the model and provider actually used for each step and, when a model switch occurs, the most recent fallback's from→to and reason (including safety fallback); workbench task details show the provider and model for each attempt and attach matching fallback records (from→to, reason, and attempt). The model column in the Usage page's recent-calls list shows both the provider name and model ID. Everything reuses existing ledger data, with no migration or historical backfill.

### Fixed

- **Creating a novel in an external directory (#1)**: New-project creation now has a dedicated parent-directory picker and a five-minute, single-use temporary grant bound to the current window; the selected parent is no longer permanently added to the global writable scope. Filesystem and volume roots, sensitive system directories, Closure's own data directories, the demo-book directory, and the interiors of existing projects are rejected, with checks for symlink and junction escapes and for an existing target. After successful creation, only the newly created project directory itself is allowed. The existing entry points for opening and importing external projects remain, and likewise block dangerous directories.
- **Repeated native R18 workbench history archival failures (#2)**: History-checkpoint migration, legacy review archiving, and discussion-material reads now receive the real project path, and discussion drafts determine adult eligibility from the owning session's track; all-ages and public tracks retain their deny-write protection.
- **Official Gemini 4 models locally blocked in the native Agent loop (#4)**: Under official Google Gemini Developer connections, newly added Gemini 4 models such as `gemini-4-neon`, `gemini-4-hydrogen`, and `gemini-4-carbon` are admitted into the native tool-calling loop by protocol and channel instead of against a fixed model allowlist; Vertex, Studio, and other channels are still rejected by the existing eligibility checks. Added end-to-end regression tests covering a real tool call → execution → completion loop.
- **Input and dropdown failures after choosing to keep editing a new provider (#5)**: After clicking the overlay opens the unsaved-changes confirmation, choosing “Keep editing” preserves input focus and page operability by stopping the overlay's pointer-down phase from stealing focus; once the leave confirmation is dismissed, drafts remain editable and inputs and dropdowns stay responsive.

### Upgrade Notes

- You can upgrade directly from 0.5.1; existing projects, models, and preset configurations require no migration. “Use only local models in this project” is off by default and does not automatically change existing connections or model groups. Installers continue to be distributed through the public Release across the existing Windows, macOS, and Linux artifact matrix.

## [0.5.1] — 2026-12-15

Closure 0.5.1 是面向稳定运行与本地离线能力的重点维护版本：本地 PDF 解析全面升级至 MinerU `4.4.6` 并完成 Windows 独立运行包云端实测标定、应用内模型与运行包一键管理及防误传护栏，同时集中修复了深度推演分歧裁决、AGY 流式断流重试、0 章新书冷启动读写及全链路长篇检索性能问题。

### 新功能 / New Features

- **本地文档解析**：本地 PDF 解析引擎升级至 MinerU `4.4.6`，支持 Windows x64 独立运行包与 15 项 ONNX 权重应用内校验下载、本地 `.tar.gz` 运行包导入与热重载免重启，闲置 5 分钟自动停机释放内存，并在全部 PDF 入口启用统一自动路由。
- **双轨隐私护栏**：研究设置新增成人轨云端解析开关（默认关闭），同时对 `00000` 示范书沙盒硬阻断云端上传，防止敏感文本意外外发。
- **下载与打包体验**：统一模型与工具包校验下载核心并支持国内镜像自动回退；完善云端 Full 版（内置本地运行库与向量/重排权重）及 macOS 构建打包流程。

### 修复 / Fixed

- **深度推演**：修复作者裁决分歧路线后的流程推进与界面反馈问题，新增单卡级重试恢复并统一顶部状态条与状态灯显示。
- **流式生成与重试**：修复 AGY ACP 在已输出纯文本后发生流式空闲超时时无法触发草稿回滚重试的问题（触发过工具写入时仍保持严格中止保护）。
- **新书冷启动与写入准入**：修复 0 章新书对话中读取设定目录被误拦截导致连续报错中断的问题，并消除参数校验失败前误记未知写入状态引发的后续对话锁死。
- **稳定性与性能**：修复模型网关熔断与限额重置、向量回滚快照、断点续传临时分片残留、macOS 快捷键适配，以及大项目检索与文档缓存的性能瓶颈。

---

Closure 0.5.1 is a focused stabilization and local-runtime maintenance release: local PDF parsing upgrades to MinerU `4.4.6` with a CI-calibrated Windows runtime archive, verified in-app runtime/weights management, and privacy guardrails, alongside key fixes for Deep Inquiry divergence rulings, AGY post-text stream retries, zero-chapter cold-start reads, and large-project retrieval performance.

### New Features

- **Local Document Parsing**: Upgraded local PDF parsing to MinerU `4.4.6` with verified in-app download of the calibrated Windows x64 runtime and all 15 ONNX weights, local `.tar.gz` runtime import with restart-free hot activation, 5-minute idle auto-stop to reclaim memory, and unified auto-routing across all PDF entry points.
- **Dual-Track Privacy Guard**: Added a fail-closed adult cloud-upload toggle (off by default) in Research Settings and hard-blocked cloud uploads for the `00000` demo sandbox.
- **Downloader & Packaging**: Consolidated model and runtime downloads onto a single SHA-256 verified downloader core with mirror fallback, and stabilized cloud Full builds (bundling local runtimes plus embedding/reranker weights) and macOS packaging.

### Fixed

- **Deep Inquiry**: Repaired divergence route ruling progression and UI feedback, added single-card retry recovery, and aligned status lamps and focus indicators.
- **Streaming & Retries**: Fixed AGY ACP post-text idle timeouts skipping pure-text draft rollback retries while remaining fail-closed once any tool side effect occurs.
- **Cold-Start & Write Admission**: Fixed 0-chapter projects blocking static lore/catalog reads during dialogue, and prevented validation errors from prematurely poisoning write-effect admission state and locking subsequent turns.
- **Stability & Performance**: Fixed model gateway circuit-breaking and limit resets, vector rollback snapshots, partial download file cleanup, macOS shortcut mapping, and O(N²) retrieval/YAML cache bottlenecks on large projects.

## [0.5.0] — 2026-12-13

> ⚠️ **v0.5.0 实验性版本提示**：`v0.5.0` 中有相当一部分功能仍属于实验性 / 测试性能力，尚未经过大规模真实长篇连载的严苛实测，使用中可能会遇到意想不到或古怪的 Bug。如果你在使用过程中发现任何问题，非常欢迎提交 **[GitHub Issues](https://github.com/AoharuCat/Closure/issues)** 反馈复现步骤；也热烈欢迎直接 **Fork 仓库并提交 Pull Request** 一起参与修复！

Closure 0.5.0（初次公开首发）是面向百万字长篇小说打造的本地优先叙事操作系统（基于 `Electron 45.6.1`、`Pi Durable 1.8.0`、`Claude Agent SDK 0.3.337` 与 **36-Agent** 叙事编排引擎）。打开即享内置 **`00000`《魔法少女米浴》离线零计费示范书沙盒**（无需任何 API Key 即可完整试玩）；核心围绕四大王牌能力全面打通——**BYO 酒馆预设与插件兼容沙盒 × 全年龄 / R18 物理分轨**、**百万字防吃书双层认知账本 × 写章防剧透锁定 × 设定涟漪追查**、**真多开深度推演 / 共读工作台 × 独立影子 Git 分支三路合并 × 19 项主动调用技能**，以及 **多通道直连（含 AGY 定制隔离写作 Agent）× 轻量省内存本地 AI 引擎栈**；同步首发 **Visual Studio `2.0.10` 三页签多图并行工作台**、**10 语 LTR 界面与 39 篇 × 10 语（390 篇）`craft-kb` 手艺知识库**，以及 Windows **`Full` / `Lite` / `Portable Lite`** 三形态与 Linux **`x86_64.AppImage` / `.deb`** 安装包。

### 新功能 / New Features

- **王牌 01 · BYO 酒馆兼容沙盒 × 全年龄 / R18 全链路物理分轨**：
  - 全年龄轨默认在遇到模型刻板安全拒答时自动切换无审查直出模型（`tagged-direct`）无缝兜底；保留内置 **TVD 测试验证驱动增强生成**作为高阶可选严格核验模式，供硬核场景按需开启。
  - R18 轨原生支持导入自备酒馆（SillyTavern）预设、正则与扩展脚本并在隔离沙盒运行（零内置第三方资产、按轨物理隔离、主进程密钥盲注入防窃密、ACP/CLI L1+L2 协议桥、自动剥离 RP 聊天口癖、导入安全体检硬拦远端脚本注入与遥测）。
  - 全链路物理分轨加固：不可变会话分轨作用域贯通写章、RAG、草稿、导出、生图与深度推演；「公开主线 + R18 解限番外」单向读主线且底层物理阻断回流，公开导出自动剔除番外，并配套 `Audit-Rescue` 公开连载过审锚点微创润色。
- **王牌 02 · 百万字防吃书防掉马：双层认知账本 × 防剧透锁定 × 设定涟漪追查**：
  - 区分「客观事实真相」与「读者此刻所知」双层账本，写完自动同步世界与人物状态（`SDK-NWM`），完整链与轻量链均强制满足 **15 项必落盘目标 100% 对等契约**。
  - 写本章自动锁死前文基线防剧透（`k-1` + `H/T/POV` 视角门控），配套六大防写崩护栏、多马甲知情人白名单、能力封禁低谷弧、单卡双档保护锁与 11 维细纲体检。
  - 上游设定一改即通过内置故事世界图谱与依赖追踪（`world-amender`）标出全部受牵连下游章节；叠加本地 0 费用去 AI 味（`llmlint` 三层引号掩码精准护台词与专名 + `<30ms` 跨章复读雷达）、8 维带原文引证细审、断电/重启断点续跑（`Pi Durable 1.8.0`）、长对话无损记忆回溯（`LCM`）与 Fail-Closed 系统级密钥加密保险箱（故障默认拒写绝不明文落盘）及回收站优先安全删除协调器。
- **王牌 03 · 真多开深度推演 / 共读 × 独立影子 Git 分支合并 × 19 项主动调用技能**：
  - 多标签页真多开并行运行深度推演（Deep Inquiry）与长文共读（Deep Reading），切换项目或后台续跑互不阻塞。
  - 每条脑洞独享隔离影子 Git 分支（单书支持最多 3 条并发影子分支），满意后通过结构化三路合并合入主线、不满意随手丢弃绝不弄脏手稿；搭配开局竞技场多方案比稿与四锚点接地剧情走向卡片。
  - 内置 **19 项写作全周期主动调用技能**（立项、拆书、细纲、文风、伏笔、修订、体检按上下文自动触发）+ 20 本净室流派手册 + 60 张五环节白盒风格卡 + 项目级 `.closure/skills/` 自定义技能扩展。
- **王牌 04 · 多通道直连（含 AGY 定制隔离写作 Agent）× 轻量省内存本地 AI 栈**：
  - 统一 `sqlite-vec` 故事世界图谱（`better-sqlite3` FTS5 + `sqlite-vec`，彻底移除旧重型外置向量库依赖），新增 Wave 3C 内存瘦身：本地向量（`EmbeddingGemma 2`）、多语重排（`GTE`）、`H2O-Lightning-4B` 与计算 Worker **闲置 5–10 分钟自动卸载释放内存**，SQLite 页缓存定期收缩，千章长篇持续流畅。
  - 原生支持 **Google Antigravity CLI（`agy`）定制隔离写作 Agent**（零污染本机全局配置、安全隔离 MCP 工具桥）、原生 ChatGPT 套餐登录、`Claude Agent SDK 0.3.337`、OpenAI / Anthropic / Gemini 兼容 API、OpenRouter、DeepSeek 与本地 Ollama（正式退役旧 `codexCli` 通道）；`Full` 版随包预置离线 `MinerU` PDF 与本地 `Whisper` 语音转写。
  - 透明提示：个人账号直连通道存在平台 ToS 灰区与风控波动，商业严合规场景推荐官方 API Key 或 Vertex AI。
- **Visual Studio `2.0.10` 三页签重构与多图并行工作台**：重构为更顺手的三页签工作流并支持多图并行标签页，独立出 `packages/novelai-core` 实现 Fork 自包含离线词典构建；打通角色多时期换装差分、防剧透场景 CG、划词插图、书籍封面、多模态看图选片与 NovelAI `stopAnlas` 真实余额硬停保护（单次 `maxAttempts: 1`；文本侧提供只读透明用量统计，无阻塞创作的月度文本预算硬墙）。
- **全球 10 语 LTR 界面、390 篇手艺知识库与 `00000` 零密钥示范书**：完整支持 10 语本地化 UI、**39 篇 × 10 语（共 390 篇）`craft-kb` 创作手艺指南**与内置 **`00000`《魔法少女米浴》离线零计费示范书沙盒**；内置 4 套净室陪伴搭档与双层净水器（正文零口癖污染）、SearchBoost 免 Key 多引擎聚合检索（7 大百科预设）、同构锁步结构台、架空世界地图与零黑话隐私诊断中心。

### 修复 / Fixed

- **立项盘与总览联动**：修复立项设置与总览工作台在尺度模式、题材契约及防写崩护栏变更时的状态同步问题。
- **彻底删除项目残留清理**：修复删除项目时派生索引、缓存文件或目录句柄偶发残留的问题。
- **并发、中断与多开隔离**：修复深度推演/共读跨项目切换与多开时的目录冲突、并发写锁与重启恢复状态隔离问题。
- **防拒答与流式防断流**：统一全仓安全拒答判定单源，实装三段流式看门狗与未提交纯文本草稿回滚重试，避免流式卡死或半截废稿污染历史。
- **通知中心、路径权限与启停收尾**：修复通知中心「清除全部」、跨平台路径与脚本执行权限、启动中关闭收尾、ChatGPT 大目录读取、PDF 标题块中断索引及地图底图预览空白等问题。

### 已知限制 / Known Issues

- **实验性范围提醒**：本版包含大量实验性 / 测试性功能（含酒馆脚本沙盒、真多开影子分支合并、部分本地推理与离线解析组合），遇异常请提 [GitHub Issues](https://github.com/AoharuCat/Closure/issues) 或直接 Fork 提交 PR。
- **平台支持与签名状态**：Windows x64 提供 **Full 全套离线版**（`Closure-Full-Setup-0.5.0.exe`，若超 GitHub 单文件 2 GiB 上限则提供分卷或独立模型扩展包）、**Lite 标准轻量版**（`Closure-Setup-0.5.0.exe`）与 **Portable Lite 便携轻量版**（`Closure-portable-v0.5.0-win-x64.zip`），暂未附加商业代码签名（SmartScreen 点击「更多信息 → 仍要运行」）；Linux 提供 **`x86_64.AppImage`** 与 **`.deb`**；macOS 未公证构建首次打开需执行 `xattr -cr /Applications/Closure.app`。
- **外部服务与合规边界**：生图、多模态看图及 CLI 通道依赖所选服务商与本机工具链实际状态；启用 R18 / 双轨或导入自备酒馆资产请遵守当地法律法规并自行承担合规责任。

### 升级提示 / Upgrade Notes

- **作品与配置备份**：升级前请备份作品及配置；Closure 使用 `.closure` 数据目录，旧 `.orison` 目录请按应用提示迁移并在确认可读前保留备份。
- **既有连接保留**：Antigravity CLI、Claude Code 及各类 API 连接按各自配置保留，升级不会自动切换账户、模型或付费服务。
- **本地模型资源确认**：本地向量、重排、4B 决策权重与离线 MinerU 就绪后自动启用，闲置 5–10 分钟自动卸载以节省内存。

---

> ⚠️ **v0.5.0 Experimental Notice**: A considerable portion of the features in `v0.5.0` are experimental / testing-stage capabilities that have not yet undergone rigorous long-term real-world testing, so unexpected or strange bugs may occur. If you hit any problems, please open a **[GitHub Issue](https://github.com/AoharuCat/Closure/issues)** with reproduction steps — or **Fork the repository and submit a Pull Request** to help fix them!

Closure 0.5.0 (First Public Launch) is a local-first Narrative Operating System for million-word fiction built on `Electron 45.6.1`, `Pi Durable 1.8.0`, `Claude Agent SDK 0.3.337`, and a **36-Agent** orchestration engine. Jump in with zero setup using the bundled **`00000` *Magical Girl Rice Shower* offline zero-billing demo sandbox** (no API key required). This release delivers four flagship pillars — **BYO SillyTavern Compat Sandbox × Physical All-Ages / R18 Dual-Track Isolation**, **Million-Word Continuity (Dual-Layer World Ledger × Prior-Chapter Spoiler-Lock × Upstream Ripple Audit)**, **True Multi-Open Deep Creation & Co-Reading with Independent Shadow Git Branches & 19 Proactive Skills**, and **Multi-Channel Direct Connect (including the isolated AGY writing agent) × Slim Auto-Unloading Local AI Stack** — alongside **Visual Studio `2.0.10` (3-tab rebuild + multi-tab parallel generation)**, **10 LTR UI languages with 39 × 10 = 390 built-in `craft-kb` guides**, and Windows **`Full` / `Lite` / `Portable Lite`** plus Linux **`x86_64.AppImage` / `.deb`** builds.

### New Features

- **Pillar 01 · BYO SillyTavern Compat Sandbox × Full-Chain Physical All-Ages / R18 Isolation**:
  - All-Ages track defaults to automatic uncensored direct fallback (`tagged-direct`) upon false-positive refusals, while keeping built-in **TVD Test-Verification-Driven generation** available as an optional advanced strict verification mode.
  - Native R18 track natively runs user-supplied SillyTavern presets, regexes, and extension scripts inside an isolated sandbox (zero bundled third-party assets, per-track isolation, main-process credential blind injection, ACP/CLI L1+L2 protocol bridging, automatic RP chat-tic stripping, and import security screening blocking remote script injection & telemetry).
  - Full-chain dual-track hardening: immutable session track scope enforced across drafting, RAG, drafts, exports, Visual Studio, and Deep Creation; `"Public Mainline + R18 Unrestricted Side-Stories"` allows one-way mainline reads while physically blocking adult state leak-back, automatically strips side stories on public export, and includes `Audit-Rescue` targeted moderation polish.
- **Pillar 02 · Million-Word Continuity: Dual-Layer World Ledger × Spoiler-Lock × Ripple Audit**:
  - Separates Objective Factual Truth from Reader-Known state with automatic post-write world/character ledger sync (`SDK-NWM`) and enforced **15-target 100% parity** across full and compact chapter chains.
  - Prior-chapter spoiler-lock (`k-1` + `H/T/POV` gating) hides future twists while drafting, paired with six continuity guardrails, multi-alias awareness whitelists, power-suppression arcs, dual-tier card locks, and 11-dimension beat prechecks.
  - Edit any upstream lore entry and `world-amender` immediately flags every impacted downstream chapter; backed by zero-token local de-slop (`llmlint` 3-layer quote masking protecting character dialogue & proper nouns + `<30ms` repetition radar), 8-dimension verbatim-cited review, crash-recoverable execution (`Pi Durable 1.8.0`), lossless long-chat memory (`LCM`), a Fail-Closed OS-keychain secret vault (`StrictSecretVault`), and recycle-bin-first safe delete.
- **Pillar 03 · True Multi-Open Deep Creation & Co-Reading × Shadow Git Branches × 19 Proactive Skills**:
  - Run multiple Deep Inquiry and Deep Reading sessions in parallel across tabs without blocking project switches or background progress.
  - Each brainstorm runs on its own isolated shadow Git branch (up to 3 concurrent shadow slots per project) with structured 3-way merge into mainline so experiments never soil your manuscript; paired with the Opening Arena multi-draft showdown and grounded next-beat cards.
  - Ships **19 proactive built-in lifecycle skills** (auto-invoked when relevant) + 20 clean-room genre playbooks + 60 five-stage white-box style cards + `.closure/skills/` per-project custom skill loading.
- **Pillar 04 · Multi-Channel Direct Connect (Isolated AGY Writing Agent) × Slim Local AI Stack**:
  - Unified `sqlite-vec` story graph (`better-sqlite3` FTS5 + `sqlite-vec`, retiring legacy heavy external vector backends) with Wave 3C memory slimming: local embeddings (`EmbeddingGemma 2`), multilingual reranker (`GTE`), `H2O-Lightning-4B`, and compute workers **auto-unload after 5–10 minutes of idle time**, plus periodic SQLite page-cache shrinking for smooth 1,000-chapter editing.
  - Native **Google Antigravity CLI (`agy`) isolated custom writing agent** (zero host CLI config pollution, sandboxed MCP tool bridge), native ChatGPT sign-in, `Claude Agent SDK 0.3.337`, OpenAI / Anthropic / Gemini APIs, OpenRouter, DeepSeek, and local Ollama (retiring legacy `codexCli`); `Full` edition bundles offline `MinerU` PDF and local `Whisper`.
  - Transparency note: direct personal account CLI channels may carry upstream ToS gray-zone risk; official API keys or Google Vertex AI are recommended for strict commercial compliance.
- **Visual Studio `2.0.10` (3-Tab Rebuild + Multi-Tab Parallel Generation)**: Streamlined 3-tab image workflow with multi-tab parallel generation and extracted `packages/novelai-core` for self-contained offline dictionary builds in forks; bridges multi-era character sheets, spoiler-gated scene CGs, inline illustrations, covers, multimodal vision-model candidate selection, and real-balance NovelAI `stopAnlas` hard-stop protection (`maxAttempts: 1`; read-only transparent text metering with no monthly text-budget wall).
- **10 Global LTR Languages, 390 Craft Guides & Zero-Key `00000` Demo Sandbox**: Full 10-language UI, **39 × 10 = 390 built-in `craft-kb` writing guides**, bundled **`00000` *Magical Girl Rice Shower* offline demo sandbox**, four clean-room companion personas with Dual-Stage Purifier zero prose bleed, SearchBoost keyless multi-engine search (7 wiki presets), isomorphic Structure Workbench, `World Atlas`, and plain-language Privacy & Diagnostics Center.

### Fixed

- **Project setup & overview sync**: Fixed state sync when switching content modes, genre contracts, and anti-collapse guardrails.
- **Complete project deletion cleanup**: Fixed lingering derived indexes, runtime caches, or directory handles after project removal.
- **Concurrency, cancellation & multi-open isolation**: Fixed collision handling, project-scoped write locks, and restart recovery across multi-open Deep Inquiry / Deep Reading runs.
- **Anti-refusal & streaming resilience**: Unified refusal detection into a single source of truth with 3-stage stream watchdogs and uncommitted plain-text draft rollback retries.
- **Notification Center, cross-platform paths & shutdown**: Fixed Notification Center "Clear All", cross-platform path normalization and script permissions, mid-startup shutdown teardown, large ChatGPT model catalogs, PDF title-block indexing stalls, and blank map background previews.

### Known Issues

- **Experimental feature caveat**: A substantial set of `v0.5.0` features (including BYO Tavern script sandboxing, multi-open shadow-branch merges, and certain local/offline combinations) remains experimental; please report bugs via [GitHub Issues](https://github.com/AoharuCat/Closure/issues) or submit a Fork/PR.
- **Platform support & code signing**: Windows x64 ships **Full** (`Closure-Full-Setup-0.5.0.exe`, or split `.7z` / standalone model pack if above GitHub's 2 GiB cap), **Lite** (`Closure-Setup-0.5.0.exe`), and **Portable Lite** (`Closure-portable-v0.5.0-win-x64.zip`) — currently unsigned (click *More info → Run anyway* in SmartScreen); Linux ships **`x86_64.AppImage`** and **`.deb`**; unsigned macOS builds require `xattr -cr /Applications/Closure.app` on first launch.
- **External services & local compliance**: Image generation, vision selection, and CLI bridges depend on provider/toolchain availability; users enabling R18 / Dual-Track modes or importing BYO SillyTavern assets remain solely responsible for local legal compliance.

### Upgrade Notes

- **Backup projects and configuration**: Back up projects and settings before upgrading; Closure uses `.closure` data directories (follow in-app prompts to migrate legacy `.orison` folders).
- **Retained connections**: Existing Antigravity CLI, Claude Code, and API configurations are preserved without automatic provider or billing switches.
- **Local model auto-unloading**: Ready local embeddings, reranker, 4B weights, and offline MinerU activate automatically and unload after 5–10 minutes idle to keep memory usage low.

## [0.4.0] — 2026-09-22

本版把「多智能体」补成 Closure 的一条主线：对话中的 AI 可以把任务交给后台子代理并行执行，主对话零中断、随时可看可停。配套地，材料库可以直接在线导入（wiki 词条、批评文章），用量台账补齐全调用面并新增月度预算，模型网关获得熔断保护与整组预设。

### 新功能 / New Features

- **Agent 面板**：后台子代理——对话中把调查/长任务派给后台子代理并行执行（每项目至多 3 个），主对话不中断；「后台任务」条实时显示状态与耗时，可取消、可点开只读检视子会话完整过程
- **Agent 面板**：子代理结果三通道——完成时弹通知、自动唤醒主对话汇报、或静默记账，派发时任选；应用重启后未完成的任务如实标注「已中断」
- **材料库**：在线导入——URL 直贴或关键词搜索（萌娘百科等 wiki 词条、批评文章页），自动抽取正文、按来源（社区/原作/批评）预填出处，同链接重复导入幂等
- **手艺卡**：讲法来源徽章——蒸馏产出的讲法在人审页标注来自社区 wiki、原作还是批评文章
- **用量面板**：全调用面计量——嵌入/重排/生图调用入账并按任务标签分账（知识库检索/索引/生图等），生图行显示张数；Antigravity CLI 重试与降级逐次尝试记账，不漏不重
- **用量面板**：月度预算——设置软/硬双线（¥），面板显示月度进度与状态色，过线一次性提醒；触及硬线时新调用被拦并如实入账
- **模型配置**：任务档多套预设——整组模型指派一键保存/切换/删除，当前状态显示预设名或「自定义」
- **模型网关**：熔断保护——同一模型短时间内连续失败自动进入冷却跳过，回退链不再反复撞死端点；冷却结束自动探针恢复
- **Antigravity CLI**：桥车道工具能力对等——桥会话内可调用 Closure 的本地写作工具（读文件、检索、写章等），工具失败如实呈现

### 修复 / Fixed

- **Agent 页**：CLI 模型徽标与桥授权状态矛盾修正——授权后显示「CLI · 工具经 MCP 桥」
- **桥会话**：隔离假宿不再复制 CLI 历史日志（防体积膨胀与隐私泄漏）
- **设置**：对话框打开期间的校验提示不再被遮罩盖住
- **Agent 面板**：桥警示条随回合结局收敛——被纠正续跑救回的成功回合不再挂着「离开写作工具族」警示
- **版本管理**：并发提交串行化保护——多任务同时提交版本不再互相孤儿化
- **用量面板**：保留窗不足一个月时，月度累计如实标注「仅覆盖近 N 天」

### 已知限制 / Known Issues

- 后台子代理、在线导入、月度预算已过全量自动化测试，完整真机验收进行中；遇到问题请提 issue

---

This release rounds multi-agent support into a mainline of Closure: the AI in your conversation can now hand tasks to background sub-agents running in parallel — the main dialog never blocks, and you can watch or stop them anytime. Alongside it, the materials library gains online import (wiki entries, critique articles), the usage ledger now meters every call type and adds a monthly budget, and the model gateway gains circuit-breaker protection and assignment presets.

### New Features

- **Agent panel**: Background sub-agents — dispatch research or long-running tasks to background sub-agents from the conversation (up to 3 per project) without interrupting the dialog; the "Background Tasks" bar shows live status and elapsed time, with cancel and a read-only drill-in view of the sub-agent's full session
- **Agent panel**: Three delivery channels for sub-agent results — toast notification, auto-wake the dialog to report, or silent ledger, chosen at dispatch time; unfinished tasks are honestly marked "interrupted" after an app restart
- **Materials library**: Online import — paste a URL or search by keyword (wiki entries such as Moegirl, critique articles); body text is extracted automatically, provenance pre-filled by source tier (community / original / criticism), and re-importing the same link is idempotent
- **Craft cards**: Teaching source badges — distilled teachings are badged on the human-review page as coming from a community wiki, the original work, or criticism
- **Usage panel**: Full-call-surface metering — embedding / rerank / image-generation calls are now metered and broken down by task label (KB retrieval, indexing, image gen, etc.), with image rows showing counts; Antigravity CLI retries and degradations are metered per attempt, neither missed nor double-counted
- **Usage panel**: Monthly budget — set soft/hard caps (CNY); the panel shows monthly progress with status colors and one-time over-line reminders; new calls are blocked and honestly metered once the hard cap is hit
- **Model config**: Task-model presets — save / switch / delete whole model assignment sets in one click; the current state shows the preset name or "Custom"
- **Model gateway**: Circuit breaker — a model failing repeatedly within a short window enters an automatic cooldown and gets skipped, so fallback chains stop hammering a dead endpoint; a probe restores it after cooldown
- **Antigravity CLI**: Bridge-lane tool parity — bridge sessions can call Closure's local writing tools (file reading, search, chapter writing, etc.), with tool failures reported faithfully

### Fixed

- **Agent panel**: CLI model badge vs. bridge authorization contradiction fixed — shows "CLI · tools via MCP bridge" once authorized
- **Bridge sessions**: The isolated fake home no longer copies CLI history logs (size bloat and privacy)
- **Settings**: Validation toasts are no longer hidden behind the dialog overlay
- **Agent panel**: Bridge warning strips now settle with the turn's outcome — a successful turn rescued by correction no longer keeps a "left the writing toolset" warning
- **Versioning**: Concurrent commits are serialized — simultaneous version commits no longer orphan each other
- **Usage panel**: When the retention window is shorter than a month, the monthly total honestly notes "covers only the last N days"

### Known Issues

- Background sub-agents, online import, and the monthly budget have passed the full automated test suite; complete real-machine verification is in progress — please file issues if you hit anything.

## [0.3.2] — 2026-09-19

本版是 dogfood 第四轮的修复批：把 Antigravity CLI 接入从「能接上」推到「能稳定用」——补上项目内检索/列目录的正路、把调用内置工具被拒导致的空回合改造成可观测可救援，并修掉一批会静默失败或给出错误归因的地方。

### 新功能 / New Features

- **模型配置**：Antigravity CLI 密钥状态探测——启动自动连通性检查 + 手动「测试连接」，凭据失效时状态行常驻并有提示
- **模型配置**：Antigravity CLI 支持自定义 agy 可执行路径（留空自动探测默认安装位置）
- **Agent 页**：Antigravity CLI 模型带形态标识（`CLI · 无工具调用`）
- **Antigravity CLI**：补入项目内检索与列目录——模型现在能直接回答「项目里哪里有 X」「这个目录下有什么」，不再绕道调用会被拒的内置工具
- **Antigravity CLI**：模型离开写作工具族时给出可见提示（含调用的是哪个工具）；这类调用导致空回合时，系统注入纠正并续跑，把该轮救回
- **设置**：Closure 文本 Agent 卡片——纯文本调用挂载写作人设 agent，可开可关，带文件状态与启动对账
- **诊断**：Antigravity CLI 日志观测——会话的 agent 加载状态写入应用日志

### 修复 / Fixed

- **知识库**：向量索引维度漂移自愈——换嵌入模型后不再常驻「向量检索降级中」
- **蒸馏**：中断残留的「运行中」台账启动自动对账——状态条不再永挂
- **Antigravity CLI**：认证失效不再以「空响应」收场，改为可读错误 + 终端重新登录指引
- **Antigravity CLI**：修复调用内置工具被拒时的错误归因——不再把拒绝原因说错
- **Antigravity CLI**：修复一处导致整条通道在生产不可用的路径校验缺陷
- **Antigravity CLI**：修复授权被拒时的错误归因——不再把授权问题误报成「工具被拒」
- **文件工具**：读取越界不再静默返回空内容，改为带总行数与回退上界的提示；新增翻页续读信号（并送进模型可见面）
- **文件工具**：列目录/检索的路径校验强度对齐——项目内符号链接不再把项目外内容带出来
- **模型配置**：参数越界被拒时的提示改为可见（原先渲染在视口外，用户只见「点了没反应」）
- **设置**：Antigravity CLI 会话占用时的关闭提示改为如实说明释放条件
- **品牌**：运行时兜底提示词的人设由 Orison 更正为 Closure（可露希尔）

### 已知限制 / Known Issues

- **Antigravity CLI 目前无法派发写作链与规划员**：它只能调用受控的工具子集，「写章链」与规划员派发等工具对它不可达。表现为——让对话模型「写第一章」时，它会把正文直接写在对话里，而**不会触发写章链**（写作页时间线不会亮）。该能力正在开发，下一版补。
- Antigravity CLI 下模型仍可能尝试调用 agy 内置工具，这类调用会被无头权限拒绝；系统会注入纠正并重试一次，但仍可能失败。


## [0.3.1] — 2026-09-19

多系统支持整条线：三平台从「能打包」升级为「能运行」——CI 全链机械验证 + 启动冒烟，随批修复一批跨平台缺陷。

### 新增 · Added

- **磁盘命名安全单源**：Windows 保留名 / 非法字符 / 结尾点空格 / 控制字符 / 长度帽统一防护——项目与文件树手建名拒绝式校验（明确中文报错），章节文件名、导出、图片、材料派生名自动净化
- **CI 启动冒烟**：三平台各拉起应用主进程到就绪即退（Linux 经虚拟显示），原生模块 ABI 与启动路径回归每次推送即证
- **分发扩面**：macOS 补 zip（arm64 + x64）、Windows 与 Linux 补 arm64 安装包；Linux 发现 agy 命令时自动枚举常见安装路径（图形会话 PATH 受限场景），Windows 下 npm shim 形态给出专用引导

### 变更 · Changed

- Linux 文件监听原生化：递归监听自 Node 19.1 起三平台同一路径，外部改动自动刷新不再降级为手动刷新
- 主目录解析单源统一；agent 文件读取统一编码与行尾归一——GBK 中文文件与 CRLF 文件不再乱码或把回车符带进生成链路

### 修复 · Fixed

- 「移动文件」在 macOS / Linux 上目标已存在会被静默覆盖（丢数据）——现在显式拒绝
- macOS（默认文件系统大小写不敏感）下改名与提及台账的目录判定同类误判
- 休眠的 MCP 客户端补齐子进程错误处理（启用后不再可能崩主进程）
- agy 会话临时目录清扫加固，长活跃会话不再可能被误删

### 已知限制

- macOS 包未签名：首启需右键打开或 `xattr -cr` 绕过 Gatekeeper；应用内自动更新在签名落地前不可用
- arm64 产物（Windows / macOS / Linux）为机械验证级（CI 全链 + 启动冒烟实证，未真机实测）

## [0.3.0] — 2026-09-18

写作页全面改版，模型接入扩展到 Antigravity CLI，补齐用量观测与自动回退。

### 新增 · Added

- **写作页全面改版**：写章全程时间线（思考 / 调查 / 工具 / 正文流逐段可见），规划与终稿审批就地处理，终稿可直接手改、选中文字让 AI 精修
- **Antigravity CLI 接入**：经 Google 官方 agy CLI 直连调用 Gemini 系列模型（不经第三方反代中转）；配合工具桥，对话模型在一次性授权后可调用 Closure 的写作工具（写章、查设定、资料检索）
- **模型自动回退链**：任务档位可配回退模型，主力失败（配额 / 认证 / 超时 / 网关）自动切换并在对话中提示，消息带「回退自」标记
- **用量面板**：设置内「用量」页——本机调用计量，按模型 / 按任务档位分解，估算费用、失败与首字延迟，记录按保留窗自动清理
- **HTTP provider 参数面**：自定义请求头（网关鉴权 / 自建路由）、模型默认参数与额外请求体字段

### 变更 · Changed

- 写章链路重排：规划先行审核、多环收敛、异构审核槽位，产出快照以事件全程可观测
- 对话链路接入前缀缓存，长对话重复上下文不再全价重算

### 修复 · Fixed

- 拆书引擎韧性批（43 万字真书实测后集中修复）：长输出截断自动升帽重试、失败任务可重跑、派生 .md 章标记保全、重新摄取不再显示 0 章假态

## [0.2.0] — 2026-09-06

拆书引擎整条线上线：把读过的作品导入、拆解成可复用的写作知识。

### 新增 · Added

- **材料库**：批量导入 txt / docx / pdf / epub / srt / ass / vtt 等常见格式，自动识别章节结构、建立全文索引，带质量标记与出处信息
- **拆书引擎**：按档位与维度跑拆解——事实设定 / 读法 / 章评细批 / 风格特征逐层产出，关键节点人工把关；风格分析导出风格卡
- **经验蒸馏**：写作经验切条提炼，人审后沉淀为手艺页手艺卡
- **对话框附件**：文档自动解析为参考资料，图片交视觉模型识别（进度实时可见）

## [0.1.1] — 2026-08-30

### 新增 · Added

- **世界状态面板**：以世界事件为主线的读面，总览 / 时点 / 主体三级缩放，写章推进实时刷新
- **设定页**：八类资产卡可视化浏览与全字段编辑，设定文档聚合入口

### 修复 · Fixed

- 写章链首章冷启动死锁与假中断修复（章目录派生、done 事件在途守卫）
- preload sandbox 崩溃修复（此前导致全 app IPC 静默失效）

## [0.1.0] — 2026-08-28

Closure 首个公开发布。以 [OrisonSpace](https://github.com/LumenStorm/OrisonSpace)（Apache-2.0）为代码基底，叠加叙事操作系统层。

### 新增 · Added — 叙事层

- **多线叙事结构**：场景图统一管理故事骨架，多线并行推进、互相咬合
- **设定层**：资产卡、题材契约（GenreContract）、创作决策记录（StoryDecision）
- **结构工作台**：因果骨架 + 编排工作台两区联动结构页，同构锁步跨区高亮，章节轴按卷分带、小地图长篇导航
- **生成质量链**：写手两阶段成稿（自查缺口 → 调查清单 → 资料核实 → 动笔），上下文降级梯
- **情绪闭环**：每场戏先定目标情绪，写完自动检查落地，未落地打回修
- **信息差操控**：角色所知 / 读者所知分开记账，审核发现「说了不该知道的」「该揭的忘揭」
- **世界事件系统**：每章自动提取五类变化（物理/认知/情绪/关系/势力），事实真相与读者所知双层世界状态
- **修订保义**：AI 改动词级对比展示，改了什么、有没有偏原义一眼可验
- **百万字长程供给**：章摘要 checkpoint、完整性校验、提及台账
- **涟漪传播**：改设定沿叙事依赖图正向追查下游受影响章节
- **去 AI 味引擎**：内嵌 [llmlint](https://github.com/notnotype/llmlint) 静态引擎（数百条规则本地扫描）+ Lint 面板与修订闭环
- **双层审核漏斗**：L1 纯代码规则免费放行干净稿，L2 模型六组维度细审（每条意见必须附原文引证）
- **任务型模型路由与思考控制**：规划/正文/审核/研究等环节分别指定模型档位与推理力度
- **风格卡**：贴一段心仪小说，子代理分析成风格卡供写手/精修/规划参考
- **联网研究**：Tavily / Bocha / AnySearch 多供应商可配，资料员检索、导演核实、矛盾打回

### 变更 · Changed

- Agent Skill 改为 OpenCode 风格按需加载：`skill` tool 只加载 `SKILL.md` 内容和资源清单，不再将任意 `SKILL.md` 编译执行为 workflow DAG；后端强制执行 session mode 与 skill `allowed-tools` 权限
- 打包资源接线修复：craft KB 种子与 agent 契约 prompts 改走 `extraResources`（asar 外），打包版不再读空

### 继承 · Inherited

以下能力继承自 OrisonSpace 基座，详见上游：本地优先项目文件模型、isomorphic-git 版本时间线、IDE 式编辑器（分屏/Minimap/多标签/命令面板）、图片生成与编辑、任意 OpenAI 兼容端点接入（密钥本地加密）。

### 已知问题 · Known Issues

项目处于**早期开发阶段（Alpha）**：界面与功能可能变化，可能遇到各种 BUG。欢迎[提 Issue](https://github.com/AoharuCat/Closure/issues)（附复现步骤与应用内「复制诊断」输出）。macOS / Linux 产物继承自上游架构，尚未充分实测。
