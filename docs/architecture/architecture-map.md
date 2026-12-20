# Closure 写码前架构导航与改动防漏路由（L1 总图 · 0.5.0+）

> **两阶段写码前必读门禁（Step 0 / Top-1）**：任何开发、重构或派工 brief 动笔前，必须严格执行两阶段路由：
> - **Step 1（20 秒速读本 L1 总图）**：先看 Section 1 确认模块真实业务语义与上下游牵连，再对照 Section 2（T1–T7）判别本次命中的连带模块与隐藏风险点。
> - **Step 2（按命中深读 L2 + 硬契约）**：只深读命中的 `modules/0X-*.md` 与对应硬契约 Spec，再结合代码定位局部读码开工；严禁凭记忆跨模块盲改。
>
> **路径前缀图例**：`P=` `packages/shared-contracts/src/` · `A=` `apps/desktop/agent/` · `S=` `apps/desktop/client/shell/main/` · `R=` `apps/desktop/client/shell/resources/` · `U=` `apps/desktop/client/ui/src/`

---

## 1. 全仓功能导航全景表（L1 语义地图）

### 1.1 功能语义与跨模块关联总表（18 个核心功能域）

| 功能模块 | 一句话语义（具体能干什么） | 强关联模块（上游输入 / 下游牵连） | 深读档案 & 契约 |
|---|---|---|---|
| **构思立项与分层大纲** | 管理书级核心构思、6 大非互斥创作观（含旧键归一化）、多尺度 `activePhilosophyLens` 与卷/单元/分集战术大纲 | 上游：`project.yaml`、`creative-fields.ts`、`inferCreativePhilosophyCandidates`；下游：`compileChapterScreenwritingContext`、`PhilosophyLensOverrideRow`、`brief-compiler`、`inspect_plot` | [01-conception-outline-structure.md](modules/01-conception-outline-structure.md) · [core/data-flow.md](core/data-flow.md) |
| **故事结构画布 (`SceneNode`)** | 以节点/泳道画布编排分场、冲突目标与编剧蓝图字段（含单场透镜与 EP19 表演动机），提供写前细粒度执行契约 | 上游：分集大纲、`screenwritingBlueprint.ts`、`sceneCraftBlueprintModel.ts`；下游：`structuralNodeSchema(.strict())`、`applySceneGraphActions`、`brief-compiler`、`SceneDetailPane` | [01-conception-outline-structure.md](modules/01-conception-outline-structure.md) · [core/interface-contracts.md](core/interface-contracts.md) |
| **叙事时间轴 (`narrativeTime`)** | 维护章节/场景真实因果时点、角色认知视界与计划态守恒，防止时间错乱及 AI 静默覆写既定排期 | 上游：`SceneNode`、章节元数据；下游：`assertScenePlanStateUnchanged`、时态事实表、LiveStoryRadar、`scene_graph` 读面 | [01-conception-outline-structure.md](modules/01-conception-outline-structure.md) · [shell/storage-lifecycle-bundle-contract.md](shell/storage-lifecycle-bundle-contract.md) |
| **设定集、人物卡与关系图谱** | 以 schema 驱动表单管理 8 类设定卡（角色/称呼矩阵/成长曲线/关系边），为写章与检索提供权威设定基线 | 上游：`creative-fields.ts`、`fieldSpec.ts`；下游：`setting-prefix.ts`、`characterGraph`、安全重命名、L1 雷达、SDK-NWM | [02-world-characters-atlas.md](modules/02-world-characters-atlas.md) · [core/asset-card-model.md](core/asset-card-model.md) |
| **伏笔承诺账本与世界自定义表** | 以 `project.yaml:promise_registry` 为伏笔唯一真源，并用自定义状态表追踪装备/修为/势力数值的因果演进 | 上游：大纲、写后同步、WorldSim；下游：`project_foreshadow_items` 只读投影、卷末复盘、因果时点投影、`inspect_world` | [02-world-characters-atlas.md](modules/02-world-characters-atlas.md) · [shell/storage-lifecycle-bundle-contract.md](shell/storage-lifecycle-bundle-contract.md) |
| **空间地图引擎 (`SpatialAtlas`)** | 管理地点层级、地理连通、行程耗时与场景物理坐标绑定，防止角色瞬移穿帮并为写章/情景工程提供空间约束 | 上游：`maps/atlas.json`、设定卡地点；下游：写章链 `brief-compiler`/`multi-review`、`SceneNode.location_refs`/空间转场、大纲换地图、结构画布、`inspect_atlas` | [02-world-characters-atlas.md](modules/02-world-characters-atlas.md) · [core/interface-contracts.md](core/interface-contracts.md) |
| **Leader 对话、技能路由与 `/learn`** | 统一前台创作总控：装配系统提示、L0 统一编剧雷达与 30 个 L1 工具，按需披露 `screenwriting-craft` / L2 工具并结晶受扫技能 | 上游：项目上下文、`R/skills/*`、Hindsight；下游：两级渐进披露、`screenwriting_blueprint_commit`/`record_author_opinion`、`skillSecurityGuard`、KV-Cache `registerStablePrefix` | [03-leader-skills-deepinquiry.md](modules/03-leader-skills-deepinquiry.md) · [agent/creation-loop-and-tools-contract.md](agent/creation-loop-and-tools-contract.md) |
| **深度创作 (`DeepInquiry`) & `Workbench`** | 递归多深度活缺口树、共读 DAG 与影子 Git 分支并行编辑（`di/<runId>`）+ 混合三路合并；旧 V1 `researchActivity` 已一次迁移退役；`Workbench` 管控五态权限与草稿落盘 | 上游：Leader 6 指挥工具、`inquiry.sqlite` v22、`researchV1ToInquiryMigration.ts`（Stage 2B 一次性迁移并删 27 张 V1 表）；下游：Sister 只读取证、`branchAgentRunner` 5 源对齐、`branchMergeCoordinator`、`BranchMergeActionBar`、`00000` 拒写 | [03-leader-skills-deepinquiry.md](modules/03-leader-skills-deepinquiry.md) · [agent/creation-loop-and-tools-contract.md](agent/creation-loop-and-tools-contract.md) |
| **写章双链、编剧编译与批量连写** | 单源装配 Tier S+D 编剧契约与 Tier 0/1/2 自主分场门，经规范 7 阶段管线（兼容 23/8 步）与 `storyContextCompiler.ts` 完成规划、起草、落盘及批量连写 | 上游：大纲/蓝图、写作规则、Hindsight、WorldSim；下游：`prepareChapterChainSession`、`storyContextCompiler`、`CANONICAL_SEVEN_STAGE_PIPELINE`、`postWriteCompactPipeline`、`batch-tools`、SDK-NWM 回流 | [04-chapter-chain-worldsim-review.md](modules/04-chapter-chain-worldsim-review.md) · [agent/orchestration-pattern.md](agent/orchestration-pattern.md) |
| **审稿裁决、WorldSim v2 与卷末复盘** | 写前跑 NPC 动机预演，写中/写后执行方案 B 并行双独立审稿（23+8 步统一）、5-Signal 裁决、统一自演化结算与跨卷复盘 | 上游：写章草稿、已有章（E9 `review_existing_chapter`）；下游：`multi-review-node` ∥ `screenwritingProseAuditor`、`adjudicator-agent`、`postWriteEvolutionSettle`、`volumeRetrospectiveEngine` | [04-chapter-chain-worldsim-review.md](modules/04-chapter-chain-worldsim-review.md) · [agent/creation-loop-and-tools-contract.md](agent/creation-loop-and-tools-contract.md) |
| **多入口协创（行内 AI / 开篇 / 抽卡）** | 在 `TiptapEditor` 内就地改写/润色/续写选段，并通过开篇竞技场（默认 5 案）与同题三景 `scenario_pivot` 多方案比选落稿 | 上游：正文选区、写作规则、Tier S+D 与 Hindsight；下游：`inlineAiEdit.ts`（Hook #1 编剧/记忆注入）、`cocreationKernelService`、`drawVariants`、`OpeningArenaPanel.tsx`、安全重命名、回合撤销、SDK-NWM 写后刷新 | [05-cocreation-prose-hindsight-craft.md](modules/05-cocreation-prose-hindsight-craft.md) · [agent/creation-loop-and-tools-contract.md](agent/creation-loop-and-tools-contract.md) |
| **写作规则、L1–L4 文笔与 Hindsight 记忆** | 维护书级文风/红线标尺、6 维/编剧五标尺漂移判别与原生双库记忆自进化，通过 `StyleLearningDrawer -> Hindsight` 反哺后续创作 | 上游：`settings/writing-rules.json`、作者意见/手改；下游：全端文风消费、`ProseScaleCalibrationSection.tsx`、`HindsightMemorySection.tsx`（Hook #11 `hindsight:changed`）、`AuthorOpinionReceiptPill.tsx`、`hindsight.sqlite`/`author-hindsight.sqlite`、`drift-ledger.json` | [05-cocreation-prose-hindsight-craft.md](modules/05-cocreation-prose-hindsight-craft.md) · [agent/creation-loop-and-tools-contract.md](agent/creation-loop-and-tools-contract.md) |
| **技艺工坊 (`craft-kb`) 与拆书蒸馏** | 提供 39 篇 × 10 语内置手艺指南、真实钉选与拆书样本蒸馏管线，沉淀可检索技法卡片供 Leader 与写章链引用 | 上游：`R/craft-kb/` + `locales/*`、参考素材；下游：`search_craft`、`CraftPage.tsx`（`pinnedCraftGuideIds` 持久化与对话一键引用/启动）、`craftDistillPipeline`、10 语 parity 门禁 | [05-cocreation-prose-hindsight-craft.md](modules/05-cocreation-prose-hindsight-craft.md) · [i18n/multilingual-contract.md](i18n/multilingual-contract.md) |
| **共享契约与 IPC 单源注册表** | 跨包唯一真源定义领域 Schema（`@closure/shared-contracts/{server,agent-tools}` 与 `browser-index.ts` 渲染器隔离）、Preload 25 命名空间、`defineDomainAction` 6 门中间件与 `callDesktop.ts` 代理 | 上游：`P/{contracts,ipc,server,agent-tools,browser-index}/`；下游：Shell IPC 处理器（`defineDomainAction`）、Preload 暴露面、`U/shared/api/callDesktop.ts`、`securitySurface.test.ts`、9 条架构 AST 规则 | [06-shell-storage-security-models-ui.md](modules/06-shell-storage-security-models-ui.md) · [core/interface-contracts.md](core/interface-contracts.md) |
| **项目存储、SQLite、安全删改与热刷新** | 管 Option A+ 5 文件分片 canon、`loadProjectReadonly` 零克隆缓存、`project.sqlite`/`workspace.sqlite` 合并、统一 `DerivedIndexBus`、`ClosureComputeWorker`、安全删改与热刷新 | 上游：`project.yaml` + `canon/*.yaml`、文件系统变更；下游：`projectCanonShards`/`projectShardMigration`、`projectDatabase`/`workspaceSqliteConsolidation`、`DerivedIndexBus`、`ClosureComputeWorker`、`MainShutdownCoordinator`、`bench-1000ch.mjs` | [06-shell-storage-security-models-ui.md](modules/06-shell-storage-security-models-ui.md) · [shell/storage-lifecycle-bundle-contract.md](shell/storage-lifecycle-bundle-contract.md) |
| **安全、凭据、`00000` 沙盒与双轨隔离** | 执行 OS Keyring 强加密、`defineDomainAction` 6 门与四门 IPC 守卫、`create-project-parent` 外部目录单次授权、`00000` 示范书零写盘零计费总闸、全龄/R18 物理分轨防泄露，及 `tavern-compat` 盲注隔离沙盒/外网白名单 | 上游：`EffectiveRatingTrack`、主进程鉴权、`projectParentPolicy.ts`、`tavernCompat{,Core,IpcDtos}.ts`；下游：`StrictSecretVault`、`registerGuardedIpc`、`domainAction.ts`、`pathGuard.ts`、`creativeFieldDualTrackGuard`、`tavernCompatIpc.ts`、全量读/写/导出通道 | [06-shell-storage-security-models-ui.md](modules/06-shell-storage-security-models-ui.md) · [shell/security-vault-sandbox-contract.md](shell/security-vault-sandbox-contract.md) · [shell/tavern-compat-contract.md](shell/tavern-compat-contract.md) |
| **模型槽位路由与用量计费账本** | 按任务槽位分配文本/审稿/多模态模型（含 `project.localModelOnly` / `localService` 本地隔离与统一 Google 原生准入 `isGoogleNativeModel` + `assertGoogleReady`）并记录真实 Token/耗时/回退账本 | 上游：`taskModelRouting.ts`、`P/contracts/local-model.ts`、`A/src/runtime/nativeModelCarrier.ts`、`YAML_AGENT_SLOT`；下游：`usageIpc.ts`、`localOnlyPolicy.ts`、`piTextCarrier.ts`、`googleNative.ts`、`usagePanel.ts`、各 LLM 写章/审稿/协创节点 | [06-shell-storage-security-models-ui.md](modules/06-shell-storage-security-models-ui.md) · [shell/storage-lifecycle-bundle-contract.md](shell/storage-lifecycle-bundle-contract.md) |
| **UI 设计系统与全球 10 语体系** | 守住 Fluent 2 单源组件（单 SVG `icons.tsx`）、`primitives.css`（`-16.2K` CSS LOC）、`<VirtualList>`、`createProjectResource`、`DocumentBufferRegistry` + `project:read-file-chunk`、零 Tailwind 与 10 语齐平 | 上游：`U/shared/components/fluent`、`U/shared/styles/primitives.css`、`U/shared/i18n/*`；下游：`vendor-fluent 766.4 KiB`、`usagePanel 5.0 KiB`、首屏预载 JS `2.66 MiB`、`designSystemGuards.test.ts`、`check-i18n-parity.mjs` | [06-shell-storage-security-models-ui.md](modules/06-shell-storage-security-models-ui.md) · [ui/design-system.md](ui/design-system.md) · [i18n/multilingual-contract.md](i18n/multilingual-contract.md) |

