# Module 01：构思立项、大纲与故事结构画布（Conception · Outline · Structure · NarrativeTime）

> **L2 按需深潜参考卡** · 覆盖全书顶层构思（`creative_brief` / `creative_preferences`）、大纲编排（`outline` / `episode_outlines` / `storyUnits`）、故事结构画布（`scene_graph` / `SceneNode`）与叙事时间轴（`narrativeTime` / `timePlanRef`）。

## 1. 一句话定位 & 解决的核心问题

将长篇小说的“立项指南针 → 卷/单元/分集大纲 → 场景拓扑与双时间轴（故事时 Story Time vs 呈现序 Presentation Order）”收敛为同一套可 CAS 同步、带前写门禁与空间/伏笔联动的结构化真源，彻底解决长篇写到中后期大纲失真、时序倒错、场景孤立与跨章节奏失控的问题。

## 2. 核心功能语义清单

- **构思立项与商业/节奏罗盘（Overview）**：
  - 维护 `creative_brief`（核心概念、主角目标、`creative_philosophy` 创作哲学、题材级联 `GenreCascadeBar`、视角与人称 `narrativePerspective`、结构严格度 `structureStrictness`、防降智/反机械降神/三条件反转/战力锚点等 `worldGuardrails`）。
  - **Wave 21 六大非互斥创作观与 EP11/15 灵感分诊**：`CREATIVE_PHILOSOPHY_ARCHETYPES` 确立 6 个规范非互斥透镜（`plot_drive`/`emotion_drive`/`target_climax`/`setting_collision`/`character_study`/`theme_academy`，上限 3 项混搭），读侧完全兼容旧键并由 `normalizeCreativePhilosophyArchetype(s)` 归一化（`idea_theme → setting_collision`、`immersion_exp → theme_academy`）；新增 EP11 `rawColloquialSeed` + `triageNotes`（`origin`/`enjoys`/`excels`）、EP15 `themePhrase`（主题短句，与 `controllingIdea` 双轨分置）及 `authorConfirmed`；0-LLM `inferCreativePhilosophyCandidates` 严守「题材 ≠ 创作观」，仅在未确认时经 `creativeBriefHandlers.ts`（`detectUnconfirmedBriefPhilosophyCandidates`）与 `screenwritingBlueprintHandlers.ts` 附挂候选组合供 Leader 引导确认；`CreativePhilosophySection.tsx`（默认折叠，子块 `seedTriage` 二次折叠）提供规范 6 透镜、操作提示与双轨主题编辑，并通过 `PhilosophyProseScaleSummary.tsx` 将表达光源与核心文笔标尺单源收敛为 `writing-rules.json:proseScaleCalibration` 实时只读联动（未配置时降级只读展示 `project.yaml` 遗留值且保存不抹除旧字段，一键跳转「文风规则」页编辑）。
  - 维护 `creative_preferences`（四轴创作深度偏好：大纲深度、弧光时机、世界深度、人物深度，以及 `pinnedCraftGuideIds`〔上限 12 条钉选手艺指南，由 `CraftPage.tsx` 真实持久化〕，缺省不造假偏好，由 `WorkingStyleSection` 切换）。
  - **一次原子提交编剧蓝图（`screenwriting_blueprint_commit`）与多尺度局部切镜前端面**：单次调用原子落盘构思哲学、人物骨相、卷/集/场多尺度 `activePhilosophyLens` + `lensShiftReason`、分场 `craftBlueprint`（含 EP19 `staging.performanceMotivation`）、ADR 与 `creative_preferences`/`proseScaleCalibration`，强制经 `assertScenePlanStateUnchanged`、`registerSelfWrite`、双轨校验与 `outline:changed` 广播；前端共享常态静默 **`PhilosophyLensOverrideRow.tsx`**（卷/单元/集复用，`scene > episode > phase > book > default` 由 `resolveEffectivePhilosophyLens` 解析），搭配 `CreativePhilosophySection.tsx`、`Ch13DualModeStrip.tsx`、`PhaseBoxScriptBudgetSection.tsx`、`EpisodeDramaticBudgetSection.tsx` 与 `SceneDetailCraftTab.tsx`（抽离 `sceneCraftBlueprintModel.ts`）。
  - 集成商业罗盘（`CommercialCompassSection`）、节拍标尺（`RhythmRulerSection`，支持经 `DeconPlotRulerImportDialog` 导入题材节奏预设 `GENRE_PLOT_RULER_PRESETS`）、全龄/R18 跨档确认（`ContentModeSwitchConfirmDialog`）与封面视觉锚点（`OverviewCoverVisualAnchor`）。
