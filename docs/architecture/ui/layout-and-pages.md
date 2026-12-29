# 页面与布局 - 顶层页面 / 工作区布局 / 状态模型

> Closure `@closure/desktop-ui` 页面与工作区布局（0.5.0 基线）。源码：`app/App.tsx` + `pages/` + `widgets/layout/WorkspaceLayout.tsx` + `features/{top-bar,side-nav,bottom-panel,status-bar,command-palette,onboarding,writing,characterGraph,editor}/`。组件树见 [component-hierarchy](component-hierarchy.md)，交互与性能硬契约见 [design-system](design-system.md) §19。

## 顶层页面与全局引导

| 页面 / 全局壳 | 组件 | 触发 |
|---|---|---|
| 欢迎 / 项目页 | `pages/projects/ProjectsPage.tsx` | 无打开项目（已重构欢迎视觉，去彩绘 Emoji，统一 `<FluentIcon>`） |
| 工作区 | `pages/workspace/WorkspacePage.tsx` | 已打开项目（内含 `WorkspaceLayout`） |
| 新用户引导 | `features/onboarding/GuideHub.tsx` → `OnboardingStage.tsx` | 首次启动自动进入或从帮助/欢迎页重开（4 步向导：`Step1AppearancePersona` → `Step2ModelConnect` → `Step3FeatureShowcase` → `Step4LaunchShowcase`） |

- **项目页**：管理最近项目 / 新建项目 / 打开本地目录 / 示范书沙盒入口 / 用户信息；进入自动刷新最近列表（目录不存在移除，`project.yaml` 已改同步卡片信息）。
- **10 语 UI 切换器双入口与 `<html lang>`**：
  - 入口 1：`设置 › 通用`（`SettingsDialog` 常规语言选择器，支持跟随系统 + 官方 10 语）；
  - 入口 2：新用户引导页 `OnboardingStage` 右上角地球图标菜单（`MenuItemRadio` 覆盖 `LOCALE_REGISTRY` 全部 10 语，实时切换不丢向导步骤）；
  - 切换语言后由 `ClosureFluentProvider` 在 layout effect 同步 `document.documentElement.lang = getLocaleMeta(resolvedLocale).htmlLang`，并由 `useI18n` 按需懒加载对应预编译语言分包。
- **新用户引导防 AGY 自动配置跳步**：`useAntigravityAutoProvision` 自动探测/配置本地 AGY CLI 凭据时，**不得绕过用户步骤判定把引导从 1/4 自动跳到 4/4**；向导状态判定区分用户主动配置与后台自动发现（`hasUserConfiguredModelKeys`），且示范书沙盒（`00000`）下自动配置为只读跳过。
- **设置 › 模型、视觉与研究受管工具配置（`StudioServiceSettingsPage.tsx` / `StudioDictionarySettingsPage.tsx` / `ManagedToolsSection.tsx`）**：支持本地引擎（`llama-server` / ONNX EmbeddingGemma 2 / Reranker 资源管理与按需待机）与 AGY CLI（`3B-1 + 3C` 自动发现模型）、OpenRouter / Google / ChatGPT 等多提供方统一管理与连接诊断；`StudioServiceSettingsPage.tsx` 的 `handleSaveService` 必须包含 `catch` 分支，复用 10 语键 `t('settings.modelSaveRejected')` 经 `setServiceNotice({ intent: 'error', ... })`（`role="alert"`）呈现保存报错并复位保存态，严禁未捕获拒绝或静默无反馈；`StudioDictionarySettingsPage.tsx`（Round 10）按主进程 `downloadAvailable`/`calibrationStatus`/`executableReady` 诚实呈现可选本地视觉工具状态——当 `downloadAvailable === false || calibrationStatus === 'pending_sha256_calibration'` 时显示「校验和待校准」徽标与说明、禁用下载按钮并在事件与渲染双端阻断手填 `downloadUrl`/`sha256` 表单；旧版未解压归档（`installed && executableReady === false`）提示「需重新安装」清理引导；`features/research-settings/ManagedToolsSection.tsx`（Round 12）同步对齐主进程 Windows Whisper 诚实探测状态——当 `canDownload === false`（无本地 `whisper-cli.exe` 且无外部 SHA-256 校准）时隐藏必败下载按钮并展示 10 语手动安装/定位指引（`researchSettings.toolWhisperManualGuide`）、本地路径选择与 `installCommand`；当已有二进制仅缺离线模型（**`whisperNeedsModelOnly`**，覆盖 `custom`/`system`/`managed` 已有可执行文件并排除 `state === 'error' && source === 'custom'` 损坏路径）时展示 warning 缺模型徽标与「一键补齐离线模型」（`researchSettings.toolDownloadWhisperModel`）主按钮。

## 工作区布局（IDE 风格）

```
┌─────────────────────────────────────────────────────────┐
│ TopBar（自定义标题栏 + 菜单 + 状态/通知 + 窗口控制）        │
├──────┬──────────┬──────────────────────┬────────────────┤
│ Side │ 左侧面板  │ EditorArea           │ Agent Panel    │
│ Nav  │ (互斥 /   │  ─ 文件编辑模式      │ (全高独立,     │
│      │  浮层抽屉)│    或 ActivePage 视图 │  可拖拽/收起)  │
│      │          ├──────────────────────┤                │
│      │          │ BottomPanel (可折叠)  │                │
├──────┴──────────┴──────────────────────┴────────────────┤
│ StatusBar（常驻）                                         │
└─────────────────────────────────────────────────────────┘
```