### 1.2 九大子系统权威代码入口速查（100% 实证路径）

| # | 子系统 | 权威源码与数据入口 | 对应 L2 深读档案 |
|---|---|---|---|
| 1 | 共享契约与 IPC 单源 | `P/{index,browser-index,server,agent-tools}.ts` · `P/contracts/{creative-fields,screenwritingBlueprint,screenwritingContextCompiler,writing-rules,hindsightMemory,deepInquiryBranch,tavernCompat}.ts` · `P/ipc/{channelRegistry,desktopApi}.ts` · `U/shared/api/callDesktop.ts` | [06-shell-storage-security-models-ui.md](modules/06-shell-storage-security-models-ui.md) |
| 2 | 存储、SQLite、安全删改与热刷新 | `project.yaml` + `canon/*.yaml` · `S/sync/{projectCanonShards,projectShardMigration,localProjectRepository}.ts` · `S/db/{projectDatabase,derivedIndexBus,workspaceSqliteConsolidation,researchV1ToInquiryMigration}.ts` · `S/workers/{closureComputeWorker,computeWorkerClient}.ts` · `S/lifecycle/mainShutdownCoordinator.ts` · `scripts/bench-1000ch.mjs` | [06-shell-storage-security-models-ui.md](modules/06-shell-storage-security-models-ui.md) |
| 3 | 安全、双轨、`00000` 沙盒与酒馆兼容 | `S/security/{strictSecretVault,guardedIpc,domainAction}.ts` · `S/ipc/{pathGuard,projectParentPolicy}.ts` · `P/contracts/{effective-rating-track,local-model,tavernCompat}.ts` · `S/ipc/{toolHandlers/creativeFieldDualTrackGuard,tavernCompatIpc}.ts` · `S/runtime/tavernCompat/{l1,compiler,sandbox,store,carrier}/` · `A/src/runtime/tavernSovereignty.ts` · `U/features/tavern-compat/` · `apps/desktop/client/shell/test/{securitySurface,projectParentExternalDirectory,security/domainAction,tavernCompat/*}.test.ts` | [06-shell-storage-security-models-ui.md](modules/06-shell-storage-security-models-ui.md) |
| 4 | Leader、技能、DeepInquiry 与 `/learn` | `A/src/runtime/workflow/{systemPrompt,roleToolGuides,sessionStateNote}.ts` · `A/src/context/sharedStoryContext.ts` · `A/src/tool/progressiveDisclosure.ts` · `R/skills/{*,screenwriting-craft}/*` · `S/ipc/toolHandlers/{screenwritingBlueprintHandlers,hindsightToolHandlers}.ts` · `S/runtime/deepInquiry/{*,branch*}.ts` · `S/ipc/{shadowToolExecution,shadowUnifiedReadBridge}.ts` · `A/src/skill/{learnPrompt,skillSecurityGuard}.ts` | [03-leader-skills-deepinquiry.md](modules/03-leader-skills-deepinquiry.md) |
| 5 | 写章双链、WorldSim v2、批写与复盘 | `A/src/tool/write-chapter.ts` (`prepareChapterChainSession`) · `A/src/runtime/storyContextCompiler.ts` · `A/src/nodes/{chapter-chain,compactChapterChain,postWriteCompactPipeline,brief-compiler-node,multi-review-node,screenwritingProseAuditor,postWriteEvolutionSettle,world-sim-precheck}.ts` · `A/prompts/{route-agent,adjudicator-agent}.yaml` · `S/ipc/closureChainIpc.ts` (E9) · `A/src/worldSim/actorAgendaDriver.ts` · `A/src/tool/batch-tools.ts` | [04-chapter-chain-worldsim-review.md](modules/04-chapter-chain-worldsim-review.md) |
| 6 | 多入口协创与作者记忆自进化 | `U/features/editor/{TiptapEditor.tsx,inlineAiEdit.ts}` · `U/features/cocreation/{DrawVariantsModal,OpeningArenaPanel,StyleLearningDrawer}.tsx` · `U/features/writing-rules/{ProseScaleCalibrationSection,HindsightMemorySection}.tsx` · `U/features/agent-panel/AuthorOpinionReceiptPill.tsx` · `U/shared/api/hindsightApi.ts` · `S/runtime/cocreationKernelService.ts` · `S/runtime/hindsight/authorFeedbackAutoRetain.ts` · `S/ipc/hindsightMemoryIpc.ts` · `A/src/{prose/*,lint/{screenwritingProseScales,aiSlopSixDimDetector,proseStyleDriftLedger}.ts}` | [05-cocreation-prose-hindsight-craft.md](modules/05-cocreation-prose-hindsight-craft.md) |
| 7 | 技艺工坊、拆书蒸馏与全球 10 语 | `U/features/craft/{CraftPage,CraftGuideDetail,CraftSkillsView,CraftSkillDetail}.tsx` · `U/features/craft/craftHubNavigation.ts` · `R/craft-kb/`（39 篇 × 10 语）+ `R/craft-kb/locales/*` · `U/shared/i18n/*` · `S/ipc/toolHandlers/craftDistillPipeline.ts` · `scripts/check-i18n-parity.mjs` | [05-cocreation-prose-hindsight-craft.md](modules/05-cocreation-prose-hindsight-craft.md) |
| 8 | 前端编辑面与设计系统护栏 | `U/features/overview/{OverviewPage,CreativePhilosophySection}.tsx` · `U/features/editor/OutlineEditor.tsx` · `U/features/outline/{Ch13DualModeStrip,PhilosophyLensOverrideRow,PhaseDetailPane,PhaseBoxScriptBudgetSection,StoryUnitInspectorPane,EpisodeTacticalPane,EpisodeDramaticBudgetSection}.tsx` · `U/features/structure/{StructurePage,SceneDetailPane,SceneDetailCraftTab,sceneCraftBlueprintModel.ts,SceneCard}.tsx` · `U/features/setting/{SettingPage.tsx,CharacterTierStudioSection.tsx,GrowthCurveFourBeatEditor.tsx,fieldSpec.ts}` · `U/features/writing-rules/WritingRulesPage.tsx` · `U/features/agent-panel/AgentPanel.tsx` · `apps/desktop/client/ui/test/{fieldSpec.schemaCrossCheck,designSystemGuards}.test.ts` | [01-conception-outline-structure.md](modules/01-conception-outline-structure.md) · [02-world-characters-atlas.md](modules/02-world-characters-atlas.md) · [06-shell-storage-security-models-ui.md](modules/06-shell-storage-security-models-ui.md) |
| 9 | 叙事时间轴、地图、模型槽位与计费 | `S/narrativeTime/scenePlanService.ts` · `P/contracts/{scene-graph-structure,local-model}.ts` (`assertScenePlanStateUnchanged`) · `maps/atlas.json` · `S/atlas/atlasEcosystemIpc.ts` · `A/src/runtime/{taskModelRouting,nativeModelCarrier}.ts` (`YAML_AGENT_SLOT`/`isGoogleNativeModel`) · `S/runtime/modelGateway/localOnlyPolicy.ts` · `S/ipc/usageIpc.ts` · `S/runtime/piDurable/{piTextCarrier,googleNative}.ts` | [01-conception-outline-structure.md](modules/01-conception-outline-structure.md) · [02-world-characters-atlas.md](modules/02-world-characters-atlas.md) · [06-shell-storage-security-models-ui.md](modules/06-shell-storage-security-models-ui.md) |

