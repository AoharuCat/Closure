# UI 模块结构 - 分层 / 样式组织 / api / i18n / store

> Closure `@closure/desktop-ui` 渲染层模块边界与组织约定（0.5.0 基线）。源码：`apps/desktop/client/ui/src/`。不含组件层级（[component-hierarchy](component-hierarchy.md)）、布局模型（[layout-and-pages](layout-and-pages.md)）、主题 token（[theme-tokens](theme-tokens.md)）、设计系统（[design-system](design-system.md)）。

## UI 分层（依赖方向单向）

`app -> pages -> widgets -> features -> shared`，高层依赖低层，**低层不得反向依赖高层**：

| 层 | 路径 | 职责 |
|---|---|---|
| `app/` | `app/App.tsx` | 顶层页面切换、全局 bootstrap effect（模型/偏好/事件订阅/可观测性/AGY 自动配置）、顶层错误边界与全局浮层拼装 |
| `pages/` | `pages/{projects,workspace}/` | 顶层页面入口，组合 feature / widget / shared，不承载重度领域逻辑 |
| `widgets/` | `widgets/{layout,projects}/` | 跨 feature 的页面级外壳与复用块（`WorkspaceLayout` / `WorkspaceProjectScope` / `WorkbenchRail` / `ProjectCard` / `ProjectNameDialog` / `ProjectsEmptyState` 等） |
| `features/<domain>/` | 37 个 feature | 具体产品域（含独立子工作台、协创内核 UI、抽屉、对话框与面板；W4 已将 4 大神页 `AtlasEditor.tsx` 733L / `DeconJobPanel.tsx` 799L / `ImageStudioEditor.tsx` 648L / `SceneDetailPane.tsx` 752L 全部拆清至 `< 800` 行；反重力对话框重构将 `features/agent-panel/AgentInput.tsx` 由 `1,030L` 拆清至 `464L` 移出 god-file 债务，拆出 `composer/` 8 个子模块：`BorderBeamOverlay.tsx` / `composerBeamPalettes.ts` / `ComposerAttachMenu.tsx` / `ComposerAttachmentChips.tsx` / `ComposerModelMenu.tsx` / `ComposerContextRing.tsx` / `ComposerSpeedMeter.tsx` / `ComposerFooterBar.tsx`） |
| `shared/` | `api` / `components`（含 `shells/`） / `data`（含 `referenceCredits.ts` / `referenceLicenses.ts`） / `dev` / `diff` / `hooks`（含 `useWindowFullScreen.ts`、`useDesktopSystemEvents.ts`） / `i18n` / `model` / `platform`（含 `macosShortcuts.ts`） / `store` / `styles` / `themes` | 跨 feature 共享原语、弹层壳、契约、离线参考署名、平台适配与系统事件钩子、工具、全局/双层状态与样式 |
| `dev/` | `dev/` | 开发态样板页（`#/dev/fluent` 等设计系统对照页），不进入生产导航 |

feature 入口组件职责 = 状态选择 + 子视图编排 + 页面局部布局；子视图 / 局部 hook / 纯工具 / 局部类型独立职责时拆独立文件；纯渲染辅助 / 树结构处理 / 路径转换 / 排序 / payload 构建不写 JSX render 体里。

**feature 清单（37 个，源码核实）**：
- **外壳与导航**：`top-bar` / `side-nav` / `bottom-panel` / `status-bar` / `command-palette` / `notifications` / `observability` / `onboarding` / `tour`
- **左侧面板**：`project-tree` / `search-panel` / `timeline` / `world-state`
- **创作核心页**：`overview` / `outline` / `structure` / `writing` / `writing-rules` / `editor` / `agent-panel` / `cocreation` / `deep-creative`
- **设定与图谱**：`setting` / `characterGraph` / `atlas` / `foreshadow` / `assets`
- **资料与手艺**：`materials` / `craft` / `decon` / `kb-index` / `source-updates`
- **配置与运维**：`model-settings` / `research-settings` / `safe-delete` / `tasks` / `usage`