- **TopBar 1440px 响应式零裁切、通知中心收口与「编辑 → 撤销/重做」真实命令桥接**：
  - 自定义标题栏在 1440px 及标准宽窗下保持菜单、项目标题与右侧动作按钮零裁切（菜单按钮使用双类特异性覆盖 Griffel 默认 `min-width`，溢出文案省略并去除重复 `title` 属性）。
  - **通知中心（`NotificationCenter`）去噪与已读闭环**：点开铃铛且 `unreadIncidents > 0` 时自动调用 `mark-read` 消除过期未读红点；静默 `purpose === 'basic'` 遥测（非失败/非删除待决）不进入通知中心列表、Tab 与顶栏计数（保留于 `PrivacySettingsPage`）；异常列表隐藏 `failureKind === 'unknown'` 的「归类：待归类」并支持单条消隐（`clear-notifications` 传 `incidentId`）；单条删除动作采用中性次级样式，`available`/`received` 状态胶囊改用语义成功 token，非 macOS 下弹层右缘对齐窗口右侧而非骑跨总览与 Agent 面板分隔线。
  - `TopBar`「编辑 → 撤销/重做」（`dispatchEditCommand`）展开菜单前捕获原聚焦可编辑元素（`menuTriggerPrevActiveRef`），路由顺序为：原生文本输入走聚焦 + `document.execCommand('undo' | 'redo')`；富文本优先走 `editorCommandSlice` 的 Tiptap 历史桥接（`registerTiptapHistoryHandler` / `runEditorHistoryCommand`，由 `TiptapEditor.tsx` 挂载登记并直接调用 `editor.commands.undo()/redo()`），未命中时再回退 `document.execCommand` 或 `store.undoField()/redoField()`；**严禁构造同时置位 `ctrlKey: true` 与 `metaKey: true` 的合成键盘事件**。
- **Agent Panel 独立于 BottomPanel**：从顶部到窗口底部全高，不受 BottomPanel 高度影响；SideNav「工作台」按钮 toggle。BottomPanel 在所有页面下方可展开（`output` / `tasks` / `lint` 三 tab）。
- **SideNav 分组自上而下**（`features/side-nav/navItems.ts` + `SideNav.tsx`）：工作区（工作台 toggle）→ 创作（总览 / 大纲 / 结构 / 文风规则 / 写作）→ 资料与设定（`primaryLibraryItems`：设定 / 人物关系图 / 世界图册，严守相邻序）→ **更多工具**（默认折叠、激活组内页时自动展开的 `<SpringCollapse>` 扩展组：`extendedNavItems` 含材料 / 拆书 / 手艺 / 视觉工作室 `image_gen` / 资产库；折叠图标栏保留悬停向右生长露出标签文字）→ 侧栏（资源管理器 / 搜索 / 版本历史 / 世界状态）；底部设置。可手动展开/收为 48px 图标栏；没有用户选择时才用响应式默认。页面项 → `setActivePage`，侧栏项 → `setActiveSidebarPanel`。
- **左侧面板互斥（`activeSidebarPanel`）**：`explorer` → `ProjectTree` / `search` → `SearchPanel` / `timeline` → `TimelinePanel`（版本历史铁路图；`handleCheckout`、`handleCreateBranch`、`handleRestoreVersion` 与 `handleCreateNode` 统一复用 **`flushAndGuardUnsavedEdits`** 调用 `flushAllBeforeSaveOrCommit({ restoreFocus: false })` 并严格校验 `saved.failed` / `saved.participantFailures` / `saved.pendingEditFailures` / `saved.error` 与 `hasUnsavedProjectChanges() || hasPendingEdits()`，任一失败即弹错中止、绝不继续切分支或调 `discardCloseSaveParticipants()` / `discardUnsavedChangesForGitCheckout()` 丢稿）/ `world` → `WorldStatePanel`（「时点 / 主体」分段 + 下钻）。
- **写作页左侧 `版本历史` / `搜索` 抽屉浮层零遮挡**：
  - 写作页自带左侧章节列（164–196px），`WorkspaceLayout` 在 `activePage === 'writing' && mainView === 'page'` 时向 `deriveWorkspaceLayout` 注入 `writingExtraFloor = 196`，避免 1440px 下打开二级侧栏时与章节列 / 主编辑区挤压叠压，自动走高层级浮层抽屉（`sidebarOverlayOpen` + `.workspace-sidebar-backdrop`）。
  - 浮层由 `panelsSlice.sidebarRevealSeq` 显式计数驱动：仅用户主动打开动作（SideNav / TopBar / `Ctrl+B` / CommandPalette / ChainOutcome / Atlas 跳转）递增计数才拉起浮层，持久化恢复或裸 `setState({ projectTreeOpen: true })` 不复活浮层；支持 **`Esc` 关闭**、点击遮罩关闭、以及切项目 / 关闭侧栏 / 空间足以停靠时的自动同步收口。
- **全局零 DOM 改动悬停省略号滚屏（`hoverEllipsisScroll`）**：
  - 由 `ClosureFluentProvider` 一次性调用 `installHoverEllipsisScroll(document)` 挂载，样式在 `shared/styles/components/ellipsis-marquee.css`。
  - **严禁在 React 托管子树内注入包裹 `<span>`**（防破坏 React reconciliation）：仅在溢出的纯文本叶子节点上临时切换 `.closure-marquee-active` 并用 `requestAnimationFrame` 驱动原生 `scrollLeft`（hover 延迟 240ms、40px/s 平滑滚动、首尾停顿）；当减少动态开启（`isReducedMotion()`）或宿主为图文混合容器时，回退至挂在 `document.body` 的单例 `.closure-acrylic` 浮层提示。
- **内容层**：主区与工作台是 `.closure-layer` 卡（框架之上内缩 4px），`.workspace-row` 底铺 `--chrome-fill`，材质 / 壁纸态主区改用 `--layer-on-chrome` 补偿，四周间隙与框架同色。状态栏右端常驻命令面板按键提示。

## ActivePage 模型（中间内容区）

```ts
type ActivePage =
  | 'overview' | 'outline' | 'novel' | 'script'
  | 'image_gen' | 'assets' | 'structure' | 'setting'
  | 'materials' | 'craft' | 'decon' | 'writing'
  | 'writing_rules' | 'character_graph' | 'world_map';
type SidebarPanel = 'explorer' | 'search' | 'timeline' | 'world';
type BottomPanelTab = 'output' | 'tasks' | 'lint';
```

