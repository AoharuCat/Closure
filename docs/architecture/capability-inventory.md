# Closure 全栈能力总账与 UI 缺口雷达（规划防遗忘单源 · `<= 260L`）

> **审计基准**：`Closure`（`dev`，2026-12-26 实码盘点）— 40 个前端 feature 目录、15 个设置分页、10 份 IPC Manifest（**648 条目 / 643 唯一通道 / 25 Preload 顶级命名空间**，3 条 `local`）、16 个惰性 `MainFeatureModule`、单库 `workspace.sqlite`（69 项目表 + 19 全局表）、Rust `@closure/native-core`（7 模块 / 31 `#[napi]`）。
>
> **状态图例**：`直达`（一级或常驻入口）· `深埋`（≥2–3 层折叠或孤岛菜单）· `半接`（仅暴露部分字段或只读）· `无UI`（后端/契约/AI 工具已实现但界面零入口）· `重复`（多处分散/重名入口）。
>
> **文档分工**：本文件仅记录**客观已实现代码能力与 UI 接入态**；改码连带防漏见 [architecture-map.md](architecture-map.md)，内部不变量见 `modules/01..06-*.md`，工程护栏见 [code-standards.md](code-standards.md)。
>
> **路径前缀图例**：`P=` `packages/shared-contracts/src/` · `N=` `packages/native-core/src/` · `SC=` `packages/shell-core/src/` · `SE=` `packages/storage-engine/src/` · `PR=` `packages/pi-runtime-host/src/` · `MR=` `packages/media-research/src/` · `CD=` `packages/creative-domains/src/` · `A=` `apps/desktop/agent/` · `S=` `apps/desktop/client/shell/main/` · `U=` `apps/desktop/client/ui/src/`

---

## 1. 全项目 8 大能力域全景台账

### 1.1 外壳、共享契约、IPC 注册表与 Rust 内核底座

| 能力 | 真源 / 模块锚点 | UI 态 | 入口 / 说明 |
|---|---|---|---|
| 书架、顶栏、命令面板、状态栏与 IF 分支徽章 | `U/features/{top-bar,side-nav,status-bar,command-palette}/` | `直达` | 首屏/常驻顶栏/`Ctrl+K`/`Ctrl+P`/底栏 |
| 多格式导出、通知观测中心、导览与 `00000` 沙盒 | `MR/fs/manuscriptExport*.ts` · `S/observability/*` · `U/features/onboarding/` | `直达` | 顶栏文件/铃铛/帮助；导览跨页重复 |
| 文件标签与水平/垂直/大纲分屏编辑器 | `U/features/editor/{FileTabBar,FileEditor,SplitFileEditor}.tsx` | `直达` | 左侧文件树 / 顶栏视图分屏 |
| 安全删除引用扫描、回收站还原与章节回滚 | `S/ipc/safeDeleteCoordinator.ts` · `U/features/safe-delete/TrashRestoreDrawer.tsx` | `深埋` | 删项自动弹窗；还原仅在总览「最近动态」右上角 |
| 10 份域级 IPC Manifest + Codegen + 16 懒模块 | `P/ipc/manifests/*.manifest.ts` · `S/bootstrap/{mainFeatureModules,lazyFeatureRegistry}.ts` | `直达` | 643 唯一通道，`rawGuardedIpcCount === 0`；缺口由脚本扫描 |
| Rust `@closure/native-core` 7 模块热核 | `N/{fs_ops,merge,plagiarism,radar,stylometrics,utf16,vector_ops}.rs` | `直达` | 底座透明（检索/哈希/三路合并/反抄袭/复读雷达/向量 RRF） |
| `script` / `storyboard` / `video` 媒体剧本 Schema | `P/contracts/project.ts` | `无UI` | 历史预留结构，当前未启用业务 UI |

### 1.2 立项、大纲、故事结构画布与叙事时间轴