### 1.3 L2 按需深读模块档案目录（Step 2 精确挂载）

| L2 档案 | 负责域 | 关联触发器 |
|---|---|---|
| [modules/01-conception-outline-structure.md](modules/01-conception-outline-structure.md) | 构思立项、卷/单元/分集大纲、故事结构画布 (`SceneNode`)、叙事时间轴 (`narrativeTime`) | T1 · T7 |
| [modules/02-world-characters-atlas.md](modules/02-world-characters-atlas.md) | 设定集与人物卡 (`asset_cards`/`fieldSpec`/成长曲线)、关系图谱、伏笔账本、空间地图 (`SpatialAtlas`) | T1 · T4 · T7 |
| [modules/03-leader-skills-deepinquiry.md](modules/03-leader-skills-deepinquiry.md) | Leader 对话共创、技能路由与 `/learn`、Wave 18/20 `DeepInquiry`（活缺口树/Reading DAG/影子 Git 分支编辑与混合三路合并）、`Workbench` 五态权限 | T5 · T6 |
| [modules/04-chapter-chain-worldsim-review.md](modules/04-chapter-chain-worldsim-review.md) | 写章双链（23 步 + 8 步）、`brief-compiler`/Writer、WorldSim v2、批量连写、双审/裁决/E9、写后同步与卷末复盘 | T2 · T4 |
| [modules/05-cocreation-prose-hindsight-craft.md](modules/05-cocreation-prose-hindsight-craft.md) | Tiptap 行内 AI 改写、开篇竞技场与 `DrawVariants`、写作规则、Hindsight 记忆自进化、L1–L4 文笔、技艺工坊与拆书蒸馏 | T3 · T6 |
| [modules/06-shell-storage-security-models-ui.md](modules/06-shell-storage-security-models-ui.md) | Shell 存储与生命周期、安全删除/复制/Git/热刷新、凭据/R18 双轨/`00000` 沙盒、模型槽位/计费、UI 护栏与 10 语 | T4 · T5 · T7 |