- **多层大纲体系（Outline · 卷 / 单元 / 分集）**：
  - **开篇双模式、容量标尺与换地图引导**：`Ch13DualModeStrip.tsx` 挂载于 `OutlineEditor.tsx` 顶栏区，呈现前 3 章双模式、全书容量标尺与换地图过渡提示（已写章数达 `CH13_AUTO_COLLAPSE_THRESHOLD = 3` 后自动折叠保清爽）。
  - **宏观卷纲（`outline`）**：`PhaseStrip` / `PhaseCard` / `PhaseDetailPane` 管理分卷与阶段，集成卷级 `boxScriptBudget` 编辑（`PhaseBoxScriptBudgetSection.tsx` + 常态静默 `PhilosophyLensOverrideRow.tsx` 支持 `activePhilosophyLens`/`lensShiftReason`）、卷标题规则（`PhaseTitleRuleQuickCard`）、起止镜像（`OpeningEndingMirrorSection`）、沙盘视图（`OutlineSandboxView`）与地图切换前兆（`MapTransitionPrecursorsBar` / `PhaseMapReliefBar`）。
  - **故事单元（`StoryUnitsSection` / `StoryUnitInspectorPane`）**：管理跨若干分集的中观情节单元（副本/事件弧），内置单元级 `PhaseBoxScriptBudgetSection.tsx`，与结构画布 `StoryUnitSubBand` 实时同步。
  - **分集/分章战术纲（`episode_outlines`）**：`EpisodeTacticalPane` / `PhaseEpisodes` 承载逐集目标、冲突、钩子、关联角色、集级戏剧预算与局部切镜/场次直跳（`EpisodeDramaticBudgetSection.tsx` + `PhilosophyLensOverrideRow.tsx`，经 `applyEpisodeActions` 支持 `null` 清除回退继承）及预检状态（`episodePrecheckPersistence.ts`），支持 `OutlineVisualDirectorStrip` 发起配图提案。
  - **写前就绪阀门与安全删除**：`PreWriteReadinessModal` 驱动 `pre-write-valve.ts` 校验并通过 `episodeWritingBridge.ts` 直达写章链；`OutlineEditor.tsx` 挂接 `registerEditorContentFlush`、`registerPendingEdit`（`id: 'outline-editor'`）与跳转桥 `outlineJumpBridge.ts`，删卷/删集统一走 `SafeDelete` 回收站。