- 核心页面映射：`overview` → `OverviewPage`（默认进入）/ `outline` → `OutlineEditor`（阶段卡片 + 右侧停靠详情栏）/ `structure` → `StructurePage` / `writing` → `WritingPage`（章节列 + 页内稿件 / 写作运行 / 右侧参考与审校抢救抽屉）/ `writing_rules` → `WritingRulesPage`（五环节白盒风格库与微观镜头）/ `setting` → `SettingPage` / `character_graph` → `CharacterGraphWorkspace` / `world_map` → `AtlasWorkspace` / `assets` → `AssetsPanel` / `materials` → `MaterialsPage` / `craft` → `CraftPage` / `decon` → `DeconPage` / `image_gen` → `ImageStudioEditor`；`novel` · `script` → `OverviewPage` 遗留兜底。

### 关键专项页面 0.5.0 布局与交互契约

- **视觉工作室（`ImageStudioEditor`）5 → 3 Tab 收敛 + 4 级 `@container` 与闭环契约**：
  - 顶层工作台于 W4A 从 5 Tab 收敛为 **3 个主 Tab（`VisualStudioWorkspaceTab3`）**：
    1. **`create`**（`ImageStudioCreateTab`）：统一承接 **`compose` / `director` / `evolution`** 三个创作子视图（含 `CoverStudioPanel` 封面模式），记住最近一次创作子视图并与 `visualStudioSlice.visualActiveStudioTab` 保持兼容双向映射；
    2. **`batch`**（`BatchQueueWorkspace`）：批量队列与实时运行任务计数；
    3. **`publish`**（`PublishBundleWorkspace` + `VisualCompareSlider`）：交付打包与对比预览。
  - 全部响应式断点走 4 级具名 CSS Container Query（`visualStudio.css`）：`vs-host`（`899.98` / `779.98` / `639.98px`）→ `vs-workspace`（`839.98` / `779.98` / `479.98px`）→ `vs-card`（`799.98` / `639.98` / `359.98px`）→ `vs-subtle`（`399.98px`），确保任意主区/分栏宽度下零挤压、零重叠。
  - **非阻塞审批入实时队列与防重复扣费（`BatchQueueWorkspace` / `visualStudioSlice`）**：经 `operationApproveAndRun` 非阻塞提交实时队列并支持 `operationResume` 续跑（严禁续跑 `unknown`）；仅对 `opStatus === 'awaiting_author_approval'` 渲染可批准操作并在 handler 二次守卫，授权弹窗按封顶后实际 `sampleCount`（`Math.min(64, count)`）展示并附 `closure-global-dialog` 类；队列与 `liveJobsById` 合并严格按 `job.projectId === projectId` 隔离，且 `visualStudioSlice.ts` 的 **`applyVisualJobProgressEvent`** 严格判定 **`!activeProjectId || event.*.projectId !== activeProjectId`**（与 `applyVisualAssetsChangedEvent` / `applyVisualDirectorUpdatedEvent` 一致），彻底阻断无活跃项目（`activeProjectId === null`）或跨项目期间的后台进度推送污染。
  - **编译输入脏指纹与 NovelAI 零裸 CJK 归一化（`ComposerStudioWorkspace`）**：维护编译输入脏指纹，输入变化或指纹失配时强制重跑 `handleAssembleAndVerify()` 严禁派发陈旧 `visualCompiledResult`；`buildCurrentIr()` 对 NovelAI 路径将 `sceneAtmosphere` / `intentText` / `pt.dna` / `pt.outfit` 统一经 `translateVisualPhraseToTags` / 非 CJK 归一化入 IR（零裸中文标题泄漏进 `baseCaption`），并保持非零真实 Anlas 估算。
  - **衍生变体 64 倍数吸附（`ImageStudioEditor` / `StudioOperationPanel`）**：衍生变体提案前双端经 `snapVisualDimensionToMultipleOf64` 将 `width`/`height` 吸附至最近 64 倍数并钳位 `[64, 4096]`，严禁将非 64 倍数原图尺寸直传 `operationPropose`。
  - **封面真合成校验、剧透反馈与发布预检**：封面合成走主进程离屏真合成并继承底图 `rail`（见 [shell/security-vault-sandbox-contract](../shell/security-vault-sandbox-contract.md) §5.2）；`VisualDetailPane` 剧透保存提示仅在 `activeAssetId` 切换时清空（同资产刷新保留反馈且保首帧零 `<img>` 泄漏）；`PublishBundleWorkspace` 真实绑定发布预检封面匹配涵盖 `originKind === 'poster_export'` 与 `rel.includes('/covers/')`，`outputDir` 随 `projectPath` 切换自动重置，且与 `ExportDialog`/`exportTrackFilter` 对齐按作品发布轨道透传 `exportScope` 与 `bookDistributionProfile`/`publicOnlyRedaction`（防清空 `adult_native_r18` 作品）并优先按 `export.visual.issues.${issue.code}` 10 语本地化预检问题；超分工具栏（Round 10）按 `downloadAvailable`/`calibrationStatus`/`executableReady` 4 态诚实展示，选择器仅列出 `installed && executableReady !== false` 就绪工具，提交前二次守卫拦截失效超分工具不盲发必败请求；
  - **`ExportDialog` 未入库封面固定 ID 与实时视觉预检双轨透传（`shared/components/ExportDialog.tsx`，P1 收敛轮 #3）**：`buildExportVisualBindings` 在 `project.coverImage` 存在且未命中 `matchedCoverByPath` 时固定产出 `{ assetId: 'project-cover', relativePath: relProjectCover, adopted: true }`，**严禁借用无关 `matchedCoverByName.assetId` 或其宽高/MIME**（防主进程 `sanitizeAsset` 因 `(assetId, relativePath)` 错配 Fail-Closed 误丢封面）；实时视觉预检请求同步透传 **`exportScope`**（`previewExportScope`）、**`bookDistributionProfile`**（`effectiveProfile`）及按 `previewExportScope` 对齐的 `previewVisualOptions`（`public_only` 强制 `publicOnlyRedaction: true` / `wipePrivatePromptMetadata: true`），`bundleInput` 亦同步透传 `bookDistributionProfile`。
  - **演进实验卡片按项目持久化隔离与回交覆盖（`StyleEvolutionLab`）**：实验卡片按 `projectId` 持久化，监听 `projectId` 变化重新 hydrate 并配 `hydratedProjectIdRef` 写入守卫防跨项目串写；回交分支（`styleExploreBranch`）同步写入 `visualExploreRound`（`localActiveRound` 优先覆盖），不被旧常规探索轮次遮蔽。