通用 UI 原语放 `shared/components`（Fluent 2 统一出口在 `shared/components/fluent/`，含 `<FluentIcon>`、对话框、下拉控件等；W4 统一 4 弹层壳与 3 展示原语在 `shared/components/shells/`：`<AppDialog>`/`<AppDrawer>`/`requestConfirm()`/`<AppToast>`/`<MarkdownView>`/`<EmptyState>`/`<LoadingState>`；全局悬停省略号滚屏 `hoverEllipsisScroll.ts` 在 `shared/components/motion/`）；只属某业务域的组件放回该 feature 内部；被多 feature 复用的 schema / 验证辅助放 `shared/<domain>/`。

## 样式文件组织

`shared/styles/` 分层（非扁平）：

```
styles/
├─ tokens.css          # 颜色 token，YAML 构建生成（禁手改，见 theme-tokens）
├─ global.css          # 唯一入口，按序 @import 其他文件
├─ scales.css          # 尺寸/圆角/字号/层级/焦点环/动效（主题无关，手改）
├─ materials.css       # 原生/模拟材质、亚克力/玻璃表面类（.closure-layer/.closure-acrylic/.closure-glass）
├─ motion.css          # closure-* 关键帧与动效总闸
├─ base/               # 基础原语：components.css / fonts.css（内置 WOFF2 字体）
├─ components/         # 全局原语样式：ellipsis-marquee.css（悬停省略号滚屏）
├─ layout/             # 应用外壳：workspace / topbar / sidebar / statusbar / pages / projects / notifications / settings
└─ editor/             # 编辑器：tiptap / outline / script / image-studio / file / timeline / calendar-rules
```

- **首屏路由级 CSS 拆分（W4A 已落地，`index-*.css <= 350 KiB`）**：`global.css` 仅保留首屏外壳与框架层 `@import`（`fonts`/`tokens`/`scales`/`materials`/`motion`/`base/forms`/`motion-components`/`panel`/`portrait`/`layout/{topbar,workspace,statusbar,notifications,sidebar,pages,projects}`/`base/components`/`observability`/`ellipsis-marquee`），严格保持其级联顺序；页面、编辑器、设置对话框与重度 feature（如 `writing/`、`characterGraph/`、`cocreation/`、`source-updates/`、`onboarding/`、`agent-panel/`、视觉工作室 `visualStudio.css`）的样式随对应懒加载路由或弹窗 chunk 按需加载，避免首屏入口 CSS 膨胀突破 `scripts/check-bundle-size.mjs` 的 **`<= 350 KiB`** 硬门禁，并遵守 [design-system](design-system.md) §19。

## HTTP / IPC 调用边界

所有外部调用统一放 `shared/api/*.ts`（含 W4A + Batch 2 `shared/api/cocreationKernel.ts` 封装全部 26 条受守卫 `cocreation:*` IPC，均经 preload 桥 `window.closureDesktop`）；slice 和组件**只调这些 helper**，不直接写 `fetch` 或 `window.closureDesktop.*`。UI 不直连后端，全经 preload 桥（contextIsolation 安全边界，见 [shell/ipc-handlers](../shell/ipc-handlers.md) 与 [shell/security-vault-sandbox-contract](../shell/security-vault-sandbox-contract.md)）。

## 全球 10 语 i18n、图标与 store