| 能力 | 真源 / 模块锚点 | UI 态 | 入口 / 说明 |
|---|---|---|---|
| 总览封面、进度、25 流派节奏标尺与工作方式 5 轴 | `P/contracts/creativeFields/plotRulerPresets*.ts` · `U/features/overview/` | `直达` | 左栏 → 总览 |
| 立项定位盘、构思哲学、原始口语分诊与六大防写崩护栏 | `P/contracts/screenwritingBlueprint.ts` · `U/features/overview/` | `深埋` | 总览 2–3 层嵌套折叠（五轴词库/单卡护栏二次折叠） |
| `AuthorTasteProfile` 作者底味（执念/结构化雷区） | `P/contracts/author-taste.ts` · `U/features/overview/AuthorTasteProfileCard.tsx` | `半接` | 总览 2 层折叠；缺 `obsessions`/`structuredTaboos` 子字段 |
| `creative_brief.commitments` & `commitment_revisions` | `P/contracts/creativeFields/creativeBriefAndWorld.ts` | `半接` | 承诺可编；修订账本 `commitment_revisions` `无UI` |
| `world_setting.society_and_ecology`（政体/阶层/职业/货币） | `P/contracts/creativeFields/creativeBriefAndWorld.ts` | `无UI` | 总览与设定页均未渲染 |
| 卷/单元/分集沙盘与鸟瞰网格 + 写前就绪阀门 | `P/contracts/{creativeFields/outline*,pre-write-valve*}.ts` · `U/features/outline/` | `直达` | 左栏 → 大纲（沙盘/网格 + 三层右检视抽屉） |
| 结构画布（按章/故事时间/伏笔三透镜）+ 编剧蓝图抽屉 | `P/contracts/creativeFields/sceneGraph.ts` · `U/features/structure/` | `直达` | 左栏 → 结构（高阶编剧组在详情第 2 Tab 内折叠） |
| `relationAdvanceCap` 场景关系推进上限（4 档硬红线） | `P/contracts/screenwritingRelationCap.ts` | `无UI` | 写章双审硬红线，`ui/src/` 零引用 |
| 叙事时间轴 `narrativeTime` / 历法 / 漂移检测 | `P/contracts/narrative-time/*` · `S/narrativeTime/scenePlanService.ts` | `直达` | 结构页「按故事时间」Tab |
| `info_release_map` 信息释放计划（6 模式+操控细节） | `P/contracts/creativeFields/curvesAndInfoRelease.ts` · `S/ipc/toolHandlers/infoReleaseHandlers.ts` | `半接` | 大纲分集仅改 `mode`+`notes`；缺 `reveal`/`withhold`/讽刺/禁用 CRUD |
| `pacing_curve` 节奏曲线 & `emotion_curve` 情绪曲线 | `P/contracts/creativeFields/curvesAndInfoRelease.ts` · `U/features/structure/` | `半接` | 叠层只读，仅 `AuthorPulseControl` 可写作者脉搏 |
| `novel.story_decisions` 创作决策 ADR 工作台 | `P/contracts/story-decision.ts` · `S/ipc/toolHandlers/storyDecisionHandlers.ts` | `无UI` | 状态机完备且阻断写前阀门，仅零星只读片断 |

### 1.3 设定集、人物生态、伏笔、自定义世界表与空间图册

| 能力 | 真源 / 模块锚点 | UI 态 | 入口 / 说明 |
|---|---|---|---|
| 8 类设定卡、S/A/B/C 梯级、自定义模板与全书安全重命名 | `P/contracts/{creativeFields/assetCard*,card-schema}.ts` · `U/features/setting/` | `直达` | 左栏 → 设定（卡内关系区仅只读投影） |
| `activationGates` & `activationCondition`（纯 AST 门控） | `P/contracts/setting-gate-rules.ts` | `无UI` | 已入写章链与前缀编译，设定卡表单零入口 |
| `settings/*.md` 散文设定 & 段级盲引用锁辅助 | `P/contracts/{setting-md-section-lock,setting-md-surgical-guard}.ts` · `SE/db/settingMd*.ts` | `半接` | 文件编辑直达；缺 `<!-- LOCKED -->` 插锁与高亮辅助 |
| 成长曲线 `growth_curve` & 人物管道雷达 | `P/contracts/{creativeFields/curvesAndInfoRelease,character-pipeline-radar}.ts` | `深埋` | 仅 S/A 级角色卡底部可见，缺跨角色总览 |
| `arc_registry` 弧节拍账本 | `P/contracts/arc-registry.ts` | `半接` | 仅人物管道雷达只读聚合，缺增删改 UI |
| 人物关系双轨认知图谱（作者/实态+暗流/观察者） | `CD/characterGraph/*` · `S/characterGraph/*` · `U/features/characterGraph/` | `直达` | 左栏 → 人物关系 |
| 伏笔承诺账本 `promise_registry` 与悬念甘特图 | `P/contracts/creativeFields/promise*.ts` · `SE/foreshadow/foreshadowLedgerService.ts` | `重复` | 跨结构页/写作底条/✦ 甘特图/参考抽屉 5 处分散 |
| 自定义世界系统表 & `columnsShorthand` 速写建表 | `P/contracts/world-custom-tables{,-shorthand}.ts` · `SE/db/worldCustomTablesRepository.ts` | `半接` | 宽屏+窄栏重复入口；6 原语速写建表/导入 `无UI` |
| 空间地图引擎 `SpatialAtlas`（多层/行程/时态/导出） | `P/atlas/*` · `CD/atlas/*` · `S/atlas/*` | `直达` | 左栏 → 世界图册（限定审阅与暗流叠层只读） |
| 空间地图冲突收件箱、`sceneReadback` 与 `executeStoryRedo` | `P/ipc/manifests/atlasAndCharacterGraph.manifest.ts` | `无UI` | IPC 已注册并封于 `atlasWorkspaceApi`，无组件挂载 |

