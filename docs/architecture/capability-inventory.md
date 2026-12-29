# Closure 全栈能力总账与 UI 缺口雷达（规划防遗忘单源 · `<= 260L`）

> **审计基准**：`Closure`（`dev`，2026-12-26 实码盘点）— 40 个前端 feature 目录、15 个设置分页、10 份 IPC Manifest（**651 条目 / 646 唯一通道 / 25 Preload 顶级命名空间**，3 条 `local`）、16 个惰性 `MainFeatureModule`、单库 `workspace.sqlite`（69 项目表 + 19 全局表）、Rust `@closure/native-core`（7 模块 / 31 `#[napi]`）。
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
| 10 份域级 IPC Manifest + Codegen + 16 懒模块 | `P/ipc/manifests/*.manifest.ts` · `S/bootstrap/{mainFeatureModules,lazyFeatureRegistry}.ts` | `直达` | 646 唯一通道，`rawGuardedIpcCount === 0`；缺口由脚本扫描 |
| 收口同步门禁 Hooks（`pre-commit` / `commit-msg`） | `.githooks/{pre-commit,commit-msg}` · `scripts/quality/check-closeout-sync.mjs` | `直达` | 本地提交自动校验 Spec/总账/记忆同步与格式卫生，`check:standards` 同跑自测 |
| Rust `@closure/native-core` 7 模块热核 | `N/{fs_ops,merge,plagiarism,radar,stylometrics,utf16,vector_ops}.rs` | `直达` | 底座透明（检索/哈希/三路合并/反抄袭/复读雷达/向量 RRF） |
| `script` / `storyboard` / `video` 媒体剧本 Schema | `P/contracts/project.ts` | `无UI` | 历史预留结构，当前未启用业务 UI |

### 1.2 立项、大纲、故事结构画布与叙事时间轴

| 能力 | 真源 / 模块锚点 | UI 态 | 入口 / 说明 |
|---|---|---|---|
| 总览封面、进度、25 流派节奏标尺与工作方式 5 轴 | `P/contracts/creativeFields/plotRulerPresets*.ts` · `U/features/overview/` | `直达` | 左栏 → 总览 |
| 立项定位盘、构思哲学、原始口语分诊与六大防写崩护栏 | `P/contracts/screenwritingBlueprint.ts` · `U/features/overview/` | `深埋` | 总览 2–3 层嵌套折叠（五轴词库/单卡护栏二次折叠） |
| `AuthorTasteProfile` 作者底味（执念/结构化雷区） | `P/contracts/author-taste.ts` · `U/features/overview/AuthorTasteProfileCard.tsx` | `直达` | 总览折叠卡内补齐全部细调字段与双轨隐显 |
| `creative_brief.commitments` & `commitment_revisions` | `P/contracts/creativeFields/creativeBriefAndWorld.ts` · `U/features/overview/CommitmentRevisionsSection.tsx` | `直达` | 承诺可编；修订账本默认折叠直达（含双轨隔离） |
| `world_setting.society_and_ecology`（政体/阶层/职业/货币） | `P/contracts/creativeFields/creativeBriefAndWorld.ts` · `U/features/overview/SocietyEcologySection.tsx` | `直达` | 总览页紧邻流派契约的默认折叠卡 |
| 卷/单元/分集沙盘与鸟瞰网格 + 写前就绪阀门 | `P/contracts/{creativeFields/outline*,pre-write-valve*}.ts` · `U/features/outline/` | `直达` | 左栏 → 大纲（沙盘/网格 + 三层右检视抽屉） |
| 结构画布（按章/故事时间/伏笔三透镜）+ 编剧蓝图抽屉 | `P/contracts/creativeFields/sceneGraph.ts` · `U/features/structure/` | `直达` | 左栏 → 结构（高阶编剧组在详情第 2 Tab 内折叠） |
| `relationAdvanceCap` 场景关系推进上限（4 档硬红线） | `P/contracts/screenwritingRelationCap.ts` · `U/features/structure/` | `直达` | 结构页场次详情「编剧工艺」Tab 补齐 4 档关系推进阀门 |
| 叙事时间轴 `narrativeTime` / 历法 / 漂移检测 | `P/contracts/narrative-time/*` · `S/narrativeTime/scenePlanService.ts` | `直达` | 结构页 Tab 3「故事时序」 |
| `info_release_map` 信息释放计划（6 模式+操控细节） | `P/contracts/creativeFields/curvesAndInfoRelease.ts` · `U/features/structure/tabs/` | `直达` | 结构页 Tab 2「信息差矩阵」直达编辑（大纲保留轻摘要） |
| `pacing_curve` 节奏曲线 & `emotion_curve` 情绪曲线 | `P/contracts/creativeFields/curvesAndInfoRelease.ts` · `U/features/structure/tabs/` | `直达` | 结构页 Tab 2「情绪与节奏」双轨可编波形台 |
| `novel.story_decisions` 创作决策 ADR 工作台 | `P/contracts/story-decision.ts` · `U/features/structure/tabs/` | `直达` | 结构页 Tab 4「伏笔与弧光」支持登记/拍板/作废/关闭 |