---

## 2. 改动触发器 → 必查连带模块 & 自动深读路由（核心防漏引擎）

### T1 · 改 `project.yaml` / `creative-fields` / `SceneNode` / `AssetCard` Schema
- **必查连带模块**：`structuralNodeSchema`（`.strict()` 防未知字段静默剥离）、`U/features/setting/fieldSpec.ts`、`applySceneGraphActions` / `applyEpisodeActions` / `mergeSceneCraftBlueprint` 深度合并（含 Wave 21 6 创作观旧键兼容、多尺度 `activePhilosophyLens`/`lensShiftReason` 与 EP19 `performanceMotivation`）、`S/runtime/deepInquiry/branchStructuredMerge.ts`（`project.yaml`/`maps/atlas.json` 三路合并与 `field_metadata.locked`）、`compileChapterScreenwritingContext`、`inspect_plot`、`S/ipc/toolHandlers/{creativeBriefHandlers,screenwritingBlueprintHandlers}.ts`、`assertScenePlanStateUnchanged`。
- **易漏同步与广播**：落盘必须同时补 `registerSelfWrite` + `notifyUI('outline:changed')`，避免外部文件监听误判冲突或编辑面不热刷；涉及设定卡字段须核对 `setting-prefix.ts` 与双轨过滤。
- **自动深读**：[01-conception-outline-structure.md](modules/01-conception-outline-structure.md) · [02-world-characters-atlas.md](modules/02-world-characters-atlas.md) · [core/asset-card-model.md](core/asset-card-model.md) · [core/data-flow.md](core/data-flow.md)
- **机械门禁**：`pnpm --filter @closure/desktop-ui exec vitest run test/fieldSpec.schemaCrossCheck.test.ts test/wave21bPhilosophyAndProseOrderUi.test.tsx` + `pnpm --filter @closure/desktop-shell exec vitest run test/wave21aPhilosophyLensAndCompiler.test.ts` + `pnpm check:architecture`