- **人物关系图（`CharacterGraphWorkspace` + `GraphCanvas`）**：
  - 使用 Cytoscape `unbundled-bezier` + Liang-Barsky 线段-节点卡矩形求交避让（`segmentIntersectsNodeCard` / `computeQuadraticBezierMidpoint`），跨节点连线自动绕避中间人物卡片，标签精准锚定弧峰 `t = 0.5`；所有展示名称去裸 `card-xxxx` / UUID，统一走 `characterDisplayLabels`。
- **世界图册（`AtlasEditor`）Redo/Undo 历史冲突过滤、几何编辑预览与异步 flush 契约（P1 收敛轮 #1–#2）**：
  - `apps/desktop/client/ui/src/features/atlas/AtlasEditor.tsx` 通过 `selectReplayableAtlasHistoryTargets` 对齐底层 `commands.ts:89-113` 冲突判据（affected deltas 最新触达 + 实体 body/version 匹配、`extensionChanges` 最新触达与当前扩展前像、`storyPatches` 根操作一致性）：撤销后编辑同一实体/扩展/故事补丁时 Redo 按钮自动禁用防误报 `history-conflict`，对不相交实体编辑仍保留选择性 Redo；
  - **几何编辑预览定点清理与增量版本基线（`editor/useAtlasGeometryEditing.ts` / `AtlasEditorWorkbenchView.tsx`，P1 收敛轮 #2）**：`clearSubmittedPreviews(submittedIds?)` 按本次提交的 `featureId` 集合定点清除预览并同步裁剪 `previewBase.current.versions`（严禁误删未选中要素的未提交预览，按钮点击事件须无参包装）；`applyVertex` 提交成功后立即回调 `clearSubmittedPreviews([item.feature.featureId])` 清理旧预览；`changePreviews` 增量补录新进入预览要素的原始版本基线（保留既有要素初始版本并裁剪退出要素），保护多要素顺序拖拽 CAS；
  - **异步 flush、`switchMap` 返回态与挖洞去重 delta（`AtlasEditor.tsx` / `editor/{useAtlasAuthoringActions,useAtlasGeometryEditing,atlasAuthoringDeltas}.ts`，P1 收敛轮 #2）**：`switchMap` 返回 `Promise<boolean>` 并支持 `{ initialLayerId?: string }` 选项（`initializeWithKind` 显式传入新建 `createdLayerId` 防 `setLayerId('')` 覆写，`submitNewMap` 在 `run(...)` 完成后再异步切图避免 `pending.current = true` 阻塞 flush）；`AtlasEditor` 提交回调同步更新 `latestRevisionRef`，`openSubmap` 严格 `await switchMap(id)` 成功后再切面板并携带最新 revision 调用 `port.openSubmap`；`buildDrawingDeltas` 挖洞分支优先基于 `previews[selectedFeature.featureId]` 计算几何并在 `applyDrawing` 成功后定点清理预览；`flushUnsubmittedBeforeLeave` 与卸载兜底经 `mergeCombinedDeltas` 对同 `(collection, id)` `put` delta 去重防双 delta 冲突。
- **材料媒体时间锚定消费与安全双入口导入（`shared/api/materials.ts` / `shared/store/materialsSlice.ts` / `features/materials/{MaterialsPage,MaterialMediaEvidenceSection}.tsx`，P1 收敛轮 #2 & Round 11）**：
  - `MaterialDetailWithTranscriptMapping` 在 `MaterialDetail` 顶层承载可选 `transcriptMappingData`；`MaterialMediaEvidenceSection` 优先同步解析 `detail.transcriptMappingData`（同时覆盖 `global` 与 `project` 双 scope，消除全局字幕误降级 `unanchored`；缺失 `calibrated` 或 `cueIds` 时保守降级绝不默认判 `exact`）；仅当 `transcriptMappingData === undefined` 且 `scope === 'project'` 时走盘读回退，主进程显式返回 **`null`** 直接视为已校验无效，不再二次 `readFile`；
  - **材料页安全双入口导入（Round 11）**：彻底移除前端裸传未授权本机路径；全部点击/键盘导入入口经 `handleBrowseImport` 走 `pickMaterialImportFiles`（原生 `fs.pickImportFiles` 签发主进程 `TransientFileGrant` `grantId`，切项目/scope 丢弃过期授权，无桥环境回落 `<input type="file">` 走 `buffers`）；拖拽导入走 `runBufferImport` → `readMaterialImportBuffers` → `materialsSlice.importMaterialFiles({ buffers })`（按文档 `50 MiB` / 项目视频 `512 MiB` / 批量 `250` 上限免 OOM，隔离单条不可读文件，保留 `globalWritesBlocked` 全入口门控）；`ExportDialog.tsx` 外部 PDF 导出原样透传主进程经 `allowRevealableFile` 授权的 `outputPath` 给 `system.showItemInFolder`。
- **世界暗流起始包项目隔离（`features/world-state/WorldUndercurrentView.tsx`，Round 8）**：
  - `loadedPackId` 随 `storageKey`（`projectPath`）变化同步重置并关闭起始包弹层，附加 `storageKeyRef` 阻断在途异步应用跨项目回写污染；读取已应用起始包统一改用 **`storage.getRaw(storageKey)`** 匹配裸字符串写入（消除 `storage.get` 对裸串 `JSON.parse` 恒返 `null` 的失配），确保切回已配项目准确还原高亮。