### 1.4 AI 工作台、技能体系、`DeepInquiry` 与 `Workbench`

| 能力 | 真源 / 模块锚点 | UI 态 | 入口 / 说明 |
|---|---|---|---|
| Leader 总控、30 L1（含 6 统一门面）+ ~98 L2 渐进披露 | `A/src/tool/{progressiveDisclosure,unified-retrieval,builtin}.ts` | `直达` | 右侧常驻 AI 工作台（`Ctrl+Shift+A`） |
| 19 套内置技能 + `/learn` 结晶 + Hermes 5 类守卫 | `apps/desktop/client/shell/resources/skills/*` · `A/src/skill/*` | `直达` | 对话 `/` 补全 + 手艺工坊 |
| LCM v2 压缩、阶梯滑窗与 `···` 更多工具菜单 | `PR/runtime/lcm/*` · `A/src/context/steppedSlidingWindow.ts` | `深埋` | 压缩/检视器/本地记忆/抽卡埋在工作台 `···` |
| `DeepInquiry` 递归 DAG、共读与影子 Git 三路合并 | `CD/runtime/deepInquiry/*` · `S/runtime/deepInquiry/*` · `P/utils/charThreeWayMerge.ts` | `直达` | AI 工作台 → 深度创作 Tab |
| `Workbench` 五态权限、草稿对比与运行中插话 | `PR/runtime/piDurable/workbench*.ts` · `S/ipc/workbenchIpc.ts` | `直达` | AI 工作台常驻 |
| `CardBoard` 并行子卡看板 & `PlotCouncil` 多模型议会 | `A/src/tool/{card-board-tools,dispatch-council}.ts` | `无UI` | 仅对话内 AI 触发（无手动触发面板） |
| `CodeMode` 沙盒脚本执行宿主（13 文件） | `PR/runtime/codeMode/*` | `无UI` | 仅拆书槽位极少数引用，无直接操作面 |

### 1.5 写章主干、审稿、宏审、`WorldSim v2` 与写后同步

| 能力 | 真源 / 模块锚点 | UI 态 | 入口 / 说明 |
|---|---|---|---|
| 单主干 9 节点写章链 + Tier 0/1/2 自主分场门 | `A/src/nodes/{chapter-chain,compactChapterChain}.ts` · `A/prompts/*.yaml` | `直达` | 左栏 → 写作（稿件/运行双视图） |
| `postWriteMode` 写后双轨（`full_5axis` / `compact_budgeted`） | `A/src/nodes/postWriteCompactPipeline.ts` | `无UI` | 仅靠环境变量/参数切换，无设置开关 |
| 方案 B 并行双独立审稿 + 零工具裁决 + E9 重审 | `A/src/nodes/{multi-review-node,screenwritingProseAuditor,standaloneChapterReview}.ts` | `直达` | 写作右抽屉「审稿」Tab（`Alt+R`） |
| `RevisionIntent.revisionScope: 'whole_chapter_reshape'` | `P/contracts/revision-intent.ts` · `A/src/nodes/revision-optimizer-node.ts` | `无UI` | 改稿 UI 无法显式切换「局部微创 vs 整章重塑」 |
| RFC v6 描绘曝光台账 & 短程因果护栏 | `SE/db/depictionExposureRepository.ts` · `A/src/nodes/shortHorizonCausalGuard.ts` | `无UI` | 后台静默运行，仅宏审脉冲卡提及 1 处 |
| L5 无头三层级宏审 `MacroReviewEngine` | `CD/macroReview/*` · `SE/db/macroReviewRepository.ts` · `S/ipc/macroReviewIpc.ts` | `深埋` | 仅写作页 `✦ 共创工具`，总览/大纲/结构无入口 |
| `WorldSim v2` 活态世界暗流时钟（7 表） | `A/src/worldSim/*` · `S/ipc/worldSimV2Ipc.ts` | `直达` | 左栏 → 世界状态「暗流」Tab + 角色卡 |
| 批量连写控制台（`start_batch`/`set_participation_gear`） | `A/src/tool/batch-*.ts` · `A/src/nodes/episode-batch-reviewer-node.ts` | `无UI` | 仅对话内 AI 触发，无手动控制台/参与档位 |
| 五轴来源同步与聚焦增量修补 `FocusedStateRepairEngine` | `P/contracts/focused-state-repair.ts` · `S/runtime/sourceUpdates/focusedStateRepair*.ts` | `深埋` | 写作左栏「单章源头 / 批量同步」内部 |
| 认知优先级门控 / 谣言冲突 / 过期认知差 / 失真认知向量 | `P/contracts/{epistemic-gating,epistemic-partition}.ts` · `SE/db/epistemicDistortedVectorIndex.ts` | `无UI` | `WorldStatePanel` 未展示可信度分级与谣言冲突 |
| 单章 POV 审计 & 旧 `VolumeRetrospective` 孤儿通道 | `S/ipc/cocreationKernelIpc.ts` · `S/foreshadow/volumeRetrospectiveEngine.ts` | `无UI` | 已封装于 `cocreationKernel.ts`，零 UI 挂载（旧卷复盘已被宏审吸收） |