- **故事结构画布（Structure v3 · 四页签 Layout B · `SceneNode`）**：
  - **统一顶栏与四页签工作区**：`StructurePage.tsx`（`data-structure-layout="v3"`）以 `StructureToolbar.tsx` 承载四页签：`stream`（叙事流，含 `StreamToolbar`、`StreamScoreView` 分轨泳道与 `BirdsEyeRibbonView` 鸟瞰条、`StreamPlotlineDrawer` 剧情线抽屉、`StreamPendingTray` 待编排托盘、`StreamCausalOverlay` 因果连线与 `StructureMacroReviewDrawer` 全书体检抽屉）、`flow`（情绪与信息流，`FlowWorkbenchTab.tsx` 内嵌 `EmotionPacingWorkbench` 情绪与节奏双轨台及 `InfoReleaseMatrixPanel` 信息差矩阵）、`time`（故事时序，`LiteraryTimeTab.tsx` 整合三层文学时序卡片、`StoryTimeCanvas` 与 `CalendarRulesDialog`）、`promises`（伏笔与弧光，`PromisesAndArcsTab.tsx` 内嵌 `PromiseLedgerPanel` 三轨伏笔账本与 `ArcsAndDecisionsPanel` / `StoryDecisionsSection` 角色弧光及 ADR 决策台账）。旧双矩阵组件（`NarrativeTimelinePanel` / `ChapterWorkbench` / `EmotionOverlay` / `ForeshadowRadarBand` / `TimelineMinimap` / `ValidationOverlay`）已退役。
  - **分析透镜叠加与结构守卫**：`analysisLensModel.ts` / `AnalysisLensBadges.tsx` 提供情绪、节奏、空间连续性、暗流叠层与反转公平性（`TwistFairnessCard` / `twistFairnessModel.ts`）按需叠加；`stream/sceneGraphGuards.ts`、`streamModel.ts` 与 `useStructurePageHandlers.ts` 承接拖拽归章、因果连线、聚焦横幅（`outlineJumpBridge.ts`）及 `structureStore.ts` 视图状态。
  - **右侧停靠详情栏与编剧工艺卡**：`SceneDetailPane` / `SceneDetailTabs.tsx` 编辑场景元数据、关联角色/地点/伏笔、空间覆盖（`SpatialOverridePopover`）与 `SceneDetailSummaryExtras.tsx`（文学时序/暗流/视觉导演），并通过 `craft` 页签（`SceneDetailCraftTab.tsx` + `sceneCraftBlueprintModel.ts` + `SceneCraftRelationCapGroup.tsx`）可视化编辑分场 `craftBlueprint`（场次权重、单场 `activePhilosophyLens`、极性弧、关系推进上限 `relationAdvanceCap`、舞台潜台词、EP19 `staging.performanceMotivation` 与信息差，经 `mergeSceneCraftBlueprint` 深度合并零丢失），并支持一键转交 `DeepInquiry` 或视觉导演。
- **叙事时间轴（`narrativeTime` 与 `timePlanRef` 双域隔离）**：
  - **结构域 vs 计划域严隔离**：`sceneGraphStructureSchema` 显式剥离 `narrativeTime` 与节点 `timePlanRef`；结构编辑须经 `retainScenePlanState` 在 CAS 校验后原样回填，防静默抹除作者时间计划。
  - **历法、时间锚点与漂移审计**：`CalendarRulesDialog` 维护项目历法，`SceneTimePlanEditor` / `useAuthorTimeEdit` 维护时间锚点与相对偏移；`scenePlanService.ts` 与 `packageBOrdinalDomains.ts` 提供 H/T/POV 边界查询（`runAuthorTimeQuery` 保持 `workId` + `expectedSource` CAS）与漂移检测（`storytime-drift.ts`）。

## 3. 唯一数据真源与权威代码入口

| 层次 | 唯一真源 / 权威文件 | 职责说明 |
|---|---|---|
| 磁盘真源 | `<project>/project.yaml`（`creative_brief` / `creative_preferences` / `outline` / `episode_outlines` / `scene_graph` / `pacing_curve` / `emotion_curve`） | 项目核心结构化字段单一真源；通过 `fieldSyncIpc.ts` 的 `doc.meta.version` CAS 持锁写入 |
| 派生索引 | `<project>/.closure/project.sqlite`（由 `DerivedIndexBus` 投影） | 仅作查询/检索/派生状态缓存，绝非大纲与场景的编辑真源 |
| 共享契约 | `packages/shared-contracts/src/contracts/creative-fields.ts`、`scene-graph-structure.ts`、`pre-write-valve.ts`、`storytime-drift.ts`、`narrative-time/scene-plan.ts`、`screenwritingBlueprint.ts`、`screenwritingContextCompiler.ts` | Zod schema、14 个 `creativeFieldKeys`、编剧蓝图、Tier S+D 编译器与结构/时间域分离守卫 |
| Shell 主进程 | `apps/desktop/client/shell/main/ipc/fieldSyncIpc.ts`、`scenePlanIpc.ts`、`sceneAuthorContext.ts`、`main/narrativeTime/scenePlanService.ts`、`packageBSourceCapture.ts`、`ipc/toolHandlers/{creativeBriefHandlers,screenwritingBlueprintHandlers}.ts` | 字段 CAS 同步、时间计划服务、作者视界捕获、0-LLM 创作观候诊、编剧蓝图 1-Call 原子落盘与自写/热刷卫生 |
| Agent 工具 | `apps/desktop/agent/src/tool/outline-quality-gates.ts`、`scene-graph-dangling-gates.ts`、`dangling-scene-refs.ts` | 大纲质量门、悬空场景引用校验；只读收敛于 `inspect_plot` |
| UI 入口 | `apps/desktop/client/ui/src/features/overview/{OverviewPage,CreativePhilosophySection,PhilosophyProseScaleSummary}.tsx`、`features/outline/{Ch13DualModeStrip,PhilosophyLensOverrideRow,PhaseDetailPane,PhaseBoxScriptBudgetSection,StoryUnitInspectorPane,EpisodeTacticalPane,EpisodeDramaticBudgetSection}.tsx`、`features/editor/OutlineEditor.tsx`、`features/structure/{StructurePage,StructureToolbar,SceneDetailPane,SceneDetailTabs,SceneDetailCraftTab,SceneCraftRelationCapGroup,SceneDetailSummaryExtras,sceneCraftBlueprintModel.ts}.tsx`、`features/structure/{stream,tabs}/*` | 立项总览、6 创作观与文笔标尺只读联动/多尺度透镜编辑、多层大纲、StructurePage v3 四页签工作区（叙事流/情绪与信息流/故事时序/伏笔与弧光）与分场工艺/关系推进上限交互 |