- **写作规则/个人预设/手艺指南前端错误反馈与双轨守卫（`features/writing-rules/{WritingRulesPage,FiveStageStyleSection,writingRulesApi}.ts(x)` / `features/craft/CraftGuideDetail.tsx`，Round 8）**：
  - `WritingRulesPage` 与 `FiveStageStyleSection` 的 `handleConfirmModeSwitch`、`handleSavePreset`、`handleDeletePreset` 全部补齐 `try/catch` 错误捕获与 10 语反馈（Toast + 预设面板内联 `<MessageBar intent="error">`，失败保留用户输入不清空，零未捕获拒绝或静默失败）；
  - `writingRulesApi.ts` 的 `generateSafePersonalPresetId` 生成纯 ASCII `<= 64` 字符 `presetId`（保留 `preset.name` 原文），全龄预设保存省略 `adultIntimacy`；列表与点击应用经 `isAdultRestrictedWritingPreset` / `applyPersonalWritingPresetToConfig` 同步执行全龄双轨过滤与防覆写守卫；
  - `CraftGuideDetail.tsx` 的 `handleResetOverlay` 透传 `{ id, allowAdult, locale: resolvedLocale, ...(projectDir ? { projectDir } : {}) }`，确保全局成人态重置内置成人指南返回对应语种 `res.doc` 而不误关详情页。
- **写作页审校抢救抽屉（`AuditRescueDrawer`）**：
  - **全年龄双轨守卫**：非 R18 / 全年龄项目**隐藏 `1.5 解限番外` 入口**，仅保留合规改写选项；
  - **离线套话拦截与正常语境保护**：拦截 13 套历史离线言情模板（`STATIC_OFFLINE_TEMPLATE_SIGNATURES`，含 4–9 字截断词干），并在 `isBenignBreathContext` 中保护运动 / 奔跑 / 战斗类「喘息」不误报（后端 `auditRescue.ts` 已同步下沉清理）。
- **写作页融合三栏导演工作台：4 档侧边工作台避让、无损专注模式与单源防双输入框契约（`features/writing/{writingLayoutPolicy,DirectorWorkbenchShell,WritingTopStageBar}.ts(x)` / `widgets/layout/workspaceLayoutModel.ts`）**：
  - **4 档侧边工作台避让协议**：`useWritingLayoutCoordination` 经 `ResizeObserver` 观测 `WritingPage` 实际宿主宽（`writingHostWidth`）配合 `16px` 对称迟滞带（`WRITING_LAYOUT_HYSTERESIS_PX`）并与 `resolveWritingSidebarLayout` 联动派生四档布局，严守正文硬底线 `CENTER_PROSE_FLOOR_PX = 520px`：
    1. **Tier 3（宽屏三栏，宿主 `>= 1120px`，退出 `< 1104px`）**：左章节栏（`196px`）+ 中央正文 + 右导演台停靠（宽度按剩余空间动态钳位 `[300, 420]px`）；
    2. **中宽屏全局工作台伴随避让（`1440–1599px` 弹出全局工作台且 `navigationExpanded === null`）**：`resolveWritingSidebarLayout` 仅在派生态将左导航缩为 `48px`（绝不写回持久化 `navigationExpanded`），使写作宿主保持 Tier 2（`~946–1006px`）并自动泊停右导演台，避免挤压正文；
    3. **Tier 2（宿主 `920..1119px`，退出 `< 904px` 或 `>= 1136px`）**：左章节栏维持停靠，右导演台自动泊停为顶栏按钮，点击后以 `360px` 亚克力 Slide-Over 浮层（`data-director-mode="overlay"`）滑出；
    4. **Tier 1（窄容器，宿主 `< 920px`，退出 `>= 936px`，如 `1280×800` 打开全局工作台）**：左右双泊停将全部宽度让渡正文；点开导演台浮层时经 `tier1WorkbenchYielded` 互斥折叠全局工作台至 `WorkbenchRail`（不改持久化 `agentPanelOpen`），并由 `resolveWritingBaselineWidth` 扣减让渡宽度计算基准分级，彻底阻断浮层展开后宿主变宽反跳升档的自关闭振荡；重新打开全局工作台则自动收起导演浮层并复位 `tier1WorkbenchYielded`。
  - **无损专注模式（`writingFocusMode` / `focusModeWorkbenchOverride`）**：专注态仅驱动 `resolveEffectiveAgentPanelOpen` 与 `deriveWritingLayoutSnapshot` 派生态，**永不覆写**持久化 `navigationExpanded`、`agentPanelOpen`、`chaptersUserOpen`、`directorUserOpen`；进入时收窄左导航、无损挂起左右侧栏与全局工作台并居中稿纸（`max-width: 820px`），专注期内按 `Ctrl/Cmd+Shift+A` 或点 `WorkbenchRail` 可经 `focusModeWorkbenchOverride` 临时呼出工作台，退出专注即原样恢复。
  - **单源防双输入框契约**：`resolveWorkbenchDockedBeside` 判定全局工作台处于并排停靠态（`effectiveWorkbenchOpen && !agentExpanded && .workspace-body >= 1180px`）时，`DirectorWorkbenchShell` 底部**自动隐藏独立插话输入框**并收敛为 36px 聚焦条（`data-testid="director-workbench-focus-strip"`），点击递增 `workbenchFocusSeq` 将光标聚焦至全局工作台主输入框（并透传待注入插话数徽标），杜绝同屏双输入框并存；仅当全局工作台未并排停靠时展示导演台单源插话输入框（运行中写入 `useWorkbenchMessages` 持久插话队列，空闲直发 `sendAgentMessage`，`00000` 沙盒只读禁用）。
- **写作页工作区工具栏与 2A 写后同步入口**：
  - 非已完成写章链展示真实解析模型芯片（零「模型未知」），`ChainTimeline` 节点折叠块带明确展开/收起文本标签（零孤立 `▶`）；
  - 2A 写后改稿三层防遗忘交互（按钮 + 离页提示 + 冷重启 Toast）见 [state-management](state-management.md) 与 [agent-panel](agent-panel.md)。
