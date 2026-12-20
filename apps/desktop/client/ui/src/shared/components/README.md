# 全应用共享组件与 Fluent 原语复用速查目录

> **写新 UI 前必查此表**（见 `docs/architecture/ui/design-system.md` §0.1）：优先复用本目录与 Fluent UI v9 原生件；禁止在 `features/**` 内手写裸 `<select>`、裸 `<details>`、手搓 6px 状态圆点、重复错误横幅或裸色值。

## 1. Fluent UI v9 官方原语出口（`shared/components/fluent`）

| 职责 | 导出符号 | 说明 |
|---|---|---|
| 基础输入与操作 | `Button`、`DangerButton`、`ToggleButton`、`Input`、`Textarea`（经 Fluent `root` slot 零外包 `<div>` 挂入 `GlidingTextareaOverlay`，支持 `disableTypingReveal`）、`Checkbox`、`Radio`/`RadioGroup`、`Switch`、`Slider`、`SpinButton`、`Field`、`Label`、`Link` | 统一从 `shared/components/fluent` 导入，禁止裸 `<input type="checkbox\|radio\|range">` |
| 下拉选择 | `Select`、`Dropdown`、`Combobox`、`Option`、`OptionGroup` | 已统一接入 `.closure-acrylic` 浮层（禁止原生 `<select>` 或直引 `@fluentui/react-components`） |
| 菜单与浮层 | `Menu`/`MenuPopover`、`Popover`/`PopoverSurface`、`TeachingPopover*`、`Tooltip`、`InfoLabel` | 自动遵循应用层叠阶梯 `--z-*` 与用户动效开关 |
| 标签、状态与徽标 | `Badge`（≥11px）、`PresenceBadge`、`CounterBadge`、`Tag`/`TagGroup`、`InteractionTag*` | 文本徽标默认 `rounded`，纯数字计数用 `CounterBadge` |
| 导航、表格与骨架 | `Tab`/`TabList`、`Toolbar*`、`Accordion*`、`Tree*`、`DataGrid*`、`Table*`、`ProgressBar`、`Spinner`、`Skeleton`/`SkeletonItem`、`Divider` | — |
| 统一图标 | `FluentIcon`（`FluentIconName`） | 全站禁止混用系统彩绘 Emoji |

## 2. 反馈与状态原语（`shared/components/feedback` — 唯一来源）

| 组件 | 适用场景 | 底层实现 |
|---|---|---|
| `AlertBanner` | 阻断/重要告警、错误、成功横幅（含操作按钮、可选关闭与可选 `animated` 轻弹簧入场） | Fluent `<MessageBar layout="multiline">` + 防窄栏塌陷网格 + Fluent `<Button size="small">` + `SPRING_SNAPPY` |
| `InlineNotice` | 轻量非阻断内联提示条（`info`/`warning`/`success`/`neutral`） | `--border-subtle` + `--radius-md` + 12px `--on-surface-variant` + 14px `FluentIcon` + `m.div` 轻弹簧 |
| `FieldError` | 表单、抽屉、附件芯片等紧凑单行局部校验错误 | `role="alert"` + 14px error `FluentIcon` + 12px `--error` |
| `StatusIndicator` | 替代一切手写 6px 状态圆点（`running`/`pending`/`success`/`warning`/`error`/`idle` + 可选 `count`） | Fluent `<Spinner size="extra-tiny">` / `<PresenceBadge size="extra-small">` / `<CounterBadge size="small">` + `AnimatedMetric` |

## 3. 动效与数字滚动原语（`shared/components/motion`）

