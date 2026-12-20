# 组件层级结构 - 完整树 / 名称对照 / 布局实现

> Closure `@closure/desktop-ui` 工作区完整组件层级（0.5.0 基线）。源码：`apps/desktop/client/ui/src/{app,pages,widgets,features,shared}/`。顶层页面、响应式布局规则与专项页面契约见 [layout-and-pages](layout-and-pages.md)，交互与性能硬契约见 [design-system](design-system.md) §19。

## 组件层级树

```
ClosureFluentProvider (FluentProvider + <html lang>/data-* 同步 + installHoverEllipsisScroll)
└── App
    ├── [simulatedMaterial] .app-material-sim / [wallpaperUrl] .app-wallpaper
    ├── TopBar (1440px 响应式零裁切 + MenuDropdown + NotificationCenter + WindowControls)
    ├── ObservabilityNoticeBar
    ├── [!currentProject] ProjectsPage (欢迎与项目页重构，统一 <FluentIcon>)
    │   ├── ProjectCard[] (已有项目 / 00000 示范书沙盒卡片)
    │   ├── ProjectsEmptyState
    │   └── NewProjectDialog (ProjectNameDialog)
    ├── [currentProject] WorkspacePage
    │   └── WorkspaceProjectScope
    │       └── WorkspaceLayout
    │           ├── ShowcaseSandboxBanner (00000 示范书沙盒横幅)
    │           ├── SideNav (可展开 / 48px 图标栏；36→176px 悬停展开)
    │           │   ├── WorkbenchToggle (工作台开关)
    │           │   ├── 创作组 (overview / outline / structure / writing / writing_rules)
    │           │   ├── 资料与设定组 (setting / character_graph / world_map / assets / materials / craft / decon)
    │           │   ├── 工具组 (image_gen 视觉工作室)
    │           │   ├── 侧栏组 (explorer / search / timeline / world)
    │           │   └── SettingsBtn (打开 SettingsDialog：含通用 10 语、外观 typingRevealEffect、重构后的模型页及 ResearchSettingsPage 挂载的 ExternalMcpDiscoverySection)
    │           ├── 左侧面板 (互斥，支持停靠或高层级浮层抽屉 + .workspace-sidebar-backdrop + Esc 收起)
    │           │   ├── ProjectTree ('explorer')
    │           │   ├── SearchPanel ('search')
    │           │   ├── TimelinePanel ('timeline' - 版本历史铁路图)
    │           │   └── WorldStatePanel ('world' - 时点/主体下钻)
    │           ├── workspace-main (flex column)
    │           │   ├── [mainView='files' && hasOpenFiles]
    │           │   │   ├── FileTabBar
    │           │   │   ├── FileEditor (含 FindReplaceBar / FileConflictBanner / TiptapEditor[TiptapTypingRevealExtension + TiptapGlidingCaret] / TextFileEditor)
    │           │   │   └── SplitFileEditor (splitDirection !== 'none')
    │           │   ├── [mainView='page', 按 activePage 懒加载切换]
    │           │   │   ├── OverviewPage ('overview', 含 'novel'|'script' 遗留兜底)
    │           │   │   ├── OutlineEditor ('outline')
    │           │   │   ├── StructurePage ('structure')
    │           │   │   ├── WritingPage ('writing')
    │           │   │   │   ├── WritingChapterSidebar (左侧章节列，预留 writingExtraFloor=196)
    │           │   │   │   ├── WritingCocreationToolbarSlot (懒加载 StyleLearningDrawer / RecallPreviewDrawer / ForeshadowGanttDrawer / VolumeRetrospectiveDrawer / DrawVariantsModal)
    │           │   │   │   ├── EmbeddedFileEditor / ManuscriptInspection (含 2A 同步本章状态按钮)
    │           │   │   │   ├── WritingCocreationFooterSlot (懒加载 ForeshadowFooterBar)
    │           │   │   │   ├── ChainSessionBar + 真实模型芯片
    │           │   │   │   ├── ChainTimeline (带折叠标签，零孤立 ▶)
    │           │   │   │   ├── WritingPausedRun (含 EscalateAdjudicationCard / 合法暂停 vs 已中止区分)
    │           │   │   │   ├── ChainOutcome (含 chapter_candidate PatchReview)
    │           │   │   │   └── 右侧抽屉 (WritingAuxDrawerHeader / AuditRescueDrawer 全年龄隐藏 1.5 解限番外)
    │           │   │   ├── WritingRulesPage ('writing_rules')
    │           │   │   ├── SettingPage ('setting'，含懒加载 SettingCocreationRenameSlot → SafeEntityRenameModal)
    │           │   │   ├── CharacterGraphWorkspace ('character_graph' → GraphCanvas Liang-Barsky 弧线)
    │           │   │   ├── AtlasWorkspace ('world_map')
    │           │   │   ├── AssetsPanel ('assets')
    │           │   │   ├── MaterialsPage ('materials')
    │           │   │   ├── CraftPage ('craft')
    │           │   │   ├── DeconPage ('decon')
    │           │   │   └── ImageStudioEditor ('image_gen' - 3 Tab: create[compose/director/evolution] / batch / publish + 4 级 @container)
    │           │   └── BottomPanel (可折叠：output / tasks / lint)
    │           ├── ResizeHandle (Agent Panel 宽度调整)
    │           ├── WorkbenchRail (48px 收起窄栏) / AgentPanel (全高独立，挂载后保活不卸载)
    │           │   ├── AgentPanel header (一级动作 ≤ 3 + 溢出菜单，含 AgentCocreationMenuItems)
    │           │   ├── AgentCocreationOverlays (懒加载 FinalContextInspectorModal / DrawVariantsModal；6A 已下线 AgentSteeringBar 与 ProposalOverlayCard)
    │           │   ├── InterruptedWorkBanner (中断续跑横幅)
    │           │   ├── [view='history'] AgentHistory (含历史会话「引用到当前会话」动作；展开态右侧历史细栏传 keepOpenOnQuote)
    │           │   ├── [view='methodologies'] MethodologyPicker (Wave 17 已移除 view='settings' / AgentSettings)
    │           │   ├── [view='research' | 'deep-creative'] ResearchPicker / DeepCreative
    │           │   └── [view='chat']
    │           │       ├── AgentMessages (pin/unpin 贴底机)
    │           │       │   ├── AgentMessageItem (user references 含 SessionAttachment / ActiveStreamingBlock + GlidingStreamCaret / tool / BatchGroup / ChildExecutionGroup / 懒加载 AgentMessageUndoSlot → TurnReverseUndoAction)
    │           │       │   ├── ChainRunCard (进度复水 + 续跑 / 重试)
    │           │       │   ├── ReviewFindingsCard / InsightCard / AuthorProfilePatchCard / SettingMdPatchCard
    │           │       │   └── WorkbenchExecutionQuestion / CandidateQuestionCard / BridgeNoticeStrip
    │           │       └── AgentInput (反重力悬浮胶囊 .closure-glass + GlidingTextareaOverlay + composer/ 8 子模块：BorderBeamOverlay / ComposerAttachMenu / ComposerAttachmentChips[含 SessionAttachment] / ComposerModelMenu / ComposerContextRing / ComposerSpeedMeter / ComposerFooterBar + 主输入框持久插话 + 盾牌两档直切 + AgentPassageResolveCard；6A 已下线独立 AgentSteeringBar)
    │           ├── StatusBar (底部常驻)
    │           └── SpotlightTourOverlay (引导高亮浮层)
    └── App 级全局浮层 (入 modalStackStore / 独立 ErrorBoundary)
        ├── GuideHub → OnboardingStage (4 步向导 + 右上角 10 语地球菜单 + 防 AGY 自动跳步)
        ├── CommandPalette (Ctrl+Shift+P / Ctrl+P)
        ├── Toast (顶层 never-hide portal，含 2A 冷重启未同步章节通知)
        ├── ObservabilityIncidentPrompts / DiagnosticReportDialog
        ├── ConfirmDialog (全局 requestConfirm)
        ├── StyleInputDialog (条件挂载)
        └── AgyBridgeConsentDialog (条件挂载)
```