### 1.3 设定集、人物生态、伏笔、自定义世界表与空间图册

| 能力 | 真源 / 模块锚点 | UI 态 | 入口 / 说明 |
|---|---|---|---|
| 8 类设定卡、S/A/B/C 梯级、自定义模板与全书安全重命名 | `P/contracts/{creativeFields/assetCard*,card-schema}.ts` · `U/features/setting/` | `直达` | 左栏 → 设定（卡内关系区仅只读投影） |
| `activationGates` & `activationCondition`（纯 AST 门控） | `P/contracts/setting-gate-rules.ts` · `U/features/setting/SettingGateBadge.tsx` | `直达` | 设定卡列表与详情 1 行只读白话条件徽标 |
| `settings/*.md` 散文设定 & 段级盲引用锁辅助 | `P/contracts/{setting-md-section-lock,setting-md-surgical-guard}.ts` · `U/features/editor/file-editor/MdSectionLockToolbar.tsx` | `直达` | `.md` 编辑器工具栏选区加锁/解锁与左侧高亮条 |
| 成长曲线 `growth_curve` & 人物管道雷达 | `P/contracts/{creativeFields/curvesAndInfoRelease,character-pipeline-radar}.ts` · `U/features/structure/tabs/` | `直达` | 设定卡精修 + 结构页 Tab 4 跨角色总览与退步记录 |
| `arc_registry` 弧节拍账本 | `P/contracts/arc-registry.ts` · `U/features/structure/tabs/` | `直达` | 结构页 Tab 4 跨角色节拍聚合与 10 章停滞告警 |
| 人物关系双轨认知图谱（作者/实态+暗流/观察者） | `CD/characterGraph/*` · `S/characterGraph/*` · `U/features/characterGraph/` | `直达` | 左栏 → 人物关系（确定性分层星团布局、2× SVG 肖像/首字母分级卡、孤立角色收纳开关、一跳邻域聚焦、图谱/关系表双视图与共享 360px DetailPane） |
| 伏笔承诺账本 `promise_registry` 与悬念甘特图 | `P/contracts/creativeFields/promise*.ts` · `SE/foreshadow/foreshadowLedgerService.ts` | `重复` | 跨结构页/写作底条/✦ 甘特图/参考抽屉 5 处分散 |
| 自定义世界系统表 & `columnsShorthand` 速写建表 | `P/contracts/world-custom-tables{,-shorthand}.ts` · `SE/db/worldCustomTablesRepository.ts` | `直达` | 已收口至世界沙盘 Tab 3「数值与规则表」；新增 6 原语速写建表弹窗 `QuickShorthandTableDialog`，退役设定页重复 `tables` Tab |
| 空间地图引擎 `SpatialAtlas`（多层/行程/时态/导出） | `P/atlas/*` · `CD/atlas/*` · `S/atlas/*` | `直达` | 左栏 → 世界图册（限定审阅与暗流叠层只读） |
| 空间地图冲突收件箱、写作页 1-hop 空间雷达与 `sceneReadback`/`executeStoryRedo` | `P/ipc/manifests/atlasAndCharacterGraph.manifest.ts` · `U/features/atlas/AtlasSyncConflictsDrawer.tsx` · `U/features/writing/referenceDrawer/SpatialMiniRadarCard.tsx` | `半接` | 冲突收件箱直达（图册顶栏抽屉）+ 写作页右侧参考叶签 1-hop 空间雷达（封路/碰撞告警与一键跳转图册返回）；`sceneReadback`/`executeStoryRedo` 仍 `无UI` |

