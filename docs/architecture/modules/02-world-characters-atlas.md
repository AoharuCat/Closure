# Module 02：设定集、人物卡、关系图谱、伏笔账本与空间地图引擎

> **L2 按需深潜参考卡** · 覆盖 8 类设定卡与自定义 Schema（`asset_cards` / `fieldSpec` / `card-schema.yaml`）、称呼与成长曲线、人物关系图谱（`relationship_graph`）、伏笔承诺账本（`promise_registry`）与空间地图引擎（`maps/atlas.json` / `SpatialAtlas`）。

## 1. 一句话定位 & 解决的核心问题

将长篇世界的静态实体档案（8 类设定卡 + 自由扩展字段）、实体关系网络、跨章伏笔承诺与二维空间地理拓扑统一为**单源、分轨、带时间视角（H/T/POV）隔离**的知识底座，避免设定散落在多份文本中产生双真相源、人物 OOC/称呼串台、伏笔烂尾与空间瞬移漏洞。

## 2. 核心功能语义清单

- **设定集与 8 类 Typed 设定卡（`asset_cards` + `settings/*.md`）**：
  - **8 类判别联合卡**：`character` / `location` / `prop` / `organization` / `rule` / `visual_motif` / `lore` / `golden_finger`，均采用 `discriminatedUnion`（per-type 字段全 `.nullish()` 容忍 LLM 输出 `null`），保留 `details` 自由 KV 表、`authorProfile.domain`（`initial`/`planned`/`unspecified` 区分作者规划与正文事实）与 `legacyFields` 只读迁移留痕。
  - **卡级锁与声明式表单**：支持 `core_identity`/`full_card` 锁（AI 通道严禁解锁、降级或借 `revert_ai_supplement` 绕过）；`fieldSpec.ts` 声明 8 类卡渲染规格并与 `creative-fields.ts` 做双向对拍测试。
  - **人物专有维度**：`CharacterTierStudioSection`（人物深度分档）、`CharacterNamingProfileSection`（`namingProfile` 12 字段称呼矩阵/语源/序列与 5 维撞名体检 `nameAudit.ts`）、`EvolutionStagesSection`（分阶段演化 `card-stage-resolver.ts`）、`MasqueradeIdentitySection`（伪装/表里身份）、`CharacterIdleActionsSubblock`（三态待机微动作 + `socialMask`/`ironicProp`）与受保护核字段 **`dramaticBone`**（人物三骨相：生理/社会/心理/戏剧缺陷/核心需要，写入受 `PROTECTED_CORE_FIELD_PREFIXES` 保护并经 `screenwritingBlueprintHandlers.ts` 原子提交，已于 `fieldSpec.ts` 声明 `dramaticBone` 分组 5 字段并受 `fieldSpec.schemaCrossCheck.test.ts` 双向对拍守护）。
  - **成长曲线、四拍弧光与卡体解耦**：`growth_curve` / `arc_registry` 独立存放不塞入静态卡体；`GrowthCurveFourBeatEditor.tsx` 挂载于 `CharacterTierStudioSection.tsx` 可视化编辑 `fourBeatJourney` 四拍旅程（严守 `growth_curve` 字段锁与 `00000` 沙盒只读门禁）；`CardTemporalEvidenceSection` 只读回溯正文时态证据；金手指含 `SuppressionArcSection`（压制弧），地点卡挂接 `LocationAtlasMiniCard`。
  - **一等公民自定义 Schema（`.closure/setting/card-schema.yaml`）**：`CardSchemaDrawer` / `CustomSchemaFieldsSection` 支持自定义类目与 8 种控件（`text`/`multiline`/`number`/`select`/`chips`/`boolean`/`gauge`/`card_ref`），声明 `promptTier`（`core`/`scene_brief`/`tool_only`）、锁策略与 `public`/`author_only` 密级。
  - **`tier` 核/微分类、前缀编译与 Markdown 散文设定**：`character`/`golden_finger`/`rule` 默认 `core`、其余默认 `micro`（Agent 标注与用户 pin 覆盖），经 `compileSettingPrefix` 纯函数装配稳定前缀（受 128K 预算与 POV/双轨隔离约束）；`SettingDocsList` 管理 `settings/*.md`（frontmatter `ratingScope`/`author_only` 护栏，纳入 `settingMdIndexer.ts` 索引）。
  - **`settings/*.md` 段级盲引用锁与句级微创补丁护栏**：`setting-md-section-lock.ts`（零依赖、64-bit CSPRNG 令牌与私有 `WeakMap` 封存）支持注释围栏锁（含嵌套与未闭合 Fail-Closed）、围栏代码块免疫、标题锁、整文锁及 `inline_author_only` 盲引用保护，且 **`AUTHOR_ONLY`/`ADULT_ONLY` 判定恒先于 `LOCKED`**、`update_meta` 禁改受保护元数据、`sanitizeIndexableTextForScope` 末尾剥离锁标签使 `settingMdIndexer.ts` 零改动兼容；`setting-md-surgical-guard.ts` 强制 `oldText <= 256`、禁跨行、`<= 60%` 覆盖率、快照并行定位防重叠、反令牌引用与反锁/受限标签注入。
  - **纯 AST 零代码声明式设定/阶段门控（`setting-gate-rules.ts`）**：零 `eval`/`Function`/`new RegExp` 且防原型污染（阻断 `__proto__`/`prototype`/`constructor`），为 `asset_cards` 增加 `activationGates`（同步登记 `LOCK_META_PROTECTED_PREFIXES` 锁保护与 `fieldSpec.schemaCrossCheck.test.ts`）并为 `cardEvolutionStageSchema` 增加 `activationCondition`/`activationGates`，支持 `table.rowKey.col`/`table.col`/`col` 跨表只读寻址与 10 个只读函数；`setting-prefix.ts`、`card-stage-resolver.ts` 与 `narrativeReadQualification.ts` 严格守序 **`allowAdult` 剥离 → `POV` / 未来章反剧透 → AST 门控求值**，全龄轨引用成人表与不存在表产出完全一致（零存在性侧信道）。
  - **自定义世界系统表紧凑速写、逐条容错、自动对齐与世界沙盘工作台（`world-custom-tables-shorthand.ts` · `WorldSandboxPage.tsx`）**：`projectTableSchemaShorthand` / `parseTableColumnsShorthand` 实现 6 原语（`num`/`str`/`bool`/`enum`/`list`/`calc|prog`）与 9 类列 100% 无损互转（接入 `world_table_define` `columnsShorthand`、`query_world_tables` `[schema]` 头与 `story-sync-agent` 紧凑投影）；`applyCustomTableMutation` 默认 `tolerant_clamp` 仅对 `bounded_meter`/`cooldown_timer`/显式有界 `number` 自动钳位并逐条隔离坏条目（`currency` 透支、`locked`、`cooldown`、`monotonic`、`assertion` 等硬红线恒定单条拒收进 `rejectedOps`，`closure_world_custom_delta.op_json` 仅写 `appliedOps` 保回放一致；`strict` 或含 `upgrade_schema` 强制原子严拒）；`upsertCustomWorldTable` 改表结构自动调 `conformTableRowsToDef` 无损对齐存量行并写可回滚 `source: 'schema_conform'` delta；旧 `SettingPage` 重复 `tables` 页签（`SettingTablesTabHost.tsx`）已退役，统一收口至一级全页 **`WorldSandboxPage.tsx`** Tab 3「数值与规则表」（`TablesWorkbenchTab.tsx` / `QuickShorthandTableDialog.tsx`）。
  - **独立「世界沙盘」全页（`WorldSandboxPage.tsx` · `ActivePage: 'world_sandbox'`）**：晋升为一级主工作区页面（4 页签：`undercurrent` 幕后动向〔`UndercurrentTab` / `ActorPlansColumn` / `FactionClocksColumn` / `StarterPackDialog`〕、`epistemic` 人物信息差〔`EpistemicTab` / `EpistemicAlertsRail` / `EpistemicMatrixTable`〕、`tables` 数值与规则表〔`TablesWorkbenchTab` / `CompactSystemDataTable` / `QuickShorthandTableDialog`〕、`state` 变化记录〔`ChangeLogTab` / `SubjectSnapshotPane`〕），支持从 Atlas 反向定位（`atlasHostTarget.host === 'worldState'`），`00000` 示范书经 `showcaseWorldLedgerSeed.ts` 读取 `.closure/showcase-world-seed.json` 纯内存只读演进种子开箱展示。
  - **角色认知硬门控与时态时间差联动（`epistemic-gating` · `epistemic-partition`）**：五轴认知补丁支持 5 级单调获取优先级（`ACTOR > WITNESS > INFERRED > HEARSAY > RUMOR_FALSE`，`source === 'amendment'` 恒定作者最高覆写权，无 `epistemicMeta` 存量 100% 沿用 LWW 且零生成 `__epistemicTiers`/`__conflictRumors` 内部键，分段 checkpoint 折叠满足结合律），含跨桶 `/knows/` vs `/misunderstands/` 仲裁与 `RUMOR_FALSE -> ACTOR/WITNESS` 旧谣言归档至 `conflictRumors[]`（单路径去重上限 8），由 `acceptedCognition.ts` 同组冲突裁决透传；`computeTemporalCognitionLag` 遍历 `project_temporal_facts` `supersedesFactId` 替代链（防环上限 32、章节序防剧透、全龄物理剥离 `adult_only`、空账本自动降级 `world_patch_fallback`）计算 NPC 过期认知时间差。