> **关键设计边界**：`outline`（卷纲）管宏观阶段与地图切换前兆，`episode_outlines`（集纲）管单集目标/钩子与写前阀门，`scene_graph`（场景节点）管具体出场与呈现序/故事时双时间轴——三层严禁互相覆盖，删除或跨层重排必须走 CAS 级联清理与 `SafeDelete`。

## 4. 跨模块关联拓扑（最防漏！）

### 吃谁的数据（上游依赖）
- 消费 [Module 02](./02-world-characters-atlas.md) 的 `asset_cards`（地点/角色引用、阶段演化）、`promise_registry`（伏笔雷达带与场景埋/收标记）及 `maps/atlas.json`（场景空间绑定与空间覆盖弹窗 `SpatialOverridePopover`）。
- 消费 [Module 05](./05-cocreation-prose-hindsight-craft.md) 的拆书节奏标尺（`DeconPlotRulerImportDialog`）与 `settings/writing-rules.json`（内容分级轨道决定是否展示成人轨道大纲/场景，`proseScaleCalibration` 经 `PhilosophyProseScaleSummary.tsx` 只读同步至立项总览页）。
- 消费 [Module 06](./06-shell-storage-security-models-ui.md) 的 `withProjectLock`、`SafeDelete` 回收站、`field:sync` CAS 版本与 `pendingEditCoordinator`。

### 喂给谁用（下游消费者）
- 喂给 [Module 04](./04-chapter-chain-worldsim-review.md)（写章链）：`prepareChapterChainSession`、`compileChapterScreenwritingContext`（Tier S+D 编剧契约）、`brief-compiler`、`start_batch` 与 `WorldSim v2`（`buildEpisodeOrderIndex` / `resolveWorldSimEpisodeHorizon`）全部依赖 `outline`（含 `boxScriptBudget`）、`episode_outlines` 与 `scene_graph`（含 `craftBlueprint`）决定本集目标、出场场景、时序锚点与节拍预算；`outline-quality-gates.ts` 同步校验换地图容量标尺与 `boxScriptBudget.characterCausalBridges` / `castCapacityMax`。
- 喂给 [Module 02](./02-world-characters-atlas.md)（空间地图 & 关系图谱）：`SceneNode` 提供空间地图的 `scene` 绑定目标与 `Atlas` 航程/位置对齐（`spatial-plot-alignment.ts`）；`episode_outlines` 的序位决定人物成长阶段与时态事实的 `ordinal`。
- 喂给 [Module 03](./03-leader-skills-deepinquiry.md)（Leader & DeepInquiry）：`inspect_plot` 只读门面向 Leader 与 `DeepInquiry` 活缺口树提供受 H/T/POV 与双轨隔离裁剪的大纲/场景/时间视图。