### 1.4 AI 工作台、技能体系、`DeepInquiry` 与 `Workbench`

| 能力 | 真源 / 模块锚点 | UI 态 | 入口 / 说明 |
|---|---|---|---|
| Leader 总控、30 L1（含 6 统一门面）+ ~98 L2 渐进披露 | `A/src/tool/{progressiveDisclosure,unified-retrieval,builtin}.ts` | `直达` | 右侧常驻 AI 工作台（`Ctrl+Shift+A`） |
| 19 套内置技能 + `/learn` 结晶 + Hermes 5 类守卫 | `apps/desktop/client/shell/resources/skills/*` · `A/src/skill/*` | `直达` | 对话 `/` 补全 + 手艺工坊 |
| LCM v2 压缩、阶梯滑窗与 `···` 更多工具菜单 | `PR/runtime/lcm/*` · `A/src/context/steppedSlidingWindow.ts` | `深埋` | 压缩/检视器/本地记忆/抽卡埋在工作台 `···` |
| `DeepInquiry` 递归 DAG、对话优先深度共读与影子 Git 三路合并 | `CD/runtime/deepInquiry/*` · `S/runtime/deepInquiry/*` · `P/contracts/deepReading.ts` · `P/utils/charThreeWayMerge.ts` | `直达` | AI 工作台 → 深度创作 Tab（任意文档/`inbox/` 直读、`deep_reading_{start,read}` 发起、自动回传唤醒与 360px 窄栏适配） |
| `Workbench` 五态权限、草稿对比与运行中插话 | `PR/runtime/piDurable/workbench*.ts` · `S/ipc/workbenchIpc.ts` | `直达` | AI 工作台常驻 |
| `PlotCouncil` 多模型议会（`CardBoard` 仍 `无UI`） | `A/src/tool/{card-board-tools,dispatch-council}.ts` · `U/features/agent-panel/composer/ComposerFooterBar.tsx` | `直达` | 输入框底栏 `👥` 按钮与 `···` 菜单切换（`CardBoard` 仅对话内 AI 触发） |
| `CodeMode` 沙盒脚本执行宿主（13 文件） | `PR/runtime/codeMode/*` | `无UI` | 仅拆书槽位极少数引用，无直接操作面 |

### 1.5 写章主干、审稿、宏审、`WorldSim v2` 与写后同步