- **人物关系图谱 v2（`relationship_graph` · `characterGraph`）**：
  - `CharacterGraphWorkspace` 整合 `CharacterGraphTopBar`（图谱/关系表 `graph`/`table` 双视图与透镜/搜索）、`CharacterRosterSidebar`（花名册与孤立角色收纳）、`CharacterGraphStage` + `GraphCanvas`（Cytoscape 引擎）、`CharacterRelationsTableView`、`CharacterDetailDrawer`（`RelationshipDetail` / `RelationshipPath` / `ActorChessDetail`）、自定义头像（`avatarStudio.ts`）与导出（`characterGraphExportIpc.ts`）；采用 `engine/graphLayoutEngine.ts`（零 `Math.random()` 确定性多连通分量分层布局）、`engine/nodeCardSvg.ts`（动态采样主题 Token 的 2× HiDPI SVG 分级卡）与 `engine/avatarDataUri.ts`（每帧 3 张异步圆形头像 Data-URI 编码缓存）。
  - 严格以 `relationship_graph` 为唯一作者编辑真源；`CardForm` 仅按 `cardId ↔ nodeId` 只读投影展示，禁经整卡保存绕过关系授权；支持按 H/T/POV 历史快照与双轨（`getDualTrackSnapshot`）过滤。
- **伏笔承诺账本（`promise_registry` · `foreshadow`）**：
  - `ForeshadowWorkspace` / `PromiseDetailPane` / `PromiseArrangementEditor` 管理每条伏笔的埋设（plant）、推进排期（`arrangements` + `beats`）与回收兑现（`occurrences`），支持场景标记（`ForeshadowSceneMarkers`）、甘特进度（`ForeshadowGanttChart`）与卷末复盘对接（`volumeRetrospectiveEngine.ts`）。
  - `project.yaml:promise_registry` 为唯一可编辑真源，SQLite `project_foreshadow_items` 仅为只读派生投影。