### T2 · 改写章链 / 规划编译 / 审稿 / 改稿自进化
- **必查连带模块**：**23 步链 + 8 步精简链双链同步**（`createMultiReviewNode` 统一方案 B 并行双审 `multi-review` ∥ `screenwritingProseAuditor`、多尺度 `resolveEffectivePhilosophyLens` 防非情绪流误罚、EP22 `alignExcerptToCompleteRhythmUnit` 三感窗切片、EP20 `buildEp20SurgicalRewriteGuidance`、共享 `postWriteEvolutionSettle.ts` 与 Tier 0/1/2 自主分场门）、E9 `review_existing_chapter`（`S/ipc/closureChainIpc.ts` 透传 `creativeBrief`）、`adjudicator-agent.yaml`（零工具单轮）、`start_batch`（`A/src/tool/batch-tools.ts`）、`WorldSim v2`、`sync_chapter_state`、`volumeRetrospectiveEngine.ts`。
- **易漏槽位与遥测**：新增/改名链内 Agent 须同步 `A/prompts/*.yaml` + `YAML_AGENT_SLOT`（含 `screenwriting-prose-auditor` 映射 `multi-review`，`taskModelRouting.ts`）+ `U/shared/api/usagePanel.ts` 归因，防止落回默认模型或计费漏账。
- **自动深读**：[04-chapter-chain-worldsim-review.md](modules/04-chapter-chain-worldsim-review.md) · [agent/creation-loop-and-tools-contract.md](agent/creation-loop-and-tools-contract.md) · [agent/orchestration-pattern.md](agent/orchestration-pattern.md) · [agent/prompt-yaml-contracts.md](agent/prompt-yaml-contracts.md)
- **机械门禁**：`pnpm --filter @closure/desktop-agent exec vitest run test/creationLoopContract.test.ts test/wave19bChainDualReviewAndAutonomous.test.ts test/wave21aProseOrderAndProbes.test.ts`