## 组件名称对照表（核心代表）

| 组件 | 文件路径 | 职责 |
|---|---|---|
| `ClosureFluentProvider` | `shared/themes/ClosureFluentProvider.tsx` | Fluent 2 唯一根 Provider、`<html lang>` / `data-*` 同步、挂载 `installHoverEllipsisScroll` |
| `TopBar` | `features/top-bar/TopBar.tsx` | 自定义标题栏 + 菜单 + 通知 + 窗口控制（1440px 响应式零裁切） |
| `SideNav` | `features/side-nav/SideNav.tsx` | 左侧导航栏（`navItems.ts` 单源配置，支持收窄与悬停展开） |
| `GuideHub` / `OnboardingStage` | `features/onboarding/OnboardingStage.tsx` | 4 步新用户引导（右上角 10 语地球菜单、防 AGY 跳步、`hasUserConfiguredModelKeys`） |
| `ProjectTree` / `SearchPanel` / `TimelinePanel` / `WorldStatePanel` | `features/{project-tree,search-panel,timeline,world-state}/` | 左侧 4 互斥面板（空间不足或写作页自动切浮层抽屉） |
| `OverviewPage` / `OutlineEditor` / `StructurePage` | `features/{overview,editor,structure}/` | 总览、大纲、叙事结构/分场工作台 |
| `WritingPage` / `WritingPausedRun` / `ChainTimeline` / `ChainOutcome` / `AuditRescueDrawer` | `features/writing/*.tsx` | 写作页、暂停检查点处理、链时间线、产物审批、审校抢救抽屉 |
| `WritingRulesPage` | `features/writing-rules/WritingRulesPage.tsx` | 文风规则工作台（白盒风格库 / 微观镜头 / 评级调控） |
| `SettingPage` / `CharacterGraphWorkspace` / `AtlasWorkspace` | `features/{setting,characterGraph,atlas}/` | 设定卡、人物关系图（Liang-Barsky 弧线）、世界图册 |
| `ImageStudioEditor` | `features/editor/visualAssets/studio/ImageStudioEditor.tsx` | 视觉工作室（3 Tab：`create` [compose/director/evolution 子视图] / `batch` / `publish` + 4 级 `@container`） |
| `WritingCocreationSlot` / `AgentCocreationSlot` / `SettingCocreationRenameSlot` | `features/cocreation/*.tsx` | `#1/#2/#3/#4/#6/#7` 协创内核懒加载 UI 插槽与抽屉/弹窗族 |
| `SourceUpdatesWorkspace` | `features/source-updates/SourceUpdatesWorkspace.tsx` | 来源更新批量诊断与回流工作台 |
| `MaterialsPage` / `CraftPage` / `DeconPage` / `AssetsPanel` | `features/{materials,craft,decon,assets}/` | 材料库、手艺蒸馏库、拆书管线、资产库 |
| `FileTabBar` / `FileEditor` / `EmbeddedFileEditor` / `SplitFileEditor` / `FindReplaceBar` | `features/editor/*.tsx` | 文件标签与页内/分屏编辑器族 |
| `AgentPanel` / `ChainRunCard` / `InterruptedWorkBanner` / `InsightCard` / `SideBySideDiff` | `features/agent-panel/*.tsx` | Agent 协作面板族（详 [agent-panel](agent-panel.md)） |
| `BottomPanel` / `StatusBar` / `CommandPalette` | `features/{bottom-panel,status-bar,command-palette}/` | 底部面板（output/tasks/lint）、状态栏、命令面板 |
| `WorkspaceLayout` | `widgets/layout/WorkspaceLayout.tsx` | 工作区 Grid / Flex / 侧栏浮层抽屉与焦点编排 |