- **空间地图引擎（`maps/atlas.json` · `SpatialAtlas`）**：
  - `AtlasCanvas` / `AtlasEditor` 支持多尺度地图、楼层（`floorId`）、区域/地标对象与连通路径编辑，具备经典线性 Undo/Redo（`resolveAtlasLinearHistoryStacks`）、局部 ref 化相机（`atlasCameraStore.ts`）、程序化地形生成（`generation.ts`）、跨项目归档采纳（`AtlasArchiveAdoptionPanel` / `archiveAdoption.ts`）与冲突收件箱（`syncAutoReflow.ts` / `syncConflictInbox.ts`）。
  - `geography-dijkstra.ts` 与 `travel-calibration.ts` 计算两点通行耗时与合理性；支持双向绑定地点卡（`location-card`）与场景节点（`scene`），并提供按角色/读者视角的空间认知过滤（`AtlasContextSelection`）；`00000` 沙盒经 `createShowcaseReadonlyNativeAtlas` 纯读零落盘。

## 3. 唯一数据真源与权威代码入口

| 层次 | 唯一真源 / 权威文件 | 职责说明 |
|---|---|---|
| 磁盘真源 | `<project>/project.yaml`（`world_setting` / `asset_cards` / `relationship_graph` / `promise_registry` / `growth_curve` / `arc_registry` / `info_release_map`）、`.closure/setting/card-schema.yaml`、`settings/*.md`、`maps/atlas.json` | 所有静态设定、关系、伏笔与空间拓扑的权威落盘位置 |
| 派生投影 | `<project>/.closure/project.sqlite`（`project_foreshadow_items`、`project_temporal_facts`、向量切片、SDK-NWM 实体图） | 只读查询与增量索引投影，禁直接覆盖 `project.yaml` 真源 |
| 共享契约 | `packages/shared-contracts/src/contracts/creative-fields.ts`、`card-schema.ts`、`card-stage-resolver.ts`、`setting-prefix.ts`、`setting-gate-rules.ts`、`world-custom-tables.ts`、`world-custom-tables-shorthand.ts`、`character-graph.ts`、`screenwritingBlueprint.ts`、`screenwritingContextCompiler.ts`、`atlas-workspace.ts`、`epistemic-gating.ts`、`epistemic-partition.ts`、`setting-md-section-lock.ts`、`setting-md-surgical-guard.ts`、`packages/shared-contracts/src/atlas/*` | 8 类卡 Zod 定义、自定义 Schema、纯 AST 设定/阶段门控、自定义系统表速写与对齐、`dramaticBone`/在场角色微圣经、前缀编译器、认知门控/时态分舱、Markdown 段锁与句级护栏、空间拓扑与 Dijkstra 算法 |
| Shell 主进程 | `apps/desktop/client/shell/main/characterGraph/*`、`main/atlas/*`、`main/foreshadow/*`、`main/db/{settingMd,worldPatchEpistemicCodec,projectLedgerTemporalLag,worldCustomTablesRepository,narrativeReadQualification}.ts`、`main/narrativeTime/acceptedCognition.ts`、`main/ipc/{assetIpc,promiseWorkspaceIpc,worldIpc,showcaseWorldLedgerSeed}.ts`、`main/ipc/toolHandlers/{settingMdSurgicalGuardBridge,worldStateHandlers}.ts` | 原生关系/地图/伏笔命令执行、`00000` 世界账本纯内存种子、自定义表对齐/容错落盘与只读资格裁剪、Markdown 段锁解析与微创护栏桥接、认知元数据编解码与只读替代链加载、双轨鉴权与 `00000` 只读隔离 |
| Agent 工具 | `apps/desktop/agent/src/tool/card-schema-tools.ts`、`atlas-edit.ts`、`atlas-sync.ts`、`atlas-tools.ts`、`safe-entity-rename.ts` | 写侧经受控命令与原生审批；全量只读收敛于 `recall_story` / `inspect_world` / `inspect_atlas` |
| UI 入口 | `apps/desktop/client/ui/src/features/setting/{SettingPage.tsx,CharacterTierStudioSection.tsx,GrowthCurveFourBeatEditor.tsx,fieldSpec.ts}`、`features/world-state/{WorldSandboxPage.tsx,undercurrent/*,epistemic/*,tables/*,history/*}`、`features/characterGraph/{CharacterGraphWorkspace,CharacterGraphTopBar,CharacterRosterSidebar,CharacterGraphStage,CharacterRelationsTableView,CharacterDetailDrawer}.tsx`、`features/characterGraph/engine/{graphLayoutEngine,nodeCardSvg,avatarDataUri}.ts`、`features/foreshadow/ForeshadowWorkspace.tsx`、`features/atlas/AtlasCanvas.tsx` | 设定卡声明式表单（含 `dramaticBone` 5 字段与四拍成长曲线）、一级全页世界沙盘（4 页签含速写建表工作台）、关系图谱 v2（确定性布局 + 2× SVG 卡片 + 双视图）、伏笔工作台与地图画布 |