| 能力 | 真源 / 模块锚点 | UI 态 | 入口 / 说明 |
|---|---|---|---|
| 单主干 9 节点写章链 + Tier 0/1/2 自主分场门 | `A/src/nodes/{chapter-chain,compactChapterChain}.ts` · `A/prompts/*.yaml` | `直达` | 左栏 → 写作（稿件/运行双视图） |
| 写作页融合三栏导演工作台与行内批注 | `U/features/writing/{DirectorWorkbenchShell,WritingTopStageBar,FiveSignalAuditPanel,InlineManuscriptReviewTray,PostWriteVerificationTab}.tsx` | `直达` | 左栏 → 写作（4 阶段顶栏、无损专注模式、右三叶签实时/参考/后核验、五维三态白盒与正文行内精准替换批注托盘） |
| 单章 3 档检查点自主度（`checkpointProfile`） | `P/contracts/chapter-chain-artifacts.ts` · `A/src/contracts/run.ts` · `U/features/writing/ChapterAutonomyControl.tsx` | `直达` | `autonomous` 全自动 / `final_review` 终稿确认 / `brief_and_final` 简报+终稿 3 档切换，断点恢复保档且 `00000` 只读锁定 |
| `postWriteMode` 写后双轨（`full_5axis` / `compact_budgeted`） | `A/src/nodes/postWriteCompactPipeline.ts` · `U/shared/components/settings/WritingSettingsPage.tsx` | `直达` | 设置页全局默认 + 写作运行条单次覆写 |
| 方案 B 并行双独立审稿 + 零工具裁决 + E9 重审 | `A/src/nodes/{multi-review-node,screenwritingProseAuditor,standaloneChapterReview}.ts` | `直达` | 写作右抽屉「审稿」Tab（`Alt+R`） |
| `RevisionIntent.revisionScope: 'whole_chapter_reshape'` | `P/contracts/revision-intent.ts` · `U/features/writing/RevisionScopeToggle.tsx` | `直达` | 写作改稿与 Audit-Rescue 双档力度切换 |
| RFC v6 描绘曝光台账 & 5 章文笔漂移账本 | `SE/db/depictionExposureRepository.ts` · `A/src/lint/proseStyleDriftLedger.ts` · `U/features/bottom-panel/DepictionAndDriftView.tsx` | `直达` | 底部 `LintPanel` 交互表与释放/重置 + `MacroReviewCenter` 1 行跳转 |
| L5 无头三层级宏审 `MacroReviewEngine` | `CD/macroReview/*` · `SE/db/macroReviewRepository.ts` · `S/ipc/macroReviewIpc.ts` | `直达` | 结构页顶栏「全书体检」直开 `MacroReviewDrawer` + 写作页 `✦` |
| 世界沙盘整页（`ActivePage: 'world_sandbox'` / `WorldSim v2`） | `A/src/worldSim/*` · `S/ipc/worldSimV2Ipc.ts` · `U/features/world-state/WorldSandboxPage.tsx` | `直达` | 主工作区一级页（4 页签：幕后动向 / 人物信息差 / 数值与规则表 / 变化记录；`00000` 示范书 3 章纯内存演进种子开箱可见） |
| 批量连写（`start_batch` + 4 档位参与度） | `A/src/tool/batch-*.ts` · `U/features/writing/BatchWritingLaunchDialog.tsx` | `直达` | 写作左栏「批量连写」+ 命令面板 `startBatchWriting`（`smart`/`steer`/`balanced` 3 项关注分类/`hands_off` 4 档位、双轨隔离与 `00000` 沙盒保护，复用原生 `BatchGroup`/`BatchReportCard`） |
| 五轴来源同步与聚焦增量修补 `FocusedStateRepairEngine` | `P/contracts/focused-state-repair.ts` · `S/runtime/sourceUpdates/focusedStateRepair*.ts` | `深埋` | 写作左栏「单章源头 / 批量同步」内部 |
| 角色认知 5 阶分级 / 谣言冲突 / 过期认知差 | `P/contracts/{epistemic-gating,epistemic-partition}.ts` · `U/features/world-state/epistemic/` | `直达` | 世界沙盘 Tab 2「人物信息差」：5 阶来源筛选、冲突/过时警报栏与角色×事实矩阵 |
| 单章 POV 审计 & 旧 `VolumeRetrospective` 孤儿通道 | `S/ipc/cocreationKernelIpc.ts` · `U/features/writing/ChapterPovAuditSection.tsx` | `直达` | 单章 POV 审计直达写作审阅抽屉；旧卷复盘 3 条孤儿通道已物理退役并由宏审吸收 |

### 1.6 协创、文风规则、`Hindsight` 与技艺/拆书

| 能力 | 真源 / 模块锚点 | UI 态 | 入口 / 说明 |
|---|---|---|---|
| 行内 AI 协创（Hook #1 + 5 模式 + 悬停人名浮卡） | `U/features/editor/{TiptapEditor.tsx,inlineAiEdit.ts}` | `直达` | 写作稿件选区浮栏 / 下一拍按钮 |
| 抽卡竞技场 / 6 槽 `Draft Swipes` / 章节溯源锁 | `A/src/runtime/drawVariants.ts` · `SE/fs/chapterSwipesStore.ts` · `S/ipc/chapterProvenanceIpc.ts` | `重复` | Swipes/锁直达；抽卡跨写作 `✦`/工作台 `···`/拆书 3 处 |
| 60 张白盒风格卡、范段库、试跑预览与 `Audit-Rescue` | `A/src/writing-rules/*` · `S/ipc/{writingRulesDryRun,styleExemplar}Ipc.ts` | `直达` | 左栏 → 文风规则（6 Tab + 试跑抽屉） |
| `Hindsight v2` 双库自演化记忆（项目+跨书 8 表） | `SE/runtime/hindsight/*` · `S/ipc/hindsightMemoryIpc.ts` | `直达` | 文风规则「记忆自进化」Tab + 对话回执胶囊 |
| L1 静态去八股、跨章复读词雷达与 5 章文笔漂移账本 | `A/src/lint/*` · `U/features/bottom-panel/{LintPanel,DepictionAndDriftView}.tsx` | `直达` | 漂移账本在 `LintPanel` 与 `MacroReviewCenter` 1 行跳转；复读雷达藏 `Ctrl+J` |
| 39 篇 × 10 语 `craft-kb`、拆书 P1–P6 与 `craft-distill` | `apps/desktop/client/shell/resources/craft-kb/` · `CD/decon/*` · `S/decon/*` | `重复` | 首页一级直达，进项目后折叠进 `左栏 → 更多工具 (5)` |