### 改它时极易漏掉的隐藏牵连点
1. **新增 `creativeFieldKeys` 必须同步多处映射**：除 `creative-fields.ts` 外，须检查 `fieldSyncIpc.ts`、`projectFieldPatches.ts`、`localProjectRepository` 及是否暴露给 `story-sync` / Agent `FIELD_ALIAS`。
2. **改 `SceneNode` 严禁破坏 `narrativeTime` / `timePlanRef` 隔离**：任何结构写路径若绕过 `retainScenePlanState` 或删除已绑定 `timePlanRef` 的节点而不先解绑，会触发 `scene-graph-protected-state` / `scene-graph-bound-scene-removal`。
3. **改 `SceneNode` 地点/角色/伏笔引用必查悬空门禁与空间绑定**：`dangling-scene-refs.ts`、`scene-graph-dangling-gates.ts`、`episodeOutlinesHandlers.ts` / `sceneGraphHandlers.ts` 单锁级联清理以及 `maps/atlas.json` 的 `scene` 绑定（`bindingTargets.ts`）和 `brief-compiler` 都会受影响。
4. **改分集序位或删卷/删集必联动时态与模拟视界**：`WorldSim v2` 依赖 `episode_outlines` 有序序列计算 `horizon`，且 UI 删除必须走 `SafeDelete` 同步清理回收站清单与 `project_temporal_facts` 区间；`outlineDepth === 'skeleton'` 仍须经 `evaluatePreWriteReadinessValve` 统一校验，不可直接跳过总纲冲突与主角卡检查。
5. **双轨、POV 与 Bug A–C 读面保真不可回退**：公开轨 `runAuthorPlanRead` / `runAuthorPlanPreview` 遇 `adult-track-restricted` 必须 Fail-Closed，非 `'author'` POV 严禁透出未来分集/隐藏揭示；`creativeBriefHandlers.ts` 须接纳 `creative_philosophy` 与全量立项字段、`overview`/`episodes` 读面保留 `creative_preferences`/`pinnedCraftGuideIds` 与完整结构化分集、`scene_graph` `chapterTimeHorizon` 保留非剧透 `craftBlueprint` 同时隔离未来场次；`sceneGraphActionSchema` 写动作须保持 `lineId → lineTags` 与 `episode_id → episodeId` 规范化。

## 5. 不可破不变量与机械门禁

- **权威硬契约**：
  - [creation-loop-and-tools-contract.md](../agent/creation-loop-and-tools-contract.md)（`inspect_plot` 只读门面、H/T/POV 与双轨裁剪、写章链单源输入、P0-08 单锁级联清理）
  - [storage-lifecycle-bundle-contract.md](../shell/storage-lifecycle-bundle-contract.md)（`project.yaml` 持锁 CAS 写、`SafeDelete` 删卷/集、`loadProject` 纯读零副作用）
  - [security-vault-sandbox-contract.md](../shell/security-vault-sandbox-contract.md)（`00000` 沙盒禁写、全龄/R18 双轨 Fail-Closed）
  - [data-flow.md](../core/data-flow.md)（结构化字段从 `project.yaml` 到派生索引与写章链的单向数据流）
- **核心定向测试命令**：
  - `pnpm --filter @closure/desktop-shell exec vitest run test/narrativeTime/sceneGraphStructureIpc.test.ts test/narrativeTime/scenePlanIpc.test.ts test/narrativeTime/scenePlanTimeQuery.test.ts test/sceneGraphHandlers.test.ts test/wave19bSchemaAndCompiler.test.ts test/wave21aPhilosophyLensAndCompiler.test.ts`
  - `pnpm --filter @closure/desktop-agent exec vitest run test/creationLoopContract.test.ts`
  - `pnpm --filter @closure/desktop-ui exec vitest run test/wave19cStructureOutline.test.ts test/wave21bPhilosophyAndProseOrderUi.test.tsx test/sceneDetailPane.test.tsx`
  - `pnpm --filter @closure/desktop-shell exec vitest run test/securitySurface.test.ts`