## 布局实现（CSS Grid + Flex）

```
workspace-shell
├── workspace-body (CSS Grid: side-nav | docked-sidebar | resize | main-area)
│   ├── SideNav
│   ├── 左侧面板 (停靠态占列；写作页/窄宽走 .workspace-sidebar-backdrop + 浮层抽屉零遮挡)
│   ├── ResizeHandle
│   └── main-area (Flex row)
│       ├── workspace-main (Flex column, flex:1, min-width floor)
│       │   ├── [mainView='files'] FileTabBar + workspace-content -> FileEditor + SplitFileEditor
│       │   ├── [mainView='page'] workspace-panel-content -> 按 activePage 懒加载渲染
│       │   └── BottomPanel (条件渲染 bottomPanelOpen)
│       ├── ResizeHandle (Agent Panel 宽度)
│       └── WorkbenchRail / AgentPanel (可调宽度，全高独立，挂载后保活)
└── StatusBar
```

- `AgentPanel` 与 `workspace-main` 为同级 Flex 子项，不受 `BottomPanel` 高度截断；收起时退为 48px `WorkbenchRail` 并以 `hidden` / `inert` 保活原实例。
- 所有模态/浮层统一登记 `modalStackStore`（见 [design-system](design-system.md) §19），避免 `Esc` 穿层关闭底层面板或遮罩互相抢焦点。

## i18n 与图标契约

- 用户可见文案统一走 `useI18n` + 16 域 × 10 语 YAML 命名空间（`shared/i18n/<locale>/<domain>.yaml`，如 `agent.yaml`、`writing.yaml`、`cocreation.yaml`、`settings.yaml`、`visualStudio.yaml` 等，共 160 份），严禁硬编码或遗漏 `{var}` 占位符（见 [i18n/multilingual-contract](../i18n/multilingual-contract.md)）。
- 图标统一 `<FluentIcon>`（或 `fluentAgentIcons` / `fluentCardIcons`），全局禁混用彩绘 Emoji 与已卸载的 Material 字形。

## 验证

```bash
pnpm --filter @closure/desktop-ui typecheck
pnpm --filter @closure/desktop-ui test
node scripts/check-i18n-parity.mjs --require-all-10
```

## 反模式

- ❌ 只属某业务域的组件放 `shared/` 或跨层乱挂 → 放回对应 `features/<domain>/`。
- ❌ `AgentPanel` 与 `BottomPanel` 共享高度或收起时条件卸载 → 全高独立且挂载后保活。
- ❌ `mainView` 的 `files` / `page` 同时渲染 → 严格互斥。
- ❌ 模态/浮层不入 `modalStackStore` 或裸写 `Esc` 监听抢占子浮层关闭。