- **协创内核 `#1/#2/#3/#4/#6/#7` 可见 UI 模块与懒加载挂载点（`apps/desktop/client/ui/src/features/cocreation/**`，W4B/W4C 已完整落地；`#5` 明确延后至 0.5.0 之后）**：
  - 全部 6 项已落地协创能力（`#1` 文风学习、`#2` 召回预览与最终上下文检查器、`#3` 运行态插话与提案叠层、`#4` 伏笔甘特/页脚提醒与卷末复盘、`#6` 2–4 候选抽卡、`#7` 跨全书安全实体重命名与整轮逆序哈希安全撤销；`#5` 明确延后至 0.5.0 之后）统一基于 `shared/api/cocreationKernel.ts`（封装 26 条受守卫 IPC）与 `shared/components/shells/`（`<AppDialog>`/`<AppDrawer>`/`<EmptyState>`/`<LoadingState>`）实现，全部以 **`React.lazy` + `<Suspense fallback={null}>`** 懒加载挂载，零首屏 JS/CSS 污染，并在切项/离项时自动收口：
    - **写作页（`features/writing/WritingPage.tsx`）**：
      - 工具栏挂载 `WritingCocreationToolbarSlot`（`WritingCocreationSlot.tsx`）：懒加载 **`StyleLearningDrawer`**（`#1` 文风学习与双轨样本审阅）、**`RecallPreviewDrawer`**（`#2` 0-LLM 召回预览）、**`ForeshadowGanttChart` / `ForeshadowGanttDrawer`**（`#4` 伏笔与 `info_gap` 甘特图）、**`MacroReviewCenter` / `MacroReviewDrawer`**（`#4` 宏观复盘中心与下卷开篇回写）、**`DrawVariantsModal`**（`#6` 2–4 候选抽卡）；
      - 页脚挂载 `WritingCocreationFooterSlot`（`WritingCocreationSlot.tsx`）：懒加载 **`ForeshadowFooterBar`**（`#4` 当前章到期/超期伏笔页脚提醒条，点击直达甘特图）。
    - **Agent 工作台（`features/agent-panel/{AgentPanel,AgentInput,AgentMessageItem}.tsx`）**：
      - `AgentPanel` 菜单、底栏右区与浮层挂载 `AgentCocreationMenuItems` / `AgentCocreationOverlays`（`AgentCocreationSlot.tsx`）：懒加载 **`FinalContextInspectorModal`**（`#2` 5 槽脱敏真 4 层上下文检查器，同时可由左下上下文环 Popover 直达）、**`DrawVariantsModal`**（`#6` 抽卡弹窗，匹配已开章节自动补传 `baselineText` 且省略 `sessionId` 保作者直操语义）；**6A 已彻底下线前端冗余 `AgentSteeringBar` 与死挂载 `ProposalOverlayCard`**（插话统一走主输入框持久插话，撤销走后端 Git 与回合撤销）；
      - `AgentInput` 的 `AgentInputCocreationSlot` 收口为无界面占位（不再挂载独立的 `AgentSteeringBar` 条）；
      - `AgentMessageItem` 挂载 `AgentMessageUndoSlot`：懒加载 **`TurnReverseUndoAction`**（`#7` Agent 整轮 LIFO 哈希安全逆序撤销）。
    - **设定页（`features/setting/SettingPage.tsx`）**：
      - 挂载 `SettingCocreationRenameSlot`（`SettingCocreationRenameSlot.tsx`，示范书只读态隐藏）：懒加载 **`SafeEntityRenameModal`**（`#7` 跨全书安全重命名预览/CAS 执行/一键撤销）。

## 文件编辑模式（mainView 互斥）

`WorkspaceLayout` 渲染：`mainView === 'files' && hasOpenFiles` → `FileTabBar` + `FileEditor`（+ 可选 `SplitFileEditor` 分屏）；`mainView === 'page'` → 按 `activePage` 渲染。两模式**互斥**不同时渲染；打开文件自动设 `mainView: 'files'`，点侧栏页面入口设 `mainView: 'page'`。

- **页内列表打开文档不切视图**：页面自带列表（写作章节列、设定文档列）用 `openFile(path, name, content, { activate: false })` + `features/editor/EmbeddedFileEditor` 在页内编辑（自动保存 / 脏标记 / 外部改动横幅 / 关闭确认沿用同一套）；资源管理器 / 搜索 / 命令面板 / 助手工具才走文件标签。`openWriting(chapter?)` = 切写作页 + 选中该章 + 页内装入。
- 会话快照 `activeFilePath: null` 表示「只有页内打开的文件」：`workspaceSession` 保留 null，恢复时不切 `mainView`（缺字段 / 失效路径才回落首个标签）。
- **FileTabBar**：关闭（中键 / 标签 × / `Ctrl+W` 未保存弹确认）、切换（`Ctrl+Tab` / `Ctrl+Shift+Tab`）、重新打开（`Ctrl+Shift+T` 从 `recentlyClosed` 栈恢复）、右键菜单（关闭 / 关闭其他 / 关闭右侧 / 重开 / 拆分到右侧 / 复制路径 / 资源管理器中显示）。
- **FindReplaceBar**（编辑器内嵌）：`Ctrl+F` 查找 / `Ctrl+H` 替换 / `Enter` · `Shift+Enter` 下一个 · 上一个 / `Esc` 关闭；支持大小写、逐个/全部替换；经 `FindReplaceAdapter` 适配 Markdown (Tiptap) 与 Code (textarea) 两种编辑器。
- **CommandPalette**：`Ctrl+Shift+P` 命令模式（搜索执行已注册命令）/ `Ctrl+P` 文件模式（快速打开项目文件）；`features/command-palette/CommandPalette.tsx` + `commandRegistry.ts`，状态 `commandPaletteSlice`（open/mode/query），fuzzy match。

## 布局级模式

### sticky 钉驻前提族（横向钉左/钉右、纵向钉顶通用）

sticky 失效全部是**静默退化**（不报错、直接跟着内容滚走），只能真机/几何探针发现：