### 1.6 协创、文风规则、`Hindsight` 与技艺/拆书

| 能力 | 真源 / 模块锚点 | UI 态 | 入口 / 说明 |
|---|---|---|---|
| 行内 AI 协创（Hook #1 + 5 模式 + 悬停人名浮卡） | `U/features/editor/{TiptapEditor.tsx,inlineAiEdit.ts}` | `直达` | 写作稿件选区浮栏 / 下一拍按钮 |
| 抽卡竞技场 / 6 槽 `Draft Swipes` / 章节溯源锁 | `A/src/runtime/drawVariants.ts` · `SE/fs/chapterSwipesStore.ts` · `S/ipc/chapterProvenanceIpc.ts` | `重复` | Swipes/锁直达；抽卡跨写作 `✦`/工作台 `···`/拆书 3 处 |
| 60 张白盒风格卡、范段库、试跑预览与 `Audit-Rescue` | `A/src/writing-rules/*` · `S/ipc/{writingRulesDryRun,styleExemplar}Ipc.ts` | `直达` | 左栏 → 文风规则（6 Tab + 试跑抽屉） |
| `Hindsight v2` 双库自演化记忆（项目+跨书 8 表） | `SE/runtime/hindsight/*` · `S/ipc/hindsightMemoryIpc.ts` | `直达` | 文风规则「记忆自进化」Tab + 对话回执胶囊 |
| L1 静态去八股、跨章复读词雷达与 5 章文笔漂移账本 | `A/src/lint/*` · `U/features/bottom-panel/LintPanel.tsx` | `深埋` | 复读雷达藏在 `Ctrl+J` 审校切换；漂移账本 `无UI` |
| 39 篇 × 10 语 `craft-kb`、拆书 P1–P6 与 `craft-distill` | `apps/desktop/client/shell/resources/craft-kb/` · `CD/decon/*` · `S/decon/*` | `重复` | 首页一级直达，进项目后折叠进 `左栏 → 更多工具 (5)` |

### 1.7 酒馆兼容、视觉工坊、多模态研究、云同步与备份

| 能力 | 真源 / 模块锚点 | UI 态 | 入口 / 说明 |
|---|---|---|---|
| 酒馆兼容内核 `tavern-compat` v3（37 组件） | `CD/runtime/tavernCompat/*` · `S/ipc/tavernCompatIpc.ts` | `深埋` | 埋 4–5 层：`设置 → 模型分工 → 酒馆子Tab → 卡 → 4Tab 弹窗` |
| `Visual Studio 2.0.10`（NovelAI/导演板/风格包/素材聚类） | `packages/novelai-core/*` · `MR/imageStudio/*` · `S/ipc/{imageStudio,visualDirector}Ipc.ts` | `直达` | `左栏 → 更多工具 → 视觉工坊/素材库`；词典设置内套 5 子 Tab |
| 联网研究 Boost、Playwright/CDP 浏览器与 MinerU 解析 | `MR/research/{*,browser/*,contentExtractors/*}` · `S/ipc/browserResearchIpc.ts` | `深埋` | 材料页/设置可配；外部 MCP 发现藏设置最底端 |
| `media_transcribe` / `video_fetch_evidence`（Whisper/ASR） | `MR/research/media/*` | `无UI` | 仅后台工具引用，材料页无直接触发按钮 |
| S3 + 纯 JS `isomorphic-git` 双后端云同步（20+ 文件） | `CD/cloudSync/*` · `S/cloudSync/*` · `S/ipc/cloudSyncIpc.ts` | `直达` | 设置 → 云同步 + 时间线仓库覆盖 + 冲突抽屉 |