### T3 · 改风格 / 文笔标尺 / 作者意见 / Hindsight 记忆
- **必查连带模块**：**全端同步消费**（Leader 对话 `sessionStateNote`/只读门面、`AuthorOpinionReceiptPill.tsx` 对话回执胶囊、自动写章链 `brief-compiler`/双审节点、Opening Arena `OpeningArenaPanel.tsx`/`scenario_pivot` 接地上下文、`StyleLearningDrawer -> Hindsight` 自动镜像、`TiptapEditor.tsx`/`inlineAiEdit.ts` Hook #1 编剧/记忆注入、`ProseScaleCalibrationSection.tsx`〔含 EP18 单源 10 语 `formatTextAsTypographicSkeleton` 脱字占位标本视图〕与 `HindsightMemorySection.tsx` Hook #11 实时面板）、EP18 4 维书面条理与 EP19/20/22 探针（`screenwritingProseScales.ts`/`aiSlopSixDimDetector.ts`/`negativeMicroProbe.ts`，`PROSE_MICRO_PROBE_IDS` 保 7 项兼容）、`hindsight:changed` 推送广播。
- **易漏安全边界**：`00000` 示范书必须零建库零写盘；R18 物理分轨严禁 `adult_only` 记忆写入或升格 `global` 库，且脱敏必覆盖密钥/PII 与 `csv1:` 密文。
- **自动深读**：[05-cocreation-prose-hindsight-craft.md](modules/05-cocreation-prose-hindsight-craft.md) · [agent/creation-loop-and-tools-contract.md](agent/creation-loop-and-tools-contract.md)（§3.43–3.44）· [shell/security-vault-sandbox-contract.md](shell/security-vault-sandbox-contract.md)（§5.7）
- **机械门禁**：对应 Hindsight / 文风 / `prose` 护栏单测 + `securitySurface.test.ts`