> **关键设计边界**：
> - 静态身份进 `asset_cards`（story-start 快照），成长轨迹进 `growth_curve`/`arc_registry`，实体关系归 `relationship_graph`，伏笔排期归 `promise_registry`，空间拓扑归 `maps/atlas.json`，演进状态归五轴世界账本与 `WorldSim`。
> - 严禁把动态状态或关系塞回设定卡体制造双真相源；`authorProfile.domain`（`initial`/`planned`）绝不等同于已接受正文中的当前事实。

## 4. 跨模块关联拓扑（最防漏！）

### 吃谁的数据（上游依赖）
- 消费 [Module 01](./01-conception-outline-structure.md) 的 `episode_outlines`（计算 `targetOrdinal` 阶段演化与时间视界）与 `scene_graph`（作为地图 `scene` 绑定目标与伏笔场景锚点）。
- 消费 [Module 06](./06-shell-storage-security-models-ui.md) 的 `EffectiveRatingTrack`（全龄/R18 整卡与内联块过滤）、`withProjectLock`、`SafeDelete` 与 `DerivedIndexBus`。

### 喂给谁用（下游消费者）
- 喂给 [Module 04](./04-chapter-chain-worldsim-review.md)（写章链 & 审稿 & 同步）：`compileSettingPrefix` 与 `compileChapterScreenwritingContext`（Tier D `OnStageCharacterMicroBible`）直接装配 Director/Writer 稳定前缀与在场角色微档案；`card.dramaticBone` 作为 `WorldSim v2` `actorAgendaDriver.ts` 的二级动机回退；`maps/atlas.json` 喂给 `brief-compiler`（空间位置与通行校准）和 `multi-review`（空间合理性审查）；`promise_registry` 喂给写前重要度评估与 E4 回收检测；写后 E1 经 `relationship_graph_apply` 回流新关系，`atlas_sync_apply` 经原生复核回流地图变更。
- 喂给 [Module 01](./01-conception-outline-structure.md)（结构画布）：`asset_cards` 与 `promise_registry` 驱动 `PromisesAndArcsTab` / `PromiseLedgerPanel`、`SceneDetailPane` 选择器与 `SpatialOverridePopover`。
- 喂给 [Module 03](./03-leader-skills-deepinquiry.md) & [Module 05](./05-cocreation-prose-hindsight-craft.md)：经 `recall_story` / `inspect_world` / `inspect_atlas` 供给 Leader、DeepInquiry 与行内协创（角色悬停百科 & `assetCardTerms` 防误判人名）；`SettingVisualMorphStrip` / `avatarStudio` 衔接生图工作台。