### 1.8 存储引擎、本地 AI、安全双轨与全球 10 语

| 能力 | 真源 / 模块锚点 | UI 态 | 入口 / 说明 |
|---|---|---|---|
| 单库 `workspace.sqlite`（69+19 表）、`sqlite-vec`、FTS5、SDK-NWM | `SE/db/{projectDatabase,projectScopedTables,sqliteVecVectorStore}.ts` · `SE/graphRag/*` | `直达` | 底座透明，设置 → 知识库索引看状态 |
| 本地 AI 三件套（Embedding / GTE Reranker / Llama 决策） | `PR/model/{localEmbedding,localReranker,localLlama}/*` | `直达` | 设置 → 模型配置 → 本地引擎 Tab |
| 多协议模型路由、用量账本、诊断报告与 `RuntimeIncident` | `packages/model-protocols/*` · `S/observability/*` · `SE/db/llmUsageLedgerRepository.ts` | `直达` | 设置 → 模型/用量/隐私 + 对话故障卡 |
| `StrictSecretVault`、SSRF、`00000` 沙盒与全书三模式尺度 | `SC/{security/*,net/*,core/ratingTrackPolicy.ts}` | `重复` | 底座透明；全书三模式尺度跨总览/文风/分工/视觉 4 处 |
| 全球 10 语 LTR 引擎（16 域 YAML + 390 篇 `craft-kb`） | `U/shared/i18n/{domains,locales,useI18n}.ts` | `直达` | 设置 → 外观 |

---

## 2. 缺口雷达汇总（规划前必扫）

### A. 完全无 UI 入口（14 类）

| # | 能力 | 真源锚点 | 备注 / 状态 |
|---|---|---|---|
| 1 | `relationAdvanceCap`（4 档关系推进上限） | `P/contracts/screenwritingRelationCap.ts` | 写章双审硬红线，`ui/src/` 零引用 |
| 2 | `novel.story_decisions` 创作决策 ADR 工作台 | `P/contracts/story-decision.ts` | 阻断写前阀门，缺列表/拍板/取代/放弃 UI |
| 3 | `creative_brief.commitment_revisions` 承诺修订账本 | `P/contracts/author-taste.ts` | 无法查看或新增全书承诺变更史 |
| 4 | `world_setting.society_and_ecology` 社会生态字段 | `P/contracts/creativeFields/creativeBriefAndWorld.ts` | 总览与设定页均未渲染 |
| 5 | `activationGates` / `activationCondition`（纯 AST 门控） | `P/contracts/setting-gate-rules.ts` | 设定卡表单无配置入口 |
| 6 | `postWriteMode` 写后双轨开关 | `A/src/nodes/postWriteCompactPipeline.ts` | 仅环境变量/参数切换 |
| 7 | `RevisionIntent.revisionScope: 'whole_chapter_reshape'` | `P/contracts/revision-intent.ts` | 改稿 UI 缺微创/整章重塑切换 |
| 8 | 角色认知优先级门控 / 谣言冲突 / 过期认知差 / 失真向量 | `P/contracts/{epistemic-gating,epistemic-partition}.ts` | `WorldStatePanel` 未展示 |
| 9 | 5 章漂移账本 / RFC v6 描绘曝光 / 短程因果护栏 | `A/src/lint/` · `SE/db/depictionExposureRepository.ts` | 无独立趋势/重置查看面 |
| 10 | 批量连写控制台 & 多模型议会手动面板 | `A/src/tool/{batch-*,dispatch-council,card-board-tools}.ts` | 仅对话内由 AI 触发 |
| 11 | `settings/*.md` 段级盲引用锁编辑辅助 | `P/contracts/setting-md-section-lock.ts` | 编辑器缺一键插锁与高亮 |
| 12 | `CodeMode` 沙盒宿主 & Whisper/ASR 音视频取证 | `PR/runtime/codeMode/` · `MR/research/media/` | 材料页无直接触发入口 |
| 13 | 12 零调用 IPC + `shared/api/` 未挂载通道（见 §3 扫描脚本） | `P/ipc/manifests/*.manifest.ts` | 含 `atlas:sync-conflicts-*`/`scene-readback`/`execute-story-redo`、`cocreation:chapter-pov-audit`、旧卷复盘孤儿通道、`agent:{list,restore}-continuations`/`execute-skill`、`workbench:request-execution`、`log:open-dir` 等 |
| 14 | `script` / `storyboard` / `video` 媒体剧本 Schema | `P/contracts/project.ts` | 历史预留未启用 |