### T4 · 改磁盘文件 / SQLite / `.closure/*` 派生账本
- **必查连带模块**：`openManagedSqliteDatabase`（WAL+`busy_timeout`+FK）、`closeAllDbs()`/`registerProjectDbCloseHook`、`safeDeleteCoordinator.ts`（含删章/回滚备份与 `removeChapterFromDriftLedger` 清理 `.closure/lint/drift-ledger.json`）+ `safeDeleteSqliteCleanup.ts`、`projectLifecycle.ts` `COPY_EXCLUDED_PATHS`、`localHistory.ts` `.gitignore`、`gitIpc.ts` 保护路径、`inquiry.sqlite` v22 分支列与 `<userData>/inquiry-workspaces/<projectId>/<runId>/` 影子工作区（`materials/` junction 清理前先解绑）+ `.closure-branch-journal.json`。
- **易漏关闭与纯读序**：`loadProject` 与 `inquiry.sqlite` 读路径严禁副作用建库；`will-quit`/关库/分支合并前严禁懒开 DB，且须先排空 `DerivedIndexBus` 与活跃流水线再关库或落盘。
- **自动深读**：[06-shell-storage-security-models-ui.md](modules/06-shell-storage-security-models-ui.md) · [shell/storage-lifecycle-bundle-contract.md](shell/storage-lifecycle-bundle-contract.md)
- **机械门禁**：`pnpm verify`（含 `typecheck:fast` / `check:architecture` / `check:engineering` / `check:bundle-size`）

### T5 · 改 IPC / Preload / Agent 工具 / 权限
- **必查连带模块**：`P/ipc/channelRegistry.ts` **`<= 800L`**（含 8 条 `tavern-compat:*` 复用 `settings`，已清理 20 条退役 V1 `researchActivity` 通道）、Preload **`=== 25`** 顶层命名空间、`registerGuardedIpc` / `defineDomainAction`（`S/security/domainAction.ts` 6 门中间件）+ `assertNoSecretLeakInDto`、`U/shared/api/callDesktop.ts` 强类型代理、9 条架构 AST 规则（含 Rule 9 禁渲染器引 `@closure/shared-contracts/{server,agent-tools}`）、L1 MCP **`30 个 < 64 KiB`**（`screenwriting_blueprint_commit`/`record_author_opinion`/`deep_inquiry_merge`/`deep_inquiry_discard_branch` 居 L2）、`READONLY_FORBIDDEN_TOOLS`、`SHADOW_BRANCH_FORBIDDEN_TOOLS`（64 项 + `browser_*`）、`S/ipc/{toolExecution,shadowToolExecution}.ts`、五态写权门。
- **易漏逃逸点**：所有新读面禁绕过 Wave 6 六大门面；新写工具须同步 `toolExecution`/`toolPolicy`/`workbenchEffects` 并过 `00000` 沙盒与双轨守卫。
- **自动深读**：[06-shell-storage-security-models-ui.md](modules/06-shell-storage-security-models-ui.md) · [modules/03-leader-skills-deepinquiry.md](modules/03-leader-skills-deepinquiry.md) · [shell/security-vault-sandbox-contract.md](shell/security-vault-sandbox-contract.md) · [agent/agent-tools.md](agent/agent-tools.md)
- **机械门禁**：`pnpm --filter @closure/desktop-shell exec vitest run test/securitySurface.test.ts test/security/securityAndScopeMiddleware.test.ts` + `pnpm check:architecture`