### 改它时极易漏掉的隐藏牵连点
1. **改 8 类设定卡任意字段必同步 4 处**：`packages/shared-contracts/src/contracts/creative-fields.ts` → `apps/desktop/client/ui/src/features/setting/fieldSpec.ts`（否则双向对拍单测 `fieldSpec.schemaCrossCheck.test.ts` 立刻红灯）→ `packages/shared-contracts/src/contracts/setting-prefix.ts`（决定是否进入 `CORE_FIELD_SPEC` 核心前缀）→ 10 语 YAML 字段标签与 `isAdultOnlyAssetCard` 单源过滤口径。
2. **改地图 `maps/atlas.json` 结构或绑定必牵连 4 处**：写章链 `brief-compiler` 与 `multi-review` 空间核验、`SceneNode` 的地点引用与 `spatial-plot-alignment.ts`、`nativeAtlasSyncReview.ts`（`atlas_sync_apply` 同父授权与工作台执行态验签）以及 `00000` 沙盒纯读入口 `createShowcaseReadonlyNativeAtlas`。
3. **改人物关系严禁走整字段覆盖**：必须走 `characterGraph/commands.ts`（`relationship_graph_apply` / undo / reconcile），且全龄轨写入/读取成人角色关系必须零 `already-exists` 存在性预言机；删除角色卡与关系的级联清理须先写 `relationship_graph` 再写 `asset_cards`（防 `relation-card-unavailable`）。
4. **改伏笔/实名/删除必维护派生一致性**：实体改名走 `safe_entity_rename` 三类围栏并同步保护目标卡 `TARGET_CARD_SKIP_KEYS`；删卡或降全龄需同步处理 `SettingPage` 选中态清零、`worldCustomTablesRepository` `ownerSubjectId` 拦截、`graphRag/threeWayProductionBridge.ts` 实体物化与 `project_foreshadow_items` 投影刷新。
5. **自定义 Schema 与 `world_setting` 边界**：`card-schema.yaml` 自定义类目必须走 `normalizeCardCategoryId`（兼容历史空格键）并在全龄轨经 `sanitizeCardSchemaForTrack` 剥离 `adultOnly` 类目；`WorldConstitution` 属于项目级硬红线，勿与单条 `rule` 设定卡混写。
6. **改认知优先级或 `settings/*.md` 锁定规则必守全链路一致**：修改 `epistemic-gating.ts` 仲裁/内部键必同步核验 `world-state-reduce.ts`、`cognition.ts`、`acceptedCognition.ts` 与 `writing-memory.ts`（剥离双下划线键）；修改 `setting-md-section-lock.ts` / `setting-md-surgical-guard.ts` 必同步核验 `settingMd.ts`、`settingMdHandlers.ts`、`storySyncHandlers.ts` 与 `settingMdBlindSync.ts`，严禁弱化 `AUTHOR_ONLY`/`ADULT_ONLY` 先于 `LOCKED` 顺序。
7. **改自定义表速写/容错或设定 AST 门控必守安全与回放底线**：`world-custom-tables-shorthand.ts` 严禁静默 Clamp 货币透支/`locked`/冷却/单调/断言，`closure_world_custom_delta.op_json` 必须只落 `appliedOps`；`setting-gate-rules.ts` 严禁引入 `eval`/动态正则，双轨与 POV/未来反剧透剥离恒先于门控求值。