### B. 半接线 / 仅只读 / 关键字段缺失（5 类）

| # | 能力 | 现状 | 缺失部分 |
|---|---|---|---|
| 1 | `info_release_map` 信息释放计划 | 大纲分集仅改 `directive.mode`（6 模式）与 `notes` | 缺 `reveal[]`/`withhold[]`/`dramaticIrony[]`/`directive.actions[]`/`forbiddenMoves[]`/`target` 与多条目 CRUD |
| 2 | `pacing_curve` & `emotion_curve` | 结构页叠层纯只读，仅 `AuthorPulseControl` 可写脉搏 | 缺节奏目标/风险、情绪承诺/宣泄点/角色 VAD 表单编辑 |
| 3 | `arc_registry` 弧节拍账本 | 人物管道雷达只读聚合 | 缺节拍列表与增删改 UI |
| 4 | `AuthorTasteProfile` 作者底味 | 总览折叠卡编辑基础项 | 缺 `obsessions` 的 `kind`/`ratingScope`/`targetEntityIds`/`anchorKeywords`/`staticProbeRelaxHints` 与 `structuredTaboos` 子字段 |
| 5 | 自定义世界表 `columnsShorthand` | 已有宽屏表格编辑 | 6 原语速写建表/导入未接 UI |

### C. UI 已建但埋太深 / 重复 / 易误判只读（9 项）

1. **酒馆兼容工作台（37 组件）**：埋 4–5 层（`设置 → 模型分工 → 酒馆子 Tab → 配置卡 → 4 Tab 弹窗`）。
2. **总览页 2–3 层嵌套折叠**：立项盘（内五轴词库）、构思哲学（内原始口语分诊 + 作者底味）、六大防写崩护栏（单卡二次折叠）。
3. **回收站还原与章节回滚**：孤立挂在 `总览 → 底部「最近动态」右上角`，写作/设定/文件树/顶栏无入口。
4. **写作 `✦ 共创工具` 6 合 1 + 重名分散**：`长篇宏审` 仅此 1 处；抽卡跨 3 处；改稿文风学习 2 处；上下文透视/记忆召回与工作台 `···` 重名。
5. **全书三模式尺度（公开/双轨/原生 R18）**：跨总览/文风规则/模型分工/视觉工坊 4 处分散。
6. **伏笔 & 系统表多头分散**：伏笔散落 5 处；系统表分居左栏世界态与设定页。
7. **材料 / 拆书 / 手艺**：首页一级直达，进项目后全被折叠进 `左栏 → 更多工具 (5)`。
8. **跨章复读词雷达、外部 MCP 与视觉词典 5 子 Tab**：复读雷达藏在默认关闭的 `Ctrl+J → 审校 → 视图切换`；外部 MCP 在设置最底端。
9. **易误判的部分只读面**：总览文笔标尺摘要、设定卡关系区、写作参考抽屉、图册限定审阅与暗流叠层均为只读。

---

## 3. 轻量维护协议与漂移雷达命令

1. **规划 Step 0 必读**：任何新功能规划、UI 改版或需求讨论前，先扫本文件对应域及 §2「无UI / 半接 / 深埋」条目，优先决定「暴露/复用已有能力 vs 新建能力」。
2. **1 行 Spec-Sync 纪律**：新增/退役能力，或将 `无UI`/`半接` 补齐为 `直达` 时，同波次只增改本表对应 **1 行**，由独立审查核验一致；硬预算 `<= 260L`（`scripts/check-docs-hygiene.mjs` 守卫）。
3. **非阻断 IPC-to-UI 漂移雷达**（`< 2s`，退出码恒 `0`，支持 `--json`；注意 `api-only` 为保守静态分诊清单，含经对象/store 多态传递的封装）：

```bash
node scripts/quality/report-ui-capability-gaps.mjs
```