1. **盒子链三前提**：宿主链须横跨内容宽（`width:max-content + min-width:100%`）；要钉的行自身窄于容器（`width:fit-content`）；理想是 scroll container 的直接子元素（scrollport 特权路径）。
2. **grid item clamp**：grid item 的 sticky 只在**其 grid area 内**生效——区域随内容滚出视口后元素跟着走（不能跨区粘）。末列工具格恒驻应改页面级 chrome 带（结构页 minimap 升页级先例）或接受退化并注释记档。
3. **特异性配对覆盖**：既有提级规则 `A > B { position:relative }`（0,2,0）会静默压过单类 utility `.pin-right { position:sticky }`（0,1,0）——修复 = 配对覆盖 `A > B.pin-right`（0,3,0）。**挂新 sticky utility 类时 grep 目标元素的既有 position 规则**。
4. **测量噪声**：`scroll-behavior:smooth` 下程序化 `scrollLeft=` 赋值是动画——几何断言前先 `el.style.scrollBehavior='auto'` 再赋值，否则采到飞行中假值（两次同点读数不一致即中招信号）。

### 🔑 恒驻元素两大前提

- **活滚动口前提**：`position:sticky` 只对**会真实滚动的最近滚动口**生效。改 overflow/height/布局层级时必须核「滚动口归属」——若真实滚动发生在外层容器而 sticky 元素被包在一个 `overflow:auto` 但自身永不滚动的死滚动口里，sticky 随内容滚走。修法 = 让滚动口活过来（`height:100%` 回收滚动），不是拔 overflow（横滚契约可能挂在这层）。CSS 规范禁令：一轴 auto 时另一轴的 visible 计算成 auto——两轴分离不可行。
- **层叠链前提**：z-index 只在自己的层叠上下文内比大小。恒驻带（zoombar/minimap）的 z 值若与滚上来的内容不在同一上下文比较，内容照样盖住它（点击被截）。**动 z-index 前先画完整 stacking context 链**（transform/contain/isolation/z 谁建上下文、比较发生在哪一层）；验收用 `elementsFromPoint` 顶序断言（真机探针），不是 cssLock 文本断言。

### 页内页头放在滚动容器之外

页面级工具条 / 小地图等「不该被内容盖过」的 chrome，放在唯一滚动容器**前面的兄弟节点**（`layout > main > header + scroller`），而不是 sticky 在滚动容器里：无需 sticky、z 阶梯与不透明底，可与页面同底色透明；放进页头的组件改为注入滚动容器 ref，不再 `closest()` 找祖先。窄宽用具名容器查询（`container: <name> / inline-size`）收紧控件（文字钮退图标、可访问名走 `aria-label`）。

### 停靠详情栏（页面右侧）

选中对象后编辑多字段 → 页面 flex 行末列的停靠栏（`shared/components/detail-pane` 外壳：调宽、标签页、✕ / Esc / 空白处关闭、退场保留内容），不做跟随指针的可拖动浮窗；宿主加 `closure-detail-host`，< 900px 改覆盖层。详情栏、辅助抽屉与通知中心（`DetailPane` / `writingLayoutPolicy` `useAuxDrawerEscapeClose` / `SceneDetailPane` / `NotificationCenter`）以及 `TiptapEditor` / `AtlasFilesPanel` / `TimelineContextMenu`（Round 10，含 `TiptapEditor` 非模态地点悬停浮层使用 `role="region"` 禁误挂 `role="dialog"` 污染 `hasActiveBlockingModal()`）的全局 `Escape` 监听均须前置检查 `defaultPrevented` / `modalStackStore.hasAnyModal()` / `confirmStore.confirmOpen` / `hasActiveBlockingModal(...)` 防弹窗焦点在 `document.body` 时穿透关闭（行为与样式细则见 [design-system](design-system.md) §14.3、§15.2、§19.3）。

### 滚动容器内禁 unsafe-center

`justify-content:center` / `align-items:center` 配 `overflow-y:auto` → 顶端溢出内容落入不可滚达的负区，永远看不到顶部。滚动面一律 `flex-start`/`start`；居中诉求用 `margin:auto` 子元素实现（溢出时可缩回）。

### subgrid 共享轨道锁步（多区逐列对齐）

两独立网格需亚像素级逐列对齐（因果骨架 × 工作台）：唯一可行解 = 宿主 grid 单源产 inline 模板字符串（`sharedColumnTracks()`），两内网格声明 `grid-template-columns: subgrid; grid-column: 1/-1` 接同一组轨道；中间嵌套的每个 grid 成员子层再 `grid-column: 1/-1`。禁 `min()` 嵌 `minmax()`（整条 track template 静默失效）；横向 padding 只允许加在宿主上。jsdom 对拍锚：宿主节点挂 `data-shared-track-count` 断言单源一致。

### DOM 实测 seam + jsdom 名义回退双口径

运行时几何需「贴真实卡缘」（缩放/HMR/自适应列宽下查表失准）但 jsdom 无 rect：签名形态 `resolveEndpointPixel(ctx, zoom, measuredBands?)`——measured 有效 → 用之；无效 → 回退查表公式（jsdom 口径不变）。采集函数（`collectStackBands(el, zoom)`）经组件持有 ref 的 `useLayoutEffect` 喂入，rect ÷ zoom 归一到用户单位；键表从**既有 `data-*` 属性**取（零新增 DOM 契约）；`stackBandsEqual` 去抖保引用稳定。jsdom 测试：假 rect 直测采集 + 回退分支全覆盖。

## 创作优先的手动布局偏好（Oil UI 契约）