## 5. 不可破不变量与机械门禁

- **权威硬契约**：
  - [asset-card-model.md](../core/asset-card-model.md)（静态/动态不双写、`details` 零 migration、per-type `.nullish()`、`tier` 归 LLM 判定）
  - [creation-loop-and-tools-contract.md](../agent/creation-loop-and-tools-contract.md)（`recall_story` / `inspect_world` / `inspect_atlas` 统一只读收口、`source-changed` 透传、P0-03 AI 禁破锁）
  - [security-vault-sandbox-contract.md](../shell/security-vault-sandbox-contract.md)（`isAdultOnlyAssetCard` 单源、全龄轨零存在性预言机、`00000` 只读零落盘）
  - [storage-lifecycle-bundle-contract.md](../shell/storage-lifecycle-bundle-contract.md)（`promise_registry` 单真源、时态区间清理与 `DerivedIndexBus` 写前脱敏）
- **核心定向测试命令**：
  - `pnpm --filter @closure/shared-contracts exec vitest run tests/epistemic-gating.test.ts tests/epistemic-partition.test.ts tests/settingMdSectionLockAndSurgicalGuard.test.ts tests/settingGateRules.test.ts tests/worldCustomTablesShorthandAndConform.test.ts tests/cognition.test.ts`
  - `pnpm --filter @closure/desktop-ui exec vitest run test/fieldSpec.schemaCrossCheck.test.ts test/fieldSpec.fieldKeys.test.ts test/wave19cCharRulesInlineAi.test.ts`
  - `pnpm --filter @closure/desktop-shell exec vitest run test/atlasAgentConsumer.test.ts test/atlasArchiveCodec.test.ts test/atlasSceneCapture.test.ts test/settingMdLockGuard.test.ts test/p1CustomTablesShorthandAndConform.test.ts test/projectLedgerTemporalLag.test.ts test/acceptedCognition.test.ts test/securitySurface.test.ts`
  - `pnpm --filter @closure/desktop-agent exec vitest run test/characterNamingAutoTrigger.test.ts`