### T6 · 改技能 / 提示词 / `craft-kb` / 文案
- **必查连带模块**：`A/test/bundledSkillsIntegrity.test.ts`、`description <= 240` / `appliesTo <= 200`、`skillSecurityGuard.ts` 静态扫描、`registerStablePrefix`（`A/src/provider/ipc-provider.ts`）KV-Cache 静态前缀纪律、UI 10 语 YAML（`U/shared/i18n/*`）与 `R/craft-kb/locales/*` 全部 10 语镜像。
- **易漏破坏点**：禁改 `craft-kb` frontmatter 技术字段（`id`/`craft_type`/`rating_scope`）；动态内容严禁插进静态系统前缀破坏缓存命中。
- **自动深读**：[03-leader-skills-deepinquiry.md](modules/03-leader-skills-deepinquiry.md) · [05-cocreation-prose-hindsight-craft.md](modules/05-cocreation-prose-hindsight-craft.md) · [i18n/multilingual-contract.md](i18n/multilingual-contract.md) · [agent/prompt-yaml-contracts.md](agent/prompt-yaml-contracts.md)
- **机械门禁**：`node scripts/check-i18n-parity.mjs --require-all-10` + `pnpm --filter @closure/desktop-agent exec vitest run test/bundledSkillsIntegrity.test.ts`

### T7 · 改可见 UI / 样式 / 面板
- **必查连带模块**：`vendor-fluent 766.4 KiB`（`1745 KiB` 上限下余量 `978.6 KiB`）、`primitives.css`（`-16.2K` CSS LOC）、`<VirtualList>`/`createProjectResource`/`DocumentBufferRegistry`、`usagePanel 5.0 KiB`、首屏预载 JS `2.66 MiB`（须守住 **0 新增直接 Fluent 导入** 与 **Rule 9 零服务端契约导入**）、复用 `U/shared/components/fluent` 与 §23 唯一 UI 目录、`designSystemGuards.test.ts`（8 条防私造 UI 护栏）、Silent-by-Default、单文件 `<= 800L`（架构棘轮 `657` 基线 / 35 项天花板已收紧）、模态必入 `modalStackStore`。
- **易漏验收项**：可见 UI 改动除构建与单测外，交付前必须在隔离合成环境做后台隐藏窗 CDP 实拍视觉巡检并修净布局/主题/裸键缺陷。
- **自动深读**：[06-shell-storage-security-models-ui.md](modules/06-shell-storage-security-models-ui.md) · [ui/design-system.md](ui/design-system.md)（§19、§23）· 隔离合成环境藏窗 CDP 巡检
- **机械门禁**：`pnpm --filter @closure/desktop-ui exec vitest run test/designSystemGuards.test.ts` + `pnpm check:bundle-size` + 藏窗 CDP 巡检

---

## 3. 两阶段写码前自检协议 & 同步维护纪律

1. **Step 1（必读 L1，不可跳过）**：主会话派工 brief 与所有执行 worker 动笔前必须先读本文件（L1 `architecture-map.md`），经 Section 1 核对模块语义与跨模块关联，再对照 Section 2（T1–T7）显式列出**「本次命中的连带模块 + 必深读 L2 档案 & 硬契约」**（无关项可一句话跳过）。
2. **Step 2（按命中深读 L2 + 硬契约）**：只深读命中的 `modules/0X-*.md` 与对应硬契约 Spec，再按需局部读码开工，严禁凭记忆跨模块盲改或漏接连带点。
3. **写前先查复用与 7 支柱极简契约**：新增字段、工具、IPC、账本或 UI 组件前，先查 L2 档案、§23 复用目录与 [code-standards.md](code-standards.md)（单源删旧、一次迁移、无环分层、定期归档旧文档、禁低效循环、非安全优雅降级与注释卫生），禁止另起炉灶。
4. **波次同步（Spec-Sync）**：凡新增/删除/重命名顶层功能模块、核心契约、写章/审稿节点或持久化文件，须同波次更新本图与对应 L2 `modules/0X-*.md`。
5. **体量硬红线**：本 L1 总图严格保持 **`<= 180` 行**，只留高密度语义全景、连带防漏矩阵与门禁指针，绝不堆砌实现流水账（细节一律下沉至 L2 `modules/0X-*.md` 或对应域硬契约）。
6. **独立审查必验**：独立审查 verifier 除查代码与单测外，必核验是否覆盖 Section 2 命中的全部连带模块、L2 档案与硬契约同步；漏连带或破契约即打回，不得入本地检查点提交。

### 派工 Brief / 动笔前 4 行自检清单（直接套用）

```text
[Pre-Code Gate]
- 命中触发器：T?（未命中项一句话说明跳过理由）
- 必查连带模块：<列出本次须联动核查的文件/符号>
- 已深读 L2 + 硬契约：modules/0X-*.md + <对应 Spec>
- 拟跑机械门禁：<对应 vitest / check-i18n-parity / pnpm verify>
```