| 组件 / 工具 | 用途 | 降级策略 / 红线 |
|---|---|---|
| `presets.ts` | 四档物理预设单源：`SPRING_SNAPPY`（`520/38/0.7`）、`SPRING_GENTLE`（`420/38/0.8`）、`EASE_ENTER`（`0.2s [0.1,0.9,0.2,1]`）、`EASE_EXIT`（`0.12s [1,0,1,1]`）、`STAGGER_STEP_MS = 22`、`STAGGER_CAP_MS = 150`、`SHORT_LIST_LAYOUT_MAX = 20` | 禁止在业务代码另写魔数弹簧或自定义曲线 |
| `MotionProvider` | 根部唯一动效权威（已接入 `ClosureFluentProvider`） | 统管 Fluent `MotionBehaviourProvider` + `motion/react` `MotionConfig` + 异步 `LazyMotion(domMax, strict)`；配合 `motion.css` 归零旧 `--duration-fast/base/slow` 与 `html[data-motion="reduced"] *` 兜底 |
| `SpringCollapse` | `m.div` + `AnimatePresence` 弹簧高度展开/收起（`SPRING_GENTLE`；支持 `keepMounted` + `inert` + `aria-hidden`；已接管 `Collapsible`/`PanelSection`/`SettingsExpander`/`TurnTrace`/`ChainRunCard`） | `useReducedMotion()` 或 `jsdom` 下自动退化静态 DOM（防首帧 `opacity: 0` 假阴性）；真实 Electron/Chromium 保留完整动画 |
| `ContentTransition` | Tab / 视图 / Loading→Content 统一非阻塞过渡（`EASE_ENTER`，支持 `active` 保活显隐 + `hidden`/`inert`；已接入 `DetailPane` tabs、`PanelBody` `stateKey`、`WorkspaceLayout.tsx` Atlas 保活与 `App.tsx` 项目页↔工作区 `distance={0}` 切换） | `useReducedMotion()` 或 `jsdom` 下自动退化静态 DOM |
| `AnimatedShortList` | 非虚拟短列表（`<= 20` 项）增删与位姿重排（`layout="position"` + `SPRING_GENTLE`） | 超过 `SHORT_LIST_LAYOUT_MAX`（20）或减少动态自动降级静态渲染；**严禁用于 `@tanstack/react-virtual` 虚拟列表** |
| `CopyIconButton` / `useCopyFeedback` | 全应用剪贴板复制→打勾统一微反馈（`SPRING_SNAPPY`、Wayland 失焦容错、调用方传多语言文案） | 减少动态下跳过形变直接切图标；写剪贴板失败不误显已复制 |
| `GlidingStreamCaret` | `m.span` 缓动右移长方形光标条（`GLIDING_CARET_SPRING` `320/30/0.5`，支持 `caretSource: 'stream' \| 'typing'`、`horizontalGap`、`clipToContainer`；换行 `\|dy\|>6` 贴合新行首） | `useReducedMotion()` / `data-stream-caret="off"` / `data-typing-reveal="off"` / jsdom 自动卸载降级 |
| `GlidingTextareaOverlay` | `<textarea>` 像素对齐透明覆层 Mirror Overlay + 复用 `GlidingStreamCaret`（Word Joiner `\u2060` 零断行锚点 + `clientWidth/clientHeight` 扣滚动条对齐），配合 `motion.css` 的 `closure-stream-wipe-ltr` / `.closure-stream-reveal` / `.closure-stream-spark` | 严守 5 条防炸红线：IME 组合退原生 + `compositionend` 词组渐显、非空框选退原生 `::selection`、粘贴/撤销/删除/单次 `>16` 字不播且 `>1500` 字降级原生、`ResizeObserver`+`scroll` 同步、失焦/`readOnly`/`disabled`/关开关/无几何 `jsdom` 零挂载 |
| `AnimatedMetric` | `@number-flow/react` 滚动数字（`tabular-nums`）；`EditorStatusBar` 强制 `600ms` 停顿防抖 + 切章即时更新 | 减少动态 / jsdom / 异常环境自动安全退化为静态 `<span>` |
| `FadeRise` / `ScaleFade` / `SlideIn` / `CollapseMotion` / `StaggerGroup` | Fluent WAAPI 进退场与列表错峰（`SlideIn` 已接管 `AppDrawer`/`DetailPane`/`WorkspaceLayout` 底部面板；`StaggerGroup` 步长 `22ms` 封顶 `150ms`） | 自动读 `useReducedMotion()` + 后台卡死兜底 |
| `Sparkle` / `useSparkleBurst` / `isReducedMotion` / `useReducedMotion` / `isTypingRevealEnabled` / `useTypingRevealEnabled` | 二次元星芒点缀（受 §6 预算约束）与动效/输入渐显查询 | `html[data-motion="reduced"]` 与系统偏好双兜底；`typingRevealEffect` 严格受 `animationEffects === false` 一票否决 |