### 1.7 酒馆兼容、视觉工坊、多模态研究、云同步与备份

| 能力 | 真源 / 模块锚点 | UI 态 | 入口 / 说明 |
|---|---|---|---|
| 酒馆兼容内核 `tavern-compat` v3（37 组件） | `CD/runtime/tavernCompat/*` · `S/ipc/tavernCompatIpc.ts` | `深埋` | 埋 4–5 层：`设置 → 模型分工 → 酒馆子Tab → 卡 → 4Tab 弹窗` |
| `Visual Studio 2.0.10`（NovelAI/导演板/风格包/素材聚类） | `packages/novelai-core/*` · `MR/imageStudio/*` · `S/ipc/{imageStudio,visualDirector}Ipc.ts` | `直达` | `左栏 → 更多工具 → 视觉工坊/素材库`；词典设置内套 5 子 Tab |
| 联网研究 Boost、Playwright/CDP 浏览器与 MinerU 解析 | `MR/research/{*,browser/*,contentExtractors/*}` · `S/ipc/browserResearchIpc.ts` | `深埋` | 材料页/设置可配；外部 MCP 发现藏设置最底端 |
| `media_transcribe` / `video_fetch_evidence`（Whisper/ASR） | `MR/research/media/*` · `U/features/materials/MaterialTranscribeControl.tsx` | `直达` | 材料页音视频条目语音转文字按钮 |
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

### A. 完全无 UI 入口（4 类）

| # | 能力 | 真源锚点 | 备注 / 状态 |
|---|---|---|---|
| 1 | `CardBoard` 并行子卡看板 | `A/src/tool/card-board-tools.ts` | 仅对话内由 AI 触发，无手动面板 |
| 2 | `CodeMode` 沙盒脚本执行宿主（13 文件） | `PR/runtime/codeMode/` | 仅拆书槽位极少数引用，无直接操作面 |
| 3 | 零调用 IPC + `shared/api/` 未挂载通道（见 §3 扫描脚本） | `P/ipc/manifests/*.manifest.ts` | 含 `atlas:{scene-readback,execute-story-redo}`、`agent:{list,restore}-continuations`/`execute-skill`、`workbench:request-execution`、`log:open-dir` 等 |
| 4 | `script` / `storyboard` / `video` 媒体剧本 Schema | `P/contracts/project.ts` | 历史预留未启用 |

### B. 半接线 / 仅只读 / 关键字段缺失（0 类）

| # | 能力 | 现状 | 缺失部分 |
|---|---|---|---|
| — | 当前暂无未补齐项 | 自定义世界表 `columnsShorthand` 速写建表已于世界沙盘 Tab 3 补齐并升格 `直达` | — |

### C. UI 已建但埋太深 / 重复 / 易误判只读（9 项）

1. **酒馆兼容工作台（37 组件）**：埋 4–5 层（`设置 → 模型分工 → 酒馆子 Tab → 配置卡 → 4 Tab 弹窗`）。
2. **总览页 2–3 层嵌套折叠**：立项盘（内五轴词库）、构思哲学（内原始口语分诊 + 作者底味）、六大防写崩护栏（单卡二次折叠）。
3. **回收站还原与章节回滚**：孤立挂在 `总览 → 底部「最近动态」右上角`，写作/设定/文件树/顶栏无入口。
4. **写作 `✦ 共创工具` 6 合 1 + 重名分散**：`长篇宏审` 仅此 1 处；抽卡跨 3 处；改稿文风学习 2 处；上下文透视/记忆召回与工作台 `···` 重名。
5. **全书三模式尺度（公开/双轨/原生 R18）**：跨总览/文风规则/模型分工/视觉工坊 4 处分散。
6. **伏笔多头分散**：伏笔散落 5 处（自定义世界表已收口至世界沙盘 Tab 3，退役设定页重复 `tables` Tab）。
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