- `PanelsSlice.navigationExpanded: boolean | null`；`setNavigationExpanded(boolean)` 持久化作者选择，`null` 表示沿用响应式默认；窄窗抽屉不得改写该选择。
- `projectTreeOpen` 无合法布尔偏好时为 `false`；`agentPanelOpen` 无偏好为 `true`（首次可发现）。手动开合和宽度是设备偏好，不因切页或项目 reset 被覆盖；宽度只接受 finite number 并在既有 min/max 内钳制。资源管理器、搜索、版本历史、世界状态均遵守同一开关契约：重复点击当前可见面板收起并保留所选内容，再点打开；点击其他面板切换内容，不以回到 explorer 代替关闭。
- 工作台手动收起为 48px 窄栏（`WorkbenchRail`），首次挂载后保留同一 `AgentPanel` 实例，以 `hidden` / `inert` 隔离交互；不能用条件卸载丢失 composer 草稿。恢复/收起要交接焦点，后台待办可提示但不得自动抢开。
- 收窄导航按钮保留 36px 占位，hover / `:focus-visible` 时自身展开至完整 176px 按钮；图标锚点固定，标签和伸出区域属于同一个点击目标。滚动口不得裁掉伸出区，透明扩展区域 `pointer-events:none`，按钮 `auto`；正文边界在 hover 前中后必须不变。禁止用普通 Tooltip 替代展开。
- 页内响应看实际容器：总览 `overview-content`、正文 `manuscript-editor` / `embedded-editor`、大纲主列、设定主从、资料列表和拆书报告独立。长叙事字段整行，短属性双列；结构画布仍保留其单一横纵滚动口与共享轨道，不能套普通表单换行规则。
- **工作台双态（`agentExpanded`）**：docked 侧栏默认 ↔ expanded 工作台 dominant + 目标面板（复用 `activePage`/`mainView`）并置；`expanded` 互斥分屏与 BottomPanel；小屏 `< 720px` 降级单主面。

## 总览页控件

- **4 档项目阶段与去重主动作（`OverviewPhaseAndStats.tsx`）**：`projectPhase` 扩充为 `loading | brief | setting | outline | manuscript`——有简介/梗概/角色/地点/世界观或字数 `> 0` 但尚无大纲与章节时进入 `setting` 档（「设定已起步，下一步梳理大纲」）；当主引导卡已提供「打开大纲」时底栏快捷条自动隐藏重复入口；统计条明确标示「项目总字数」及含设定与大纲的悬停说明，可点击人物/地点卡附带明确箭头反馈与悬停高亮；缺口全景入口使用自然作者文案（「设定缺口全景」/`Story Gap Overview`）。
- **详细简介整行高折叠与顶对齐（`OverviewSynopsisField.tsx`）**：`.overview-hero` 与 `.overview-hero-body` 采用 `flex-start` 顶对齐；移除硬编码半行裁切 `max-height: 240px`，改以精确 6 整行高折叠容器 + 底部柔光渐隐 + Fluent `<Button>`「展开全文 / 收起」（聚焦编辑时自动展开，切项目复位）。
- **封面导演横幅（`OverviewCoverVisualAnchor.tsx`）**：正文按 `milestone` 全走 10 语 `t()`（禁裸出 `rationaleZh`），允许 2 行自然折行与窄宽动作组换行左对齐，绿标 `.overview-cover-director__opus` 仅在 `showOpusFreeLabel === true` 时启用，忽略操作按 `projectId` 持久化至 `STORAGE_KEYS.dismissedOverviewCoverHints`。
- 元数据用共享 Fluent `Input` / `Textarea`；书名和一句话简介按文字长度自然伸展，宽度不超过当前内容列，小说/剧本 Badge 紧邻书名。保留原有输入同步、500ms 保存及离开刷新语义。
- 题材标签用 Fluent `TagGroup` / `Tag`；新增标签与世界规则均提供明确的添加按钮，同时保留 Enter，输入法组合期间的 Enter 不提交。类型库使用 Fluent `Accordion` / `ToggleButton`，按原有五轴与同族替换规则工作；已选 canonical 再点仍 no-op。折叠动效遵守项目和系统减少动态设置。
- 工作方式分段按钮保持四轴独立选项、原样式与备注失焦保存，不改成单选圆点或整体预设。
- 快捷动作与版本/章节入口用 Fluent `Button`；整块阶段进度也有真实按钮的键盘语义，并在纵向滚动页中设置 `flex-shrink:0`，避免内容被按钮默认 overflow 裁切。
- 承诺列表（`OverviewPage` `commitments`）行项必须使用稳定键（如 `key={i}`），严禁把可编辑字段值（如 `c.type`）拼进 `key` 导致每次按键卸载失焦与中文 IME 组词中断。

## 验证

```bash
pnpm --filter @closure/desktop-ui typecheck && pnpm --filter @closure/desktop-ui test
```

## 反模式

- ❌ 交互式运行时与写章链管线混为一谈 → 两个概念，不同入口（共享写前装配 `prepareChapterChainSession` 见 [agent/creation-loop-and-tools-contract](../agent/creation-loop-and-tools-contract.md)）。
- ❌ 页内列表用缺省 `openFile(...)` 打开文档 → 整页换成文件标签视图，列表跟着卸载。
- ❌ 文件 Tab 与 ActivePage 同时渲染（`mainView` 互斥）/ 新页面入口不调 `setActivePage` / `setActiveSidebarPanel` / 改 git `TimelinePanel` 作叙事时间线。
- ❌ 并列 flex 双 pane 不给两 pane `min-width` floor、或非 dominant `flexShrink:0` 不让缩 → 中等视口 dominant 被挤到 0 被 `overflow:hidden` 裁掉不可见。双 pane 并列：两 pane 都设 `min-width` floor（`WORKBENCH_PANE_MIN_FLOOR`）、非 dominant `flex: 0 1 <preferred>` 可收缩、dominant `flex: 1 1 0`。
- ❌ 滚动容器配居中对齐 → 顶端内容永不可达（见 unsafe-center）。
- ❌ 在 React 托管子树内注入 DOM 节点实现省略号滚屏 → 必须走 `hoverEllipsisScroll.ts` 零 DOM 改动方案。
- ❌ 多字段分级解析模型里写底字段不剥遮蔽字段（spans → legacy → order 序）→ ghost write + 撤章/拖回失效；契约细节见 `core/interface-contracts`。
- ❌ 数组形状守卫只做到 `Array.isArray` → 元素级 null/数字仍炸（注水 `project.yaml` 直达渲染派生）；守卫必到元素级。