> **性能保护区与弹窗退场红线（Wave 16–17，详 `design-system.md` §5）**：3 处 `@tanstack/react-virtual`（`WritingChapterSidebar`/`AssetsPanel`/`ComposerProDeckDictionary`）、5 处编辑器/画布（`TiptapEditor`/`CodeEditor`/`StoryTimeCanvas`/`AtlasEditor`/`CharacterGraph`）与 `FileTabBar` 切文件严禁施加阻塞/重排动效（Wave 17 仅对 `TiptapEditor` 通过零依赖原生 `Decoration.Inline` 挂入 `TiptapTypingRevealExtension` 与视口裁剪 `TiptapGlidingCaret`，不进文档/撤销/Markdown，严格排除 `CodeEditor`）；`FileTreeNode` `>50` 子节点自动静态降级；严禁在 `Dialog`/`AppDialog`/`Drawer`/`DetailPane` 顶层写 `if (!open) return null` 掐死退场动画（须透传 `open` 并按需用 `useRetainedItem` 防退场闪空）。

## 4. 弹层、面板、空态与通用控件

| 目录 / 文件 | 导出组件 | 适用场景 |
|---|---|---|
| `shared/components/shells` | `AppDialog`、`AppDrawer`、`requestConfirm`、`requestConfirmWithChoice`、`AppConfirmDialog`、`showAppToast`、`dismissAppToast`、`MarkdownView`、`LoadingState` | 统一 Win11 模态栈（`modalStackStore`）、命令式确认、Toast 队列转发（唯一挂载壳为 `shared/components/Toast.tsx`）与安全 Markdown |
| `shared/components/EmptyState.tsx` | `EmptyState`（`shells/EmptyState.tsx` 兼容重导） | 全应用唯一空态（支持 `iconName` / `badge` / `decorated` / 主次操作，统一配 `closure-fade-in`） |
| `shared/components/panel` | `PanelShell`、`PanelHeader`、`PanelToolbar`、`PanelBody`（支持 `stateKey`）、`PanelSection`（内置 `SpringCollapse`）、`PanelRow`、`PanelFooter`、`PanelLoading`、`PanelEmpty`、`PanelError`（含 `closure-fade-in`） | 全部侧栏/页内面板统一壳（`designSystemGuards` 守护） |
| `shared/components/detail-pane` | `DetailPane`（tabs 自动 `ContentTransition`）、`useRetainedItem`、`createDetailPaneStore` | 页内可调宽停靠详情栏（`< 900px` 自动覆盖层） |
| `shared/components/settings` | `SettingsPageHeader`、`SettingsGroup`、`SettingsCard`、`SettingsExpander`（内置 `SpringCollapse` + `keepMounted`）、`ExternalMcpDiscoverySection`（Wave 17 自 `features/agent-panel/` 迁入，采用 `AlertBanner`/`FieldError`/`InlineNotice` 挂于 `ResearchSettingsPage.tsx` `<SettingsExpander>`）、`useDialogMotion` | Win11 设置卡片族、全局设置共享段与弹窗动效钩子 |
| `shared/components/` 顶层 | `SegmentedControl`（`pill`/`compact` 含 `useId()` 隔离 `layoutId` 滑块）、`Collapsible`（内置 `SpringCollapse`，禁原生 `<details>`）、`NavIndicator`、`ResizeHandle`、`ContextMenu`、`Portrait`、`ErrorBoundary`、`Toast` | 分段单选、折叠块、导航指示条、拖拽调宽、右键菜单、立绘与唯一 Toast 宿 |
| `shared/components/react-bits` | `ShinyText` | 轻量二次元脉冲点缀（受 §6 预算与单循环动效上限约束） |