- **10 语零硬编码与编译期懒加载**（硬契约见 [i18n/multilingual-contract](../i18n/multilingual-contract.md)）：
  - 0.5.0 官方锁定 10 语 LTR（`zh-CN`/`zh-TW`/`en-US`/`ja-JP`/`ko-KR`/`es-ES`/`fr-FR`/`de-DE`/`pt-BR`/`ru-RU`），注册表单源在 `shared/i18n/locales.ts`；UI 文案按 **16 域 × 10 语 = `160` 份 YAML**（单语 **`14,900`** 叶键，全 10 语 `149,000` 条，`857` UI 文件 `0` 违规）组织，配套 `scripts/i18n-sync.mjs` 保注释 AST 同步与死键扫描；后端 DTO `*Zh` 字段在非中文语种下优先走结构化 `code`→`t(...)` 本地化 helper（`*Zh` 仅作缺译兜底）。
  - 用户可见文案统一走 `useI18n`（`t` / `tOr` / `hasKey` / `tArray`）或非 Hook `translate` / `translateOr`，**禁止新增硬编码显示文本**；改动基线 `shared/i18n/zh-CN/<domain>.yaml` 必须同批同步全部 10 语并保留 `{var}` 占位符。
  - 编译期经 `vite-plugins/i18nPrecompilePlugin.ts` 产出 `virtual:closure-i18n/manifest`，运行时按激活 locale 懒加载单语分包（`en-US` 回落），**严禁 `import.meta.glob(..., { eager: true })`**。
  - `ClosureFluentProvider` 同步 `document.documentElement.lang = getLocaleMeta(resolvedLocale).htmlLang`，全局挂载零 DOM 改动 `installHoverEllipsisScroll(document)` 与 `useDesktopSystemEvents()`（`shared/hooks/useDesktopSystemEvents.ts`，订阅 `onExternalOpen` 严格执行 `00000` 沙盒拦截与 `useConfirmStore` 确认路由，并订阅 `onPowerEvent` 派发与退订清理）；macOS 波次 B 同步在 5 处组件（`ProjectTree`/`FileTabBar`/`AssetsDetailPane`/`AssetsPanel`/`MaterialRow`）经 `isMacPlatform()` 动态切换 10 语 Finder/Explorer、`shared/components/settings/{fonts.ts,FontPicker.tsx,AppearanceSettingsPage.tsx}` 补齐 macOS CJK 字体预设 + `listSystemFonts` 竞态守卫 + `.ttc`/`.otc` 拦截提示、`shared/export/exportBuilder.ts` + `ExportDialog.tsx` + `CoverStudioPanel.tsx` 补齐 `ko-KR`/macOS CJK 与等宽字体栈，以及 `MineruConfigSection.tsx` 提供 macOS 引导与一键切在线 API。
- **图标统一 `<FluentIcon>`**：产品操作图标统一经 `shared/components/fluent` 的 `<FluentIcon>`（或 `fluentAgentIcons` / `fluentCardIcons` 白名单直引 `@fluentui/react-icons`），**禁止混用彩绘 Emoji 或已卸载的 Material 字形**（详见 [design-system](design-system.md) §19）。
- **词表与 store 单源**：
  - 策展词表/清单（类型轴值、`craft_type` 等）读 `@closure/shared-contracts` 词表单源（`genre-taxonomy` / `craft-type-vocab`），组件内禁硬编码副本。
  - `appStore.ts` 只组合 slice（spread）；项目级状态必须 `registerProjectReset`（见 [state-management](state-management.md) `resetRegistry`）。

## 验证

```bash
pnpm --filter @closure/desktop-ui typecheck
pnpm --filter @closure/desktop-ui lint
node scripts/check-i18n-parity.mjs --require-all-10
```

## 反模式

- ❌ 低层反向依赖高层（如 `shared/` 调 `features/`）。
- ❌ 组件或 slice 直写 `fetch` 或 `window.closureDesktop.*`（必须走 `shared/api/*.ts`）。
- ❌ 硬编码用户可见文案、漏同步 10 语 YAML、或在渲染端使用 eager 全量加载 YAML。
- ❌ 混用彩绘 Emoji 作为功能图标、或跨层单独 import `shared/styles/` 子文件 / 乱改 `global.css` `@import` 顺序。
- ❌ 新项目级状态不加 `registerProjectReset`（导致跨项目数据泄漏）。
