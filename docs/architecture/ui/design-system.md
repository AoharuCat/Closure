# UI 设计系统规范（Closure）

> **做任何新 UI、新面板、新功能界面之前先读本文件。** 它是 Closure 视觉与交互的唯一依据：Windows 11 原生质感（Mica / Acrylic / Fluent 2 控件与动效）+ 中度二次元点缀。配套自查清单见 [new-ui-checklist](new-ui-checklist.md)（W8 定稿）；颜色/尺度 token 的管线细节见 [theme-tokens](theme-tokens.md)。

## 0. 三条总原则

1. **内容优先**：正文、对话正文、表单等阅读面永远清晰、稳定、不透字。材质和动效只服务层次与反馈，不抢内容。
2. **一处定义，处处复用**：颜色走 YAML → `tokens.css`；尺度/动效走 `scales.css`；材质走 `materials.css` 的共享类；面板、空态、动效、星芒走 `shared/components` 的共享组件。**不在业务 CSS 里重新发明它们。**
3. **任何效果都可关闭**：透明效果关、动画效果关、系统减少动态/降低透明度时，界面必须仍然完整可用，只是变得朴素。

### 0.1 UI设计先查复用（2026-10-18用户确认；2026-11-30 Wave 15 强化）

每批UI规划和实作前，先盘点项目已有组件/交互，再查Fluent UI官方组件与设计模式，最后按实际缺口查React Bits等现成组件库。Fluent仍为主体；不能跳过查找直接重写同类组件，也不为“用库”替换已有合适实现。

- **写前强制查目录**：新增任何反馈条、弹窗、抽屉、卡片、徽章、空态、加载态前，**必先查阅本文 §23「全应用唯一 UI 复用目录与界面克制/常态静默原则」与 `apps/desktop/client/ui/src/shared/components/README.md`**，严禁在 `features/**` 内私造第二套提示条、状态圆点、原生 `<button>`、单行 `<MessageBar>` 或自定义 `@keyframes` 旋转/脉冲动画（由 `designSystemGuards.test.ts` 机械拦截）。
- **零 Tailwind CSS 决策**：Closure **不引入 Tailwind CSS**；遇到 Tailwind / Radix / Aceternity / React Bits 生态中的优秀动效或微交互，一律基于现有 **Fluent UI v9 + `motion/react` + `@number-flow/react` + Closure 语义 Token** 进行 Clean-Room 复刻，并沉淀为 `shared/components/motion/`（或 `shared/components/react-bits/`）下的共享原语统一复用。

在该任务设计里列出“界面职责 → 现有/上游组件 → 直接复用、最小适配或不采用及原因”，附官方来源与查阅版本。选型需对照受控状态、键盘/焦点、中文输入、窄窗、主题与减少动态、失败/恢复及实际依赖/许可；演示自动完成/计时/百分比不能充当真实业务状态。

只有现有实现和现成库都不覆盖的业务差异才自行实现，并写明缺口。优先复用设计与源码，不引入第二套基础控件、状态权威或重复动画框架。用户认可候选不等于具体方案确认，原UI设计关口继续有效。此规则适用于后续所有UI批次。

## 1. 视觉层次（五层栈）

| 层 | 是什么 | 怎么实现 | 规则 |
|---|---|---|---|
| ① 系统材质 | 窗口底：Win11 Mica / Mica Alt / Acrylic；macOS 毛玻璃；其他平台模拟材质 | shell `windowMaterial.ts` 解析 + `backgroundMaterial` / `vibrancy`；模拟材质为 `.app-material-sim` | 业务代码不碰；由用户在外观设置选择 |
| ② 环境层 | 应用内壁纸（可选） | `.app-wallpaper` | 壁纸优先于材质；已有 `html[data-wallpaper]` 覆盖块 |
| ③ 框架层 | 标题栏、侧边导航、文件树、状态栏 | `--chrome-fill` 等 token，材质生效时半透明 | 直接落在材质上，不加自己的背景块 |
| ④ 内容层 | 主内容区、页内面板 | `.closure-layer` / `--layer-fill` | 圆角 `--radius-layer` + 细描边；阅读面不透明或 ≥0.9 |
| ⑤ 浮层 | 菜单、Popover、Tooltip、Toast、命令面板、通知中心 | `.closure-acrylic`（已接入共享 `MenuPopover` / `PopoverSurface`，详见 §16） | 浮层内的列表项静止透明，hover / 焦点才有填充；**对话框不用亚克力**，按 Win11 ContentDialog 规范为不透明表面 + 暗色遮罩 |

液态玻璃 `.closure-glass` 只用于**少数浮动元素**：工作台输入框、浮动按钮/展开把手、图例卡、欢迎卡（时间轴小地图用亚克力）。禁止用它铺大面积文字底板。

## 2. `<html>` 数据属性（CSS 的唯一开关）

由 `ClosureFluentProvider` 在绘制前写入，只在值变化时写（根节点属性抖动会扰动 Fluent 焦点管理）。

| 属性 | 取值 | 含义 |
|---|---|---|
| `data-theme` | light / dark | 解析后的亮暗 |
| `data-palette` | serene / sakura / skyline | 主题预设（素雅 / 樱霞 / 晴空） |
| `data-material` | mica / mica-alt / acrylic / vibrancy / simulated / none | **实际生效**的窗口材质（shell 回传；透明效果关时为 none） |
| `data-platform` | win32 / darwin / linux | 平台，按平台微调时用 |
| `data-transparency` | on / off | off 时所有模糊与半透明退为不透明 |
| `data-motion` | full / reduced | 用户「动画效果」开关。系统「减少动态效果」不写进这个属性，与 `data-motion="reduced"` 共同由 `motion.css` 的三档规则（CSS）与 `isReducedMotion()`（JS）同步兜底 |
| `data-typing-reveal` | on / off | 用户「输入渐显与滑行光标」独立开关（`typingRevealEffect`，默认 `true`，持久化 `'closure.typingRevealEffect'`）；严格受 `animationEffects === false` / `data-motion="reduced"` 一票否决 |
| `data-wallpaper` | on / 缺省 | 已设壁纸 |

写新样式时：需要随透明/动效变化的，**用这些属性做选择器**，不要自己读 store 或平台。

## 3. 颜色与主题预设

- 三套预设 × 亮暗 = 6 组合：素雅（基础 `light.yaml` / `dark.yaml`）、樱霞、晴空（`shared/themes/palettes/<id>.<mode>.yaml`，**只写覆盖键**）。
- 预设只能覆盖强调族（`accent` / `accent-strong` / `accent-soft` / `accent-2` / `active-indicator` / `notice-bg` / `on-accent` / `primary`）与 ≤3% 中性色偏。语义色（error / warning / success / info / diff）**禁止**出现在预设里，构建脚本会拒绝。
- `accent-2` 是渐变第二色，只用于装饰：助手光环、玻璃边缘高光、进度条、导航选中指示条、Composer 聚焦光晕。主按钮保持 Fluent 纯色品牌色。
- 数据语义色（线索配色、情绪/节奏/校验叠加层、diff 增删）不随预设改变含义。
- 对比度底线：正文与小字 ≥ 4.5:1，大字与图标 ≥ 3:1，6 组合全部达标且无豁免（`test/themePaletteContrast.test.ts` 守护）。新增颜色 token 时同步把配对加进该测试。
- 局部预览某个预设（如色板）：元素自带 `data-theme` + `data-palette` 即可局部取到该预设的变量（预设块是无宿主限定的属性选择器）。

## 4. 材质、亚克力、玻璃（`materials.css`）

| 类 / 变量 | 用途 |
|---|---|
| `.closure-layer` | 内容层表面 |
| `.closure-card` | 通用卡片（layer 底、8px 圆角、1px 描边、hover 抬升 1px） |
| `.closure-acrylic` | 应用内亚克力（着色 + `--blur-acrylic` 模糊 + 约 3% 噪点） |
| `.closure-glass` | 液态玻璃（模糊 + 饱和 + 渐变描边 + 顶部内高光 + 柔影） |
| `.closure-glass--interactive` + `useGlassPointer(ref)` | 指针跟随高光 |
| `--blur-acrylic` 30px / `--blur-glass` 18px / `--saturate-*` / `--radius-layer` 8px / `--radius-glass` 14px / `--elevation-2…28` | 尺度与阴影 |

- `backdrop-filter` **只允许**出现在 `materials.css` 的共享类里（`designSystemGuards` 守护）。要模糊就套共享类，不要在业务 CSS 里写。
- 不做 SVG 折射（W0 实测与纯模糊无肉眼差别）。
- **原生窗口材质下应用内模糊不可用**（2026-10-01 真机实证）：Mica / Mica Alt / Acrylic / macOS 毛玻璃要求窗口背景完全透明，而 Chromium（Electron 37）在透明窗口上不对 `backdrop-filter` 做模糊——表面只剩半透明着色，背后文字清晰透出。`materials.css` 在这些材质下把 `.closure-acrylic` / `.closure-glass` 退为不透明的 `--acrylic-fallback`（亚克力保留噪点、玻璃保留描边高光阴影）；模拟材质与「无」窗口不透明，应用内模糊正常。**验证模糊效果必须在真实窗口参数下做**（独立实验页不算），截图用 CDP `Page.captureScreenshot` 放大看（CDP 截图里透明窗口像素显示为黑色，属正常）。
- 亚克力与玻璃类用双类选择器（`.closure-acrylic.closure-acrylic`）压过 Fluent 注入样式；玻璃的 `position` / `border-radius` 在 `:where()` 里，组件自己的定位优先。

## 5. 动效（`scales.css` token + `motion.css` 关键帧 + `shared/components/motion`）

- 时长：`--duration-ultra-fast` 50 / `--duration-faster` 100 / `--duration-normal` 200 / `--duration-gentle` 250 / `--duration-slower` 400 / `--duration-ultra-slow` 500ms，另配减少动态 B 档令牌 `--duration-reduced-fade`（150ms）与 `--duration-reduced-color`（120ms）。旧名 `--duration-fast`（100）/ `--duration-base`（200）/ `--duration-slow`（250）保留兼容，**新代码用新名**；没有 300ms 档，别自造。
- 曲线：`--curve-decelerate-max` / `--curve-decelerate-mid`（入场）、`--curve-accelerate-mid`（退场）、`--curve-easy-ease`（状态变化）、`--curve-spring`（星芒、指示条回弹）。
- 关键帧一律命名 `closure-*`（非此前缀的新关键帧会被护栏拦下）；**同时被动画的元素必须带 `closure-` 前缀的类**（或 `.stream-chunk` / `.app-material-sim` / 明确登记在 `motion.css` 覆盖集的布局动效类）。`motion.css` 统一维护 `html[data-motion="reduced"]` 与 `@media (prefers-reduced-motion: reduce)` 双门控**三档降级规则**（彻底废除 `global.css` 的 `0.01ms !important` 全局通配符核弹）：
  - **A 档（位移 / 缩放 / 布局 / 循环关键帧 / 流式擦除归零）**：时长令牌统一归 `0ms`，精确覆盖集施加 **`animation: none !important;`**（避免 Chromium 派生上百条 `0.01ms` 运行态动画），清除位移/布局过渡并把 `:active` 按压缩放覆写为 `transform: none !important;`（严禁写 `scale: 1` 或独立 `scale: none`——全仓统一用 `transform: scale(...)`，LightningCSS 会将 `scale: none` 降级编译为 `transform: scale(1)` 反而覆盖 `transform: none`）；
  - **B 档（原位柔和淡入淡出 `120–150ms`）**：弹层、遮罩、提示、卡片、导航控件与 `.fui-Button` 保留原位 `opacity`（`--duration-reduced-fade`）/ 颜色与边框（`--duration-reduced-color`）过渡（`@media (prefers-reduced-motion: reduce)` 以 `html:root` 与 `html[data-motion="reduced"]` 保持 1:1 权重并压过 Griffel `0.01ms` 规则），保持状态切换清晰不生硬跳变；
  - **C 档（滚动行为）**：仅声明 `scroll-behavior: auto !important;`，不污染 `animation`/`transition`。护栏测试继续检查每个 `closure-*` 关键帧的覆盖范围。
- **四档物理预设单源（2026-11-30 Wave 16，`shared/components/motion/presets.ts`）**：
  - `SPRING_SNAPPY`（`type: 'spring', stiffness: 520, damping: 38, mass: 0.7`）：分段滑块、图标形变、微反馈与轻量提示条；
  - `SPRING_GENTLE`（`type: 'spring', stiffness: 420, damping: 38, mass: 0.8`）：折叠展开、短列表位姿重排；
  - `EASE_ENTER`（`duration: 0.2, ease: [0.1, 0.9, 0.2, 1]`）：Fluent 2 decelerate-max 非阻塞视图/内容入场；
  - `EASE_EXIT`（`duration: 0.12, ease: [1, 0, 1, 1]`）：Fluent 2 accelerate-mid 退场；
  - 常量门槛：`STAGGER_STEP_MS = 22`、`STAGGER_CAP_MS = 150`、`SHORT_LIST_LAYOUT_MAX = 20`。
- 根部唯一动效权威与运行时引擎（2026-11-30 Wave 15–16 统一收敛）：
  - **`MotionProvider`**（`shared/components/motion/MotionProvider.tsx`，已挂载于 `ClosureFluentProvider`）：同步桥接 **`@fluentui/react-motion`**（`MotionBehaviourProvider`）与 **`motion/react`**（`MotionConfig reducedMotion="always" | "user"` + 异步按需 `LazyMotion(domMax, strict)`），全站所有 Fluent WAAPI 动效、弹簧高度动效、视图过渡、短列表重排、流式滑行光标与数字滚动均受 `html[data-motion="reduced"]` 与系统 `prefers-reduced-motion` 双兜底统一管控。
- React 挂载/卸载、视图切换、短列表重排、复制反馈、流式光标与数字滚动动画用共享组件，不要手写：

| 组件 | 来源 / 底层 | 用途 |
|---|---|---|
| `MotionProvider` | `@fluentui/react-motion` + `motion/react` | 根部统一动效总闸（`MotionBehaviourProvider` + `MotionConfig` + `LazyMotion(domMax, strict)`） |
| `SpringCollapse` | `motion/react`（`m.div` + `AnimatePresence`，`SPRING_GENTLE`） | 弹簧高度展开/收起（支持 `keepMounted` + `inert` + `aria-hidden` 防键盘穿透）；已统一接管 `Collapsible` / `PanelSection` / `SettingsExpander` / `TurnTrace` / `ChainRunCard`；减少动态或 `jsdom` 下自动退化静态 DOM（真实浏览器/Electron 完整保留动画） |
| `ContentTransition` | `motion/react`（`m.div`，`EASE_ENTER`） | Tab / 视图 / Loading→Content 统一轻量非阻塞过渡（支持 `active` 保活显隐 + `hidden`/`inert`）；已接入 `DetailPane` tabs、`PanelBody`（`stateKey`）、`WorkspaceLayout.tsx` Atlas 保活与 `App.tsx` 项目页↔工作区（`distance={0}`）切换；减少动态或 `jsdom` 下自动退化静态 DOM |
| `AnimatedShortList` | `motion/react`（`AnimatePresence` + `layout="position"`，`SPRING_GENTLE`） | 非虚拟短列表（`<= SHORT_LIST_LAYOUT_MAX` 即 20 项）增删与位姿重排；超 20 项或减少动态自动降级静态零 `layout` 渲染 |
| `CopyIconButton` / `useCopyFeedback` | `motion/react`（`SPRING_SNAPPY`）+ Fluent `Button` | 全应用剪贴板复制→打勾统一微反馈（`copy`→`check` 弹簧形变、默认 `1600ms` 复位、Wayland 失焦容错，调用方提供多语言文案） |
| `GlidingStreamCaret` | `motion/react` | 流式正文与输入覆层共用的内联平滑滑行光标（Wave 17 调优 `GLIDING_CARET_SPRING` `320/30/0.5`，支持 `caretSource: 'stream' \| 'typing'`、`horizontalGap`、`clipToContainer`；读取 `[data-stream-caret-anchor="true"]`，响应 `html[data-motion="reduced"]`、`data-stream-caret="off"` 与 `data-typing-reveal="off"`） |
| `GlidingTextareaOverlay` | `motion/react` + `motion.css` | `<textarea>` 像素对齐透明覆层 Mirror Overlay + 复用 `GlidingStreamCaret`（Word Joiner `\u2060` 锚点 + 扣滚动条对齐），配合 `closure-stream-wipe-ltr` / `.closure-stream-reveal` / `.closure-stream-spark`，严守 IME/框选/粘贴大文本/滚动同步/零挂载 5 条防炸红线 |
| `AnimatedMetric` | `@number-flow/react` | 等宽数字平滑滚动（`tabular-nums`）；减少动态 / jsdom / 异常环境自动安全退化为静态 `<span>` |
| `ShinyText` | `shared/components/react-bits/ShinyText.tsx` | 思考中 / 运行中标签扫光（`closure-shiny-text`），`disabled` 或 `html[data-motion="reduced"]` 时静止可读 |
| `FadeRise` | `@fluentui/react-motion` | 页面/卡片/消息入场（淡入上移） |
| `ScaleFade` | `@fluentui/react-motion` | 浮层、气泡弹出 |
| `SlideIn` | `@fluentui/react-motion` | 抽屉（含共享 `AppDrawer`、`DetailPane` 与 `WorkspaceLayout` 底部面板进退场）、侧向进入、Toast |
| `CollapseMotion` | `@fluentui/react-motion` | WAAPI 高度展开/收起（既有直用场景保留；`Collapsible` / `PanelSection` / `SettingsExpander` 已统一升级至 `SpringCollapse`） |
| `StaggerGroup` | `@fluentui/react-motion` | 列表错峰入场（步长 `STAGGER_STEP_MS = 22ms`，封顶 `STAGGER_CAP_MS = 150ms`；子项需 key 且能接 ref） |
| `NavIndicator` | `shared/components/NavIndicator.tsx` | 导航选中指示条（Win11 NavigationView 式先拉伸后收拢；父容器 `position: relative`）。测量按父容器「渲染尺寸 ÷ 布局尺寸」抵消祖先缩放，可放在有缩放入场动画的对话框里 |
| `useSparkleBurst()` | `shared/components/motion/SparkleBurst.tsx` | 星芒迸发（发送、完成反馈） |
| `isReducedMotion()` / `useReducedMotion()` / `isTypingRevealEnabled()` / `useTypingRevealEnabled()` | `shared/components/motion/reducedMotion.ts` | JS 侧判断是否降级与输入渐显开关状态（监听 `html[data-motion="reduced"]`、`html[data-typing-reveal]` 与系统偏好；减少动态对输入渐显一票否决） |

- **性能保护区红线（Wave 16–17，严禁施加阻塞或重排动效）**：
  1. **3 处 `@tanstack/react-virtual` 虚拟列表**（`WritingChapterSidebar`、`AssetsPanel`、`ComposerProDeckDictionary`）：严禁套用 `AnimatedShortList`、`layout` 动画或逐行弹簧；
  2. **5 处编辑器/画布**（`TiptapEditor`、`CodeEditor`、`StoryTimeCanvas`、`AtlasEditor`、`CharacterGraph`）：画布与正文编辑区内严禁阻塞/重排动效，高频相机/选区态维持 `ref` 局部化；Wave 17 仅对 `TiptapEditor` 接入零依赖非侵入式 ProseMirror `Decoration.Inline`（`TiptapTypingRevealExtension`，不进文档/撤销/Markdown）与视口裁剪 `TiptapGlidingCaret`，**严格排除 `CodeEditor`**；
  3. **`FileTabBar` 切文件**：保持零动效即时切换；
  4. **`FileTreeNode` 大目录阈值**：子节点 `> 50` 时自动静态降级，不套 `SpringCollapse`；
  5. **`EditorStatusBar` 滚动数字防抖**：打字期间对 `AnimatedMetric` 施以 `600ms` 停顿防抖，切换章节（`scopeKey` 变更）时即时刷新。
- **弹窗/抽屉退场红线（Wave 16）**：严禁在 `Dialog` / `AppDialog` / `Drawer` / `DetailPane` 顶层写 `if (!open) return null` 提前卸载从而掐死退场动画——须始终透传 `open` 交由壳层控制进退场，并按需配合 `useRetainedItem` 防止退场期间内容闪空。
- 底线：动效不阻塞输入、不引起布局抖动；长任务期间同屏最多一处循环动画；所有动效在减少动态下即时完成且不丢状态信息。

## 6. 二次元点缀预算（中度）

| 元素 | 允许出现的位置 | 数量上限 |
|---|---|---|
| 助手头像（`assets/logo.png` 圆形 + 状态光环） | 工作台头部、助手消息、欢迎卡 | — |
| 星芒 `Sparkle`（✦ / ✧） | 欢迎卡、空态、发送迸发、成功 Toast、项目页欢迎区 | 单屏静态 ≤ 3、动态 ≤ 1 |
| 渐变（`accent → accent-2`） | 光环、玻璃高光、进度条、选中指示条、Composer 聚焦光晕 | — |
| 插画（logo 角标） | 工作台欢迎卡，≤ 96px | 每屏 ≤ 1 |
| 立绘 `Portrait`（可露希尔精英一/二） | `hero`：项目页欢迎区（e1）、关于页（e2）；`backdrop`：工作台展开态侧边等大面积留白处 | 每屏 ≤ 1；立绘所在屏静态星芒 ≤ 2 |

**禁区**：写作正文编辑区、大纲/结构主画布、Diff 内容区，不放任何装饰。

### 6.1 立绘用法（`shared/components/Portrait.tsx`）

- 只通过 `<Portrait variant mode side>` 使用，不要直接 `import` 立绘素材；组件负责「显示立绘」开关（关时返回 null）、`aria-hidden`、不接收指针事件、入场动效与减少动态降级。
- `backdrop` 宿主：`position: relative` + `container-type: inline-size`，内容层级高于立绘（立绘 `z-index: 0`，内容 `position: relative; z-index: 1`）；宿主宽度 < 640px 时立绘自动隐藏，设了壁纸时也隐藏。不透明度只用 `--portrait-backdrop-opacity`（亮 0.12 / 暗 0.1），不要在调用处另调。
- `hero` 的尺寸由宿主决定（给定高度或宽度上限）；关闭立绘后宿主要有合理的退路（如项目页退回 logo 点缀），布局不能塌。
- 立绘不能压在正文、表单或可点击控件下面影响阅读；新增使用位置前先确认不在禁区内，并补亮/暗截图。
- 版权：素材来自《明日方舟》，版权归鹰角网络；声明见 `NOTICE` 与 `docs/assets/README.md`，新增用法不需改声明，替换或新增素材时同步更新。

## 7. 面板统一规范（`shared/components/panel`）

所有面板（侧栏、工作台子视图、底部面板、页内列表/详情栏）用同一套结构。完整说明见任务 design §11，组件 API：

| 组件 | 要点 |
|---|---|
| `PanelShell` | `surface`: `chrome`（框架层）/ `layer`（内容层）/ `floating`（亚克力）；自动以 `PanelHeader` 标题命名 |
| `PanelHeader` | 40px；`icon` + `title` + `count`/`subtitle` + `actions`（前 3 个直接显示，其余进「更多操作」菜单）；默认 `h2`，测试按标题查询的面板迁移时可用 `titleAs="div"` |
| `PanelToolbar` | 36px，放搜索/筛选/切换 |
| `PanelBody` | 滚动区；可滚动时上下边缘渐隐；支持可选 `stateKey` 自动包 `ContentTransition(distance=0)` 做加载→正文纯淡入 |
| `PanelSection` | 可折叠分节（`aria-expanded`、键盘可操作）；Wave 16 统一接入 `SpringCollapse`，收起时内容卸载，需保活的用受控包装 |
| `PanelRow` | 32px（`compact` 28px）；hover 填充、`selected` 左侧指示条、`description` 双行、`meta` 尾部信息 |
| `PanelFooter` | 次要统计 / 主操作 |
| `PanelLoading` / `PanelEmpty` / `PanelError` | 加载骨架屏、空态（包 `EmptyState`）、错误（MessageBar + 重试）；`EmptyState` / `PanelEmpty` / `PanelError` 统一配轻淡入 `closure-fade-in` |

- 所有面板组件透传 `className` 与其余属性，迁移旧面板时保留原有选择器和测试依赖的 role / label。
- 加载、空、错误三态**必须**用上述组件，不要各写一套。
- 空态统一用 `EmptyState`（图标 + 星芒线稿 + 标题 + 说明 + 主/次操作）。

## 8. 多平台

- 窗口材质、缺字回退、窗口控件按平台自动处理（shell `windowMaterial.ts`、`uiFontFamily(platform)`、`WindowControls`）。业务 UI 不写平台分支；确需微调时用 `html[data-platform]` 选择器。
- **Linux 无边框窗口与消白闪契约**：Linux 维持无边框自定义最小化/最大化/关闭按钮（`WindowControls` 订阅 `system.onMaximizedChanged`〔`window:maximized-changed`〕并在存在事件桥时去除乐观本地反转；`TopBar` 仅 `platform === 'linux'` 在非交互区双击标题栏触发最大化）；主进程对非 macOS 启用 `autoHideMenuBar: true` + `setMenuBarVisibility(false)`，并经 `windowMaterial.ts` / `windowMaterialRuntime.ts` 的 `resolveOpaqueWindowBackground`（亮 `#faf9f7` / 暗 `#1a1c1b` / 自定义主题 `surface`）注入主题感知不透明 `backgroundColor`，消除 Linux 暗色启动/切主题白闪（Linux `auto -> simulated` 契约不变）。
- 系统材质跟随 `nativeTheme.themeSource`，shell 已按应用主题同步（否则深色界面后会透出浅色 Mica）。
- 应用默认字体：内置 Google Sans + Noto Sans SC，等宽内容用 Google Sans Code + 中文回退。`shared/themes/fontFamilies.ts` 是字体栈单源（与 `shared/styles/tokens.css` 同步），`base/fonts.css` 注册离线 WOFF2；UI、标题和未自选的阅读正文使用同一默认栈，字体轴和版本随资产 manifest 锁定。Windows Segoe UI / 微软雅黑、macOS 系统字体 / 苹方、**Linux CJK 回退链（`Noto Sans CJK SC` / `Noto Serif CJK SC` / `Noto Sans Mono CJK SC` / `Source Han` / `WenQuanYi Micro Hei` / `WenQuanYi Zen Hei`，同步覆盖 `fonts.ts`、`CoverStudioPanel.tsx`、`exportBuilder.ts`、`ExportDialog.tsx` 与主进程封面/导出/OAuth 回调）**只作缺字或加载失败回退，不改变 Win/macOS 首选字顺序。`--font-ui` 在渲染前写入一次，与 Fluent Base/Numeric 同源；Fluent Monospace 和 CSS `--font-mono` 同源。用户自选正文/导入字体优先，不改变字号、字重和行距。

## 9. 自动化护栏（违反即测试失败）

| 测试 | 守护内容 |
|---|---|
| `test/designSystemGuards.test.ts` | CSS 裸色值、裸 z-index（允许 `--z-*`、`calc(var(--z-*) ± 1..9)`、`auto`、局部 `-1/0/1/2`）、`backdrop-filter` 越界、非 `closure-` 关键帧、`closure-*` 动画未被减少动态覆盖。历史遗留记在 `designSystemGuards.baseline.json`，只减不增（修掉旧问题后从基线删除；设 `UPDATE_DESIGN_GUARDS=1` 重新生成） |
| `test/themePaletteContrast.test.ts` | 6 组合对比度 |
| `test/themePresets.behavior.test.ts` | 预设禁用键、`tokens.css` 与生成器输出一致 |
| `designSystemGuards` · `tsx-raw-color` / `tsx-bare-z-index` | `src/**/*.tsx` 里 `style={{…}}` 字面量的裸色值与裸 z-index（`zIndex` 数字只许 -1/0/1/2）。全仓基线为 0。不覆盖 `style={常量}` 与 Griffel `makeStyles` |
| `designSystemGuards` · 面板护栏 | 侧栏/底部面板入口（ProjectTree / SearchPanel / TimelinePanel / WorldStatePanel / BottomPanel）与所有 `features/**/*Panel.tsx` 必须渲染 `<PanelShell`，否则在 `PANEL_SHELL_EXEMPTIONS` 登记原因与归属波次；豁免条目已用上 PanelShell 或文件已删时测试失败（豁免只减不增） |
| `designSystemGuards` · 下拉框护栏 | 全应用下拉框统一使用 `shared/components/fluent` 的 `Select` / `Dropdown` / `Combobox`，禁止在 `src/**/*.tsx`（独立 `studio/embed` 除外）手写原生 `<select>`，禁止从 `@fluentui/react-components` 直引 `Select` / `Dropdown` / `Combobox`，且禁止在业务 CSS 里给 Fluent 下拉/输入件叠加外层 `border` / `padding` / `background` |
| `designSystemGuards` · 零原生 `<details>` 护栏 | 禁止在 `src/**/*.{ts,tsx}` 出现裸 `<details>` 元素（基线 0），折叠展开统一使用 `Collapsible` / `Accordion` / `CollapseMotion` |
| `designSystemGuards` · 零裸原生输入护栏 | 禁止在 `src/**/*.{ts,tsx}` 手写原生 `<input type="checkbox\|radio\|range">`（仅显式豁免 `MarkdownView.tsx` GFM 只读复选指示，豁免只减不增），交互控件统一走 `shared/components/fluent` 的 `Checkbox` / `Radio` / `Slider` 或共享 `SegmentedControl` |
| `designSystemGuards` · `DialogSurface` 动效与全局类护栏 | 凡渲染 `<DialogSurface` 的业务 TSX 文件必须调用 `useDialogMotion`（`DIALOG_MOTION_EXEMPTIONS` 只减不增），且（除 `AppDialog`/`overlays` 外）必须携带 `closure-global-dialog` 类（`dialog-global-class`，`DIALOG_GLOBAL_CLASS_EXEMPTIONS` 只减不增），防止弹窗漏接动效、不透明底带或「动画效果」开关 |
| `designSystemGuards` · Fluent 2 圆角与胶囊护栏（§22 + Wave 15） | 禁止对 `.fui-Button` / `.fui-Tab` / `.fui-Input` 覆写 `--radius-pill` / `999px`；禁止非纯数字文本 `<Badge>` 新增 `shape="circular"`；**`pill-radius-ratchet`** 将全仓 CSS `border-radius` 中的 `999px` / `--radius-pill`（排除 `.closure-progress*`、`Switch`、`::after` 指示线、圆形头像/滑块手柄及独立 Composer 胶囊）纳入只减不增基线棘轮 |
| `designSystemGuards` · `messagebar-multiline` / `no-bare-messagebar` | 扫描全仓 `<MessageBar>`：未显式传 `layout="multiline"` 立即报错（防窄栏 36px 塌陷）；`shared/components/` 外禁止直接渲染裸 `<MessageBar>`，统一改用 `AlertBanner` 或 `PanelError`（存量进基线只减不增） |
| `designSystemGuards` · `no-raw-alert-container` / `no-raw-status-container` | 禁止在原生 HTML 容器（`div`/`p`/`span`/`section`/`aside`）上手写 `role="alert"`（仅放行 `shared/components/feedback/` 与 `PanelStates.tsx`）或 `role="status"`（放行 `feedback/`、`PanelStates`/`LoadingState`/`PageSkeleton`/`*Skeleton` 与 `sr-only`/`visually-hidden` live region），防止私造第二套报错/状态条（存量进基线只减不增） |
| `designSystemGuards` · `no-duplicate-status-keyframes` | 禁止在 `shared/styles/motion.css` 以外的 CSS 定义名称含 `spin\|rotat\|pulse\|ping\|breathe\|blink\|shimmer` 的 `@keyframes`，防止重复造旋转/脉冲/扫光关键帧（存量进基线只减不增） |
| `designSystemGuards` · `no-raw-action-button` | 禁止业务 TSX（`shared/components/` 与 `dev/` 外）手写裸 `<button>`（精准放行 `role="radio\|tab\|option"`、`aria-expanded` 折叠头及 `closure-settings-card` 整卡按钮），统一改用 Fluent `<Button>` / `<ToggleButton>`（存量进基线只减不增） |
| `designSystemGuards` · `agent-panel-status-mount-whitelist` | 扫描 `AgentPanel.tsx` 与 `AgentMessages.tsx` 的 `*Banner`/`*StatusStrip`/`*NoticeStrip`/`*IncidentCard`/`*UnlockCard` 挂载白名单（只减不增），强制新态势统一汇入 `AgentAttentionRail` / `WorkbenchTaskCapsule`，防同屏堆叠多张红卡 |
| `designSystemGuards` · `no-orphan-css-modifier` | 扫描全仓 `src/**/*.tsx` 声明的 `--error`/`--warning`/`--paused`/`--running` BEM 修饰类，校验至少在一个 CSS 文件中存在对应选择器，防孤儿语义类静默失色 |
| **G1a / G3a** · `scripts/check-i18n-parity.mjs`（+ `scripts/quality/check-i18n-guards.test.mjs`） | 扫描 10 语 UI YAML 全部字符串叶子值：**G1a**（`scanRawUiEmojiInLocaleLeaves`）禁止界面 Raw Emoji / 裸符号（仅放行品牌星芒 `✦` 与 6 个 `outlinePage.v3.infoGap.legend_*` 矩阵图例白名单键，0 债务硬错）；**G3a**（`scanForbiddenAuthorJargonInLocaleLeaves`）禁止 15 组内部研发黑话回流作者可见文案（保留合法计费 `Token` 与下载 `SHA-256` 校验） |
| **G1b** · `designSystemGuards` · `no-raw-ui-emoji` | 扫描 `src/**/*.{ts,tsx}`（排除 `dev/`、`shared/i18n/`、注释、`import` 行、品牌星芒 `✦` 及显式 `// emoji-guard-allow: <reason>` 正则清洗器行），禁止裸渲染 Emoji 与 `✓`/`✕`/`✗`/`⚠`（棘轮收紧至 0） |
| **G2** · `designSystemGuards` · 动效与减少动态 4 条 0 债务硬错 | ① `no-microsecond-reduced-motion`（全仓 CSS 永禁 `0.01ms`/`.01ms`）；② `no-reduced-motion-scale-prop`（减少动态规则内禁独立 `scale: none\|1`，不误伤 `--*` 自定义属性）；③ `no-workspace-layout-keyframes`（`@keyframes closure-workspace-*` 与 `.workspace-{body,sidebar,agent-pane,main}` 过渡禁 `grid-template-columns`/`width`/`height`/`margin-left`/`padding-left`/`border-width`，精确保护 `.icon-rail` 折叠悬停展开）；④ `workspace-sidebar-closing-grid-auto`（`workspace.css` `.workspace-sidebar--closing` 必同时声明 `grid-column: auto` 与 `position: absolute`） |
| **G3b** · `scripts/check-architecture.mjs` · Rule 16 `no-bare-app-get-version` | AST 守卫 `apps/desktop/client/shell/main/**`（仅豁免单源 `appVersion.ts` 与测试），拦截 `app.getVersion()` / `electronApp.getVersion()` / `electron.app.getVersion()` 及可选链调用，杜绝未打包开发态回退显示 Electron 版本 |
| **G4a / G4b / G4c** · 壳层几何 / 沙盒只读 / A11y 护栏 | **G4a**（`designSystemGuards`）：锁定 `shells.css` `.closure-app-drawer-root` `top: var(--closure-topbar-height, ...)`（禁 `top: 0`/`inset: 0`）、`body:has(.status-bar)` 避让底栏及右抽屉左描边；**G4b**（`test/wave3Guards.test.tsx`）：端到端守卫 `createRecentProjectsSlice` 拦截与自清 `projectId: '00000'` / `isSandboxShowcase: true`；**G4c**（`designSystemGuards`）：`no-clickable-in-aria-hidden` 禁止 `aria-hidden="true"` 元素或容器内挂 `onClick` / `<button>` / `<Button>`（仅放行点击关闭遮罩与只减不增显式豁免） |
| **G5** · `scripts/quality/ui-visual-probe.mjs`（`pnpm check:ui-probe`） | 隔离只读隐藏窗 CDP 视觉与 8 项不变量巡检 CLI（`CLOSURE_PRIVATE_PROFILE` + `CLOSURE_BACKGROUND_WINDOW=1` + `1280×800@1x` / `1100×760@1x` DPI 归一化 + `finally` 强杀与清临时目录），支持 `--self-test` 离线验证断言器与 `--screenshots <dir>` 留档 |

## 10. 框架层与侧边导航（W2）

| 区域 | 层 | 填充 |
|---|---|---|
| 标题栏 `.workspace-topbar`、导航 `.icon-rail`、停靠侧栏 `.workspace-sidebar`、状态栏 `.status-bar` | 框架 | `--chrome-fill`，彼此之间不画分隔线 |
| 主区 `.workspace-main.closure-layer`、工作台外框 `.workspace-agent-pane` | 内容 | `--layer-fill` + `--layer-stroke` + 8px 圆角（工作台外框只加描边与圆角裁切） |
| 窄窗浮层侧栏 `.workspace-sidebar--overlay` | 浮层 | `closure-acrylic` + `--elevation-16` |
| 工作台展开把手 `.agent-side-tab` | 浮动元素 | `closure-glass`（`z-index: calc(var(--z-base) + 1)`，模态打开时退回 `var(--z-base)` 并去阴影） |

- **展开把手防穿透红线（Wave 10）**：`.agent-side-tab` 必须停留在内容层 `calc(var(--z-base) + 1)`，且在任意模态 `[role="dialog"]` / `[role="alertdialog"]` 打开时退回 `var(--z-base)` 并移除阴影，严禁穿透弹窗遮罩 scrim。
- 框架色铺在各框架元素与 `.workspace-row`（内容层所在的行）上；**内容层叠在框架色上时用补偿填充 `--layer-on-chrome`**（材质态按 a′ = (a_layer − a_chrome) / (1 − a_chrome) 取层色的 59% / 51%，壁纸态取 `--surface` 的 35%），合成后不透明度与 token 接近、内容层仍比框架略亮（暗色略暗）。新增内容层容器若直接放进 `.workspace-row`，同样要换成补偿填充，不能再铺一层 `--layer-fill`。内容层里的子容器（`.workspace-panel-content`、底部面板、文件标签条）不再重复铺表面。
- 内容层与框架之间留 4px 间隙（`--space-2xs`），间隙与框架同色（2026-10-01 用户拍板「缝隙要补上」：露出原始壁纸 / 材质会像一圈描边）；停靠侧栏连同把手所在的 4px 一起铺框架色。
- 侧边导航分组顺序：工作区（工作台）置顶 → 创作 → 资料与设定 → 工具 → 侧栏（2026-10-01 用户拍板）。图标栏项 36px、展开态主导航项高收紧至 **32px** 并附底部滚动渐隐 `mask-image`、4px 圆角；选中 = 填充 + 图标品牌色 + `NavIndicator`。指示条**只跟随页面项**（`aria-current="page"`）；侧栏/工作台/设置是开关（`aria-pressed`），只用填充表达。`selectionKey` 要包含会整体改变几何的形态（图标栏 ↔ 文字导航）。
- 标签条（文件标签、底部面板标签）用横向 `NavIndicator`。选中标签可能被前序标签推动而自身尺寸不变，调用方要把影响前序标签宽度的状态（顺序、脏标记、固定）编进 `selectionKey`。
- 拖拽调宽把手 `ResizeHandle`：4px 透明轨道 + 两侧各 6px 命中区；hover / 键盘焦点 / 拖动中（`data-dragging`）才显示 `accent → accent-2` 细线；`pointerup` / `pointercancel` / `lostpointercapture` 都会收尾。
- 状态栏右端常驻命令面板入口：文字「命令面板」+ 键帽（`kbd.status-bar-kbd`，Windows / Linux `Ctrl Shift P`，macOS `⌘ ⇧ P`），点击打开命令面板。新增全局快捷功能时同样要有可见入口，不能只靠快捷键。后台状态胶囊 `.status-bar-hydration` 必须限宽省略，右侧命令面板键帽容器 `.status-bar-palette` 固定 `flex-shrink: 0`，严禁在窄窗或长文案下裁切右缘 `P` 键帽。
- 动效：项目页 ↔ 工作区用 `App.tsx` `ContentTransition(distance={0})` 纯淡入切换；工作区内页面切换 `<FadeRise key={`page:${activePage}`}>` 只做入场，保活重视图（`WorkspaceLayout.tsx` 中 Atlas）用 `ContentTransition active` 保持挂载并切 `hidden`/`inert`；`WorkspaceLayout` 底部面板用 `SlideIn` 进退场；侧栏面板互切用 `<FadeRise distance={4}>`；`FileTabBar` 文件标签切换不做动效，`FileTreeNode` `>50` 子节点自动静态降级。状态栏不放循环动画（保存中的旋转图标除外，类名 `closure-status-spin`）。
- 停靠侧栏与工作台开合（`useSidebarMotion` + `workspace.css`）：`workspace-body` 网格固定 3 列，**彻底禁用 `grid-template-columns` / `width` / `margin-left` / `padding-left` / `border-width` 逐帧布局过渡**，主内容区在帧 0 一次性落位、零逐帧挤压重排；开合与全屏切换一律由纯合成层关键帧（`transform` + `clip-path` + `opacity`：`closure-workspace-sidebar-open/close`、`closure-workspace-agent-open/close`、`closure-workspace-workbench-expand/unexpand`）驱动，关闭态（`--closing`）固定在左/右缘叠加退场至结束再卸载/切入 `--collapsed`。`useSidebarMotion` 通过单调序列号 `seq` 与宿主元素 `animationend`/`animationcancel`/`transitionend`/`transitioncancel` 事件即时收尾（连点切换立即撤销旧监听器与旧计时器），仅保留 `SIDEBAR_MOTION_MS`（300ms）作一次性安全兜底。拖拽调宽、窗口缩放、跨断点停靠 ↔ 浮层翻转及减少动态效果下均即时。
- PanelShell 迁移约定：旧根类保留在 `PanelShell` 上；此前没有标题元素的面板用 `titleAs="div"`；需要保留自动化类名的头部动作放 `extra` 槽里用 `PanelHeaderAction className=…`；必须保留 `role="alert"` 的错误态直接传给 `PanelError`；加载态复用功能自己的文案作 `PanelLoading label`。
- 星芒预算：`PanelEmpty` 默认带两颗星芒。提示 / 无结果 / 过滤后为空，以及底部面板这类安静表面一律 `decorated={false}`；只有真正的空库、未开项目、未初始化保留装饰。
- Fluent 宿主几何：标题栏菜单钮、窗口控制钮、状态栏文字钮、展开把手等需要 ≥ 双类特异性才能压过 Griffel；自定义 `:hover` 背景需要 (0,3,0) 以上。

## 11. AI 对话工作台（W3）

- **头部**：身份区（`AgentAvatar` md + 助手名 + 状态文字）→ 参与档 `Select`（独立显示，窄栏换到第二行，只改 `order`，DOM/Tab 序不变）→ 一级动作（新会话 / 历史 / 展开）→「更多操作」溢出菜单（压缩上下文、创作模式、方法论库等；Wave 17 已移除冗余 `AgentSettings` / 面板设置入口，外部 MCP 发现迁至全局设置 `ResearchSettingsPage.tsx`）。**通用规则：头部一级动作 ≤ 3，其余进溢出菜单；持续态开关用 `MenuItemCheckbox`（`aria-checked` 承接旧 `aria-pressed`），视图入口用 `MenuItem`，禁用体现为 `aria-disabled`。**
- **头像状态** `deriveAgentAvatarStatus`：等待你 > 思考中 > 出错 > 空闲。等待你 = 待回答提问 + 工具确认卡；尺寸 sm 20 / md 28 / lg 56；`aria-hidden`，状态语义由旁边文字承载。
- **循环动画归属（R3.4，同屏至多一处）**：运行中尚无流式占位 → 消息区「思考中」占位行头像光环；占位已建、正文未到 → 该消息身份行头像光环（推理在流时让给推理区 shimmer）；正文在流 → 流式光标；对话视图被子视图遮住 → 头部头像光环。头部头像在对话视图可见时只显示静态环。
- **消息**：助手消息 = 身份行（Leader 显示助手名，`title` 保留 Leader；子代理「子代理 · 角色」；模型徽标；hover 时间）+ 无气泡正文；用户消息 = 右对齐不透明气泡（圆角 12/12/4/12）。入场只对单条追加播 `closure-agent-msg-enter`，首轮装载、会话切换、批量到达、历史回放不播。
- **卡片 `.agent-card`**：不透明填充 `--agent-card-fill` + 1px `--agent-card-stroke` + `--radius-card` + 左侧 3px 状态色条 `--agent-card-accent`。**新卡片根元素加 `agent-card`，自己的规则里只设 `--agent-card-accent`（必要时 `--agent-card-fill`），不再写边框/圆角/底色。**
- **欢迎卡** `AgentWelcome`：纯展示，阶段判定与 chip 发送逻辑仍在 `AgentMessages`，作为 props 传入。
- **Composer（反重力悬浮胶囊输入框，2026-11-26 重构）**：
  - **模块化拆分与 God-File 清债**：`AgentInput.tsx` 由 `1,030L` 瘦身至 `464L`（移出 `no-god-file-over-800-lines` 债务），拆出 `features/agent-panel/composer/` 下 8 个高内聚子模块：`BorderBeamOverlay.tsx`、`composerBeamPalettes.ts`、`ComposerAttachMenu.tsx`、`ComposerAttachmentChips.tsx`、`ComposerModelMenu.tsx`、`ComposerContextRing.tsx`、`ComposerSpeedMeter.tsx`、`ComposerFooterBar.tsx`。
  - **悬浮胶囊几何与面板降噪**：`.agent-input-area.closure-glass` 采用 `22px` 圆角、3px 双层微框投影与展开态居中（`max-width: 800px`），禁用 `.closure-glass::before` 杂边、静息隐藏顶部 resize 灰条（悬停显现）；移除顶栏旧 `.agent-context-usage` 横条与常规运行中重复 `.agent-current-model-chip`；输入框内去框，保留全部 IME / 键盘 / 草稿语义；**`+` 附件菜单（`ComposerAttachMenu.tsx`）收口为极简 `2+1`**：主弹出层仅保留「上传文件…」「上传图片…」，且仅当项目存在非空章节/已打开文件/收件箱/资产图片/材料/手艺卡时才显示底部二级子菜单「引用项目内容 ›」（空项目彻底隐藏）；`@内置指南`（`craft-kb`）与 `结构 pattern` 移出 `+` 号改由 AI 自动调用（手艺页与结构画布保留全量手动入口）。
  - **工作态流光 `BorderBeamOverlay`（Canvas 2D 真弧长 Voronoi 双 Pass 光弧 + Reduce Motion 降级，详 §19.20）**：由 `borderBeamRenderer.ts` 以真弧长 Voronoi 线性/锥形渐变场 + 双 Pass 轮廓内裁切渲染零断层光丝与内向微晕，`0.45s` 淡入 / `0.55s` 淡出、空闲 0 动画；激活严格受真值门控 `isRunning && !agentViewReadonly && !hasPendingQuestion && !sessionSwitching`；在 `@media (prefers-reduced-motion: reduce)` 与 `html[data-motion="reduced"]` 下自动切入 `paintStaticReducedMotionFrame` 静态内裁切柔光边。支持 8 档色板（`antigravity` 六色虹彩、`aurora`、`sunset`、`amber`、`glacier`、`nebula`、`theme` 跟随主题、`off` 关闭），全量色值写入 `slots.yaml` / `slots.dark.yaml`（零裸色），偏好经 `STORAGE_KEYS.composerBeamStyle` 持久化，可在顶栏 `···` 溢出菜单与设置→外观 `VisualEffectsSection`（附迷你胶囊实时预览）双入口切换。
  - **底栏双区工具条（`@container input-footer` 渐进折叠，360px 窄侧栏零溢出）**：
    - 左区：`+` 附件菜单 + **双区模型/思考/10 槽 `taskPresets` 下拉**（`ComposerModelMenu`，`min(376px, 92vw)`；上区切对话模型保留 `fallbacks` + 单行内联思考强度含 Gemini 解锁 + ChatGPT Plan 历史兼容校验与一键新建会话提示；下区 10 槽分工预设仅调 `applyTaskPreset` + `loadModelConfig` 保 `activePreset` + 跳转设置页）+ **SVG 上下文环 Popover**（`ComposerContextRing`，未知窗口隐藏，弹层直达真 `#2 FinalContextInspector` 与一键压缩）+ **真 `tok/s` 码表**（`ComposerSpeedMeter`，流式剔除 TTFT 500ms 滑窗估算 `~XX.X tok/s` → 终帧用真实 `usage.completionTokens / streamDurationMs` 校准并跨空闲保留）；
    - 右区：无框幽灵盾牌权限两档直切（`🛡️ 执行` / `讨论`，调 `workbench:set-mode`，360px 窄栏折叠为 28px 纯盾牌图标，`00000` 沙盒禁用执行态）+ **「创作议会 + `#6` 抽卡变体」双图标** + 动态直出快进 + 33px 高对比正圆主动作钮（星芒仍挂 `.closure-agent-send-host` 仅在发送通过门禁后迸发）。
  - **MIT 视觉参考署名**：Clean-Room SVG 光弧与色板/窄栏折叠节奏分别参考 **`ismnoiet/border-beam-ios`**（MIT）与 **`WhiteBr1ck/agy-powertools`**（MIT `2.15.5`），已在 `shared/data/referenceCredits.ts` 与 `shared/data/referenceLicenses.ts` 规范登记并离线可读原文。
- **出字分片** `useStreamChunks(tailText, tailStart, { effect, active, revealed, track })`：片段 key = 绝对偏移，50ms 窗内归并，单条 fresh ≤ 12；挂载时既有文字全部 settled；非活跃 / 直出 / 特效「无」/ 减少动态时退化为单个 settled 片段。全局同时播放 > 3 路时，后开始的消息整段降为 `fade`（`closure-stream-fade`，在 `motion.css`）。推理区固定 `glow-soft`。**不改 `useSmoothReveal`，不改头部 Markdown 轨。**
- **展开态立绘背景**：`.agent-panel--expanded .agent-panel-main` 为宿主（`position: relative; container-type: inline-size`），首位渲染 `<Portrait mode="backdrop">`，其余直接子元素 `position: relative; z-index: 1`。窄栏不渲染。
- **UI 展示净化与 23 步节点可读映射（Wave 10）**：
  - `shared/utils/markdown.ts` 的 `sanitizeAgentDisplayContent` 在围栏/行内代码块外剥离残留协议占位标签（`<tool_call_placeholder>` / `</tool_call_placeholder>` / `<call:mcp_...>` / `</call:mcp_...>`），同时严格保真小说正文尖括号（如 `<系统提示>` / `<>`）与代码块内原样空白；
  - `features/agent-panel/interruptedWorkFormat.ts`（`humanizeChainNodeId` / `sanitizeNodeIdsInDetail`）在 `InterruptedWorkBanner` / `WorkbenchTaskCapsule` / `ChainRunCard` 为全部 23 步写章节点与未知节点 ID 提供 10 语可读映射，严禁向作者裸露内部 kebab-case/snake_case 节点 ID。
- **Wave 15 对话工作台体验统一契约（2026-11-30）**：
  - **Lex 块级稳定流式 Markdown + `GlidingStreamCaret`**：流式正文通过词法块切分稳定挂载已闭合块、仅增量更新尾块，并以行内锚点驱动的 `GlidingStreamCaret`（`shared/components/motion/GlidingStreamCaret.tsx`）取代外部 sibling `.agent-stream-tail` 与旧 250ms 轮询，消除 Markdown 重排闪烁与光标跳行；
  - **单一思考执行状态机 + `ShinyText` 扫光**：收口并存的思考/执行占位指示为单一状态机，活跃思考/工具汇总行统一复用 `ShinyText`（`shared/components/react-bits/ShinyText.tsx`）扫光并在空闲或 `html[data-motion="reduced"]` 时自动静止，恪守同屏至多一处循环动画；
  - **3 级统一反馈体系与折叠/复制收口**：对话面板内的阻断/重试错误统一走 `AlertBanner`（Wave 16 默认支持 `animated` 弹簧轻入场），轻量非阻断提示走 `InlineNotice`，紧凑局部输入校验走 `FieldError`，微状态点与数字计数走 `StatusIndicator`（全量来自 `shared/components/feedback`），彻底废除手搓错误盒与 6px 裸圆点；`TurnTrace` 与 `ChainRunCard` 统一接入 `SpringCollapse`（含 `keepMounted` + `inert` + `aria-hidden`），消息复制统一走 `CopyIconButton`。
  - **人设双名与自动水合**：`features/agent-panel/useLeaderDisplayName.ts`（`useLeaderDisplayName`）统一解析全局/项目覆写人设并呈现 **`brand · personaShort`**（如 `可露希尔 · 毒舌编辑`；未选子人设时仅显品牌名），并在工作台入口自动水合人设配置，同步覆盖顶栏、消息头、议会横幅与欢迎区；
  - **全屏统一阅读宽度与无内联头像流**：展开态消息流、输入胶囊与队列抽屉统一锁定 `--chat-reading-max-width: 760px` 中轴阅读列；对话消息流取消每条助手消息内联头像，保持纯文字流清爽阅读（头像保留于头部身份区与欢迎卡）；
  - **回合撤销收口**：`TurnReverseUndoAction` 并入消息底部 `.agent-msg-meta` 操作栏，不再单独占用一条额外横幅或行。

## 12. 项目选择页（W4）

- 结构：`.projects-page` → `.projects-scroll`（唯一滚动区，`isolation: isolate`）→ `.projects-ambient`（背景色块层）+ `.projects-content`（max-width 1120px）→ `ProjectsWelcome` + `.projects-recent`。页头品牌条已移除（TopBar 已显示品牌）。新建 / 打开只在欢迎区。
- 欢迎区：`h1` 时段问候（5–11 早、12–17 午、其余晚）+ 副标题 + 新建（primary）/ 打开（secondary）；右列为精英一立绘 hero，宿主给高度 `clamp(240px, 40vh, 380px)`、宽度用 `aspect-ratio` 预留；欢迎区 ≤ 820px 时裁成上半身，≤ 560px 时隐藏艺术列。关闭立绘时用 `usePortraitsEnabled()` 分支到 96px 圆形 logo（`.projects-welcome--logo`），布局不塌。
- 背景色块：径向渐变 + `color-mix()`，不用 `backdrop-filter` / `filter`；`closure-projects-drift` 长周期漂移，是本屏唯一的动态装饰；透明效果关、设了壁纸、`forced-colors` 时整层隐藏。
- 星芒：欢迎区 1 处；立绘开时空态 `decorated={false}`（整屏 ≤ 2）。
- 项目卡片：仍是 Fluent `Button`（右键、ContextMenu / Shift+F10、焦点恢复不变）；16:10 封面，无封面或加载失败时用 4 个 token 渐变预设之一（按路径稳定散列）+ 书名首字；hover 上移 2px + `--elevation-8`；键盘焦点补 outline（Fluent 内嵌焦点阴影会被封面盖住）。网格 `repeat(auto-fill, minmax(208px, 1fr))`，`StaggerGroup` 错峰入场，键 = 项目路径（刷新不重播）。
- 项目对话框（新建 / 复制 / 重命名）：不透明表面，宽 `min(480px, 100vw - 2rem)`，底部为横跨整宽的按钮带（Win11 ContentDialog）。W5 统一全部对话框时可把这组规则提升为共享类。

## 13. 设置与对话框（W5）

### 13.1 设置卡片族（`shared/components/settings/SettingsCard.tsx`）

| 组件 | 要点 |
|---|---|
| `SettingsPageHeader` | 分页页首：28px semibold 标题（`h3`）+ 说明 + 页级动作 |
| `SettingsGroup` | `<section>`，有标题时以标题命名；组内卡片间距 4px，组间 24px |
| `SettingsCard` | `icon` + `header` + `description` + 右侧 `action`；`children` 放整宽内容；`layout="stacked"` 控件独占下一行；不给 header 时为纯内容卡片；`disabled` 只降不透明度，不替控件设 disabled；`labelFor` 让标题成为 `<label>` |
| `SettingsExpander` | 可展开卡片：原生 button 承载 `aria-expanded`；展开区 Wave 16 统一接入 `SpringCollapse`（`keepMounted` 保留本地草稿并自动挂 `inert` + `aria-hidden` 防键盘穿透）；内部 `SettingsCard` 自动成为子行 |

- **纯展示**：卡片不持有业务状态；迁移时原控件（同组件、同 onChange、同 aria-label）原样放进 `action` / `children`。卡片根元素不设 role。
- 卡片与对话框底色取 Fluent 中性色（`--settings-card-fill` 等，定义在 `.closure-settings-dialog` / `.settings-page` 上，不能放 `:root`）：亮色「底 Background2 + 卡 Background1」，暗色反之，卡片恒比底亮且不透明。**旧 `--surface*` 在壁纸 / 材质态半透明，不能作对话框或卡片底色。**
- 「模型」「模型分工」两页已按 §13.4–§13.7 重做（W9）；联网研究、用量、知识库索引沿用原结构，只把分节容器换成卡片表面。

### 13.2 设置对话框

- 约 1120×820（`min(1120px, 100vw - 32px)` × `min(820px, 100dvh - 32px)`），**不透明**。左侧 `clamp(216px, 21vw, 232px)` 导航（Wave 10 由 `200–220px` 放宽以兼容日语/德语等较长标签）：搜索框 + 三组带图标导航项（36px）+ `NavIndicator`（`selectionKey` 必须包含可见页列表，搜索过滤会改变几何）；右侧唯一滚动区，分页以 `FadeRise` 入场。窄宽（≤640px）导航转横排，指示条隐藏。
- 关于页：品牌卡右侧精英二立绘（宿主给高度、`aspect-ratio: 1600 / 1168` 预留宽度，关闭立绘退回 logo，品牌卡 ≤560px 时隐藏立绘列）；立绘版权声明一行**无论立绘开关都显示**。
- 关于的「开源项目与授权」由设置与帮助双入口共用：依赖、参考与借鉴、随附资源都可搜索并离线读原文。参考项目须有明确采用记录，展示具体借鉴内容与来源，保持独立于依赖计数；不把仅调研过的候选自动列入。原文中的版权署名保留，不另加人物鸣谢名单。返回恢复入口焦点与宿主滚动位置。

### 13.3 共享对话框类

所有应用对话框 = `DialogSurface` + `closure-global-dialog` + 宽度档：`--sm`（440，确认 / 导出 / 关于）、`--md`（480，项目 / 更新提示）、`--lg`（640，快捷键 / 桥同意）、`--xl`（720，风格输入）。

- 表面 `--colorNeutralBackground1` 不透明；首段说明用 `closure-dialog-description`；**按钮带** `.closure-global-dialog .fui-DialogActions` 横跨整宽、贴边、**100% 不透明 Fluent 中性底带**（`--colorNeutralBackground3` 底带 / `--colorNeutralBackground2` 阀门条目卡，**严禁在 Win11 对话框内使用壁纸态半透明 `--surface-*`**）+ 顶分隔线、按钮右对齐；滚动内容区底部留 `--space-lg` 呼吸间距。只展示信息的对话框（关于、快捷键）不设按钮带。
- **`PreWriteReadinessModal`、`StaleChapterLeaveDialog`、`CreateSceneDialog` 统一接入 `closure-global-dialog`（Wave 10）**：写前阀门条目去除三层嵌套、徽标 `>= 12px` 独占首行，并通过 `humanizeValveAuthorHint` 对作者提示做自然人话清洗（仅剥离已知 schema 字段/文件名与内部角色名，保留合法大写缩写 `(POV)`/`(R18)`/`(AI)` 与草稿标识）。
- 宽度档与布局声明写双类（压过 Griffel 单类）。
- **进出动效与退场保护**：Fluent Dialog 自带动效只认系统减少动态，不认用户「动画效果」开关。**每个对话框都要接 `useDialogMotion(open)`**（`shared/components/settings/useDialogMotion.ts`）：`<Dialog {...motion.dialog}>` + `<DialogSurface {...motion.surface}>`。取值在每次打开时锁定，开着时切换开关不会重挂表面子树。**退场红线（Wave 16）**：严禁在 `Dialog` / `AppDialog` / `Drawer` / `DetailPane` 顶层写 `if (!open) return null` 掐死退场动画，须始终透传 `open` 并按需用 `useRetainedItem` 防退场闪空。

### 13.4 设置页内的二级页（列表 → 详情，W9「模型」页）

- 一个分页里需要「列表 + 单项编辑」时，用 Win11 设置的**二级页**而不是左右双栏：列表视图与详情视图在同一分页里切换（导航选中项、搜索、`openSettingsSection` 深链不受影响）。
- 列表项 = 整卡可点：**原生 `<button>`** 套设置卡片类（`closure-settings-card` + `__main/__icon/__text/__header/__description`）+ 尾部 `chevronRight`，按钮内只放 `<span>`；hover 填 `--settings-card-fill-hover`。不要给 `div` 卡片加 `role="button"`。
- 详情页首 = `SettingsPageHeader`，`title` 放面包屑（`<nav aria-label="位置">`：上级页名是返回按钮，`chevronRight` 分隔，当前项 `aria-current="page"`）；页级破坏性动作放 `actions`，新建时不显示。
- 视图切换 `<FadeRise key={viewKey} distance={4}>`；`viewKey` 用「进入详情的次数」，保存新建项（id 由空变实）不重挂。辅助组（如 Antigravity CLI 工具卡）只在列表视图出现。

### 13.5 草稿页的底部固定操作条与离开保护

- 只用于「编辑进草稿、点保存才落盘」的子页；即时保存的页不加。
- 操作条是详情根的最后一个子元素（`position: sticky; bottom: 0`，`--settings-surface` 底 + 顶部 `--settings-card-stroke` 分隔线；依赖 `.settings-dialog-page` 是唯一滚动容器，中间祖先不能设 `overflow`）。左侧状态（脏 =「有未保存的更改」；刚保存 =「已保存」），右侧「放弃」+「保存」；**不脏时两键都禁用**，脏时「保存」总可点，校验不过由提示说明原因。
- 校验失败 / 保存被拒：`MessageBar intent="error"` 放在操作条正上方（同在 sticky 区，始终可见），编辑即清除；不再同时发 toast。字段名用表单标签，不露 `timeoutSeconds` 这类内部名。
- 离开保护：`useSettingsLeaveGuard(dirty ? guard : null)`（`shared/components/settings/settingsLeaveGuard.ts`），不脏时传 `null`；`SettingsDialog` 在切分页 / 关闭前调用，无守卫时同步执行。确认统一走 `useConfirmStore.requestConfirm`（「放弃未保存的更改？」/「放弃更改」/「继续编辑」，danger）；页内「返回 / 打开另一项」复用同一个确认函数。
- 详情表单：单值字段 = `SettingsCard`（`labelFor` + 控件放 `action`，长输入 `layout="stacked"`，控件宽度写双类）；布尔用 `Switch`；少用的一组收进「高级」`SettingsExpander`，有自定义值时 `action` 放「已自定义」徽标；渲染层看不到的已存秘密值（API 密钥）= 空输入 + 占位「留空保持不变」+「已配置」徽标。页内 `MessageBar` 显式给 `layout="multiline"`。

### 13.6 环节展开卡（W9「模型分工」页）

- 一行有一个主选择、另有只在主选择确定后才有意义的次要设置时：每项一张 `SettingsExpander`，`header` = 项名，`description` = 一句话，主控件放 `action`（`aria-label` = 项名）。展开区放次要设置；主选择为空时只放一句提示。
- 收起时把已设置的要紧项作摘要接在说明后（如「 · 思考：高 · 回退 1 个」）。少用的细分项整体收进一张默认收起的 `SettingsExpander`，说明写清回落规则并补摘要（「已单独指定 N 档」）。组内分段用 12px semibold 次级色小标题，不再嵌 `SettingsGroup`。
- 测试注意：展开钮与展开区也以项名命名，按角色取主控件（`getByRole('combobox', { name })`），不要 `getByLabelText(项名)`。保留旧自动化类名（`.model-task-slot`）+ `data-slot`。

### 13.7 按能力分组的下拉与即时保存回滚

- 从「全部已启用模型」里选、但只有部分具备所需能力（向量 / 重排 / 视觉）时：不收窄选项，**排序 + 分组**——匹配的按供应商 `optgroup` 在前，其余进最后的「其他已启用模型」；首项「自动 / 未配置」，失效指派显式显示「已失效: …」。选项源 `groupEnabledModelsByCapability`（`shared/model/novelModel.ts`）。会触发重活的更换（向量模型 → 后台重建全部索引）先确认，取消不写。
- 即时保存页：每次保存都 `await`，不许 `void setX(...)`；失败由页面 hook（`useRolesSave`）toast「保存失败，已恢复」并在 store 仍是本次写入对象时回滚（期间已有更新写入则不覆盖）；`save` 不抛、返回成败，后续动作（如视觉探针）只在成功后执行。

## 14. 时间线面板（W6）

### 14.1 版本历史

- 提交图列色是**导航装饰**，随预设变化（与结构页线索色相反）：`.timeline-lane--c0…c5` 取 `accent` / `accent-2` / 二者混色 / `accent-strong` / 中性色 / 混中性色；颜色只经 CSS 类给出，TSX 不写 `stroke` / `fill`。线宽 2px 圆头；合并节点空心；HEAD 静态光晕环。
- 几何常量不变：列宽 18 / 行高 52 / 节点半径 6，`.timeline-commit { height: 52px }` 必须等于 `ROW_HEIGHT`。
- 提交行双行（说明 + 胶囊 / 时间 · 作者 · 变更数），视觉对齐 `PanelRow`；行尾操作 hover / `:focus-within` / 选中时浮现（opacity + 宽度：静止时 `max-width: 0` 不占位，窄侧栏里说明不被预留空位截短；不用 `display: none`，按钮留在 Tab 序里，键盘聚焦即展开）。「恢复到此版本」留在变更区底部（守卫要求先选中并加载 diff）。
- 变更状态 = 图标 + 文字，不只靠颜色。新提交入场只对排在旧 HEAD 之前的提交播放（首次加载、切项目、切分叉分支不播）。

### 14.2 叙事时间轴

- 钉驻面（泳道标签 / 角格 / 待编排列）必须不透明：壁纸态把 `--surface-container-*` 改成了半透明，钉驻面在壁纸态改用 Fluent `--colorNeutralBackground1/2`，否则横滚时卡片与列头从底下透出（2026-10-01 用户数据实测）。新增钉驻元素同样处理。
- 泳道标签列与角格 `position: sticky; left: 0` 钉左，右缘柔和阴影；斑马底只改 `background`；卷带是分组装饰，随预设着淡色；聚焦章节列头用 inset 下划线。
- **场景卡不挂 `.closure-card`**（其 hover 位移会进入 `getBoundingClientRect` 几何测量），视觉按它复刻：层填充 + 描边 + 阴影；hover / 选中 / 落位只改 `box-shadow`；拖拽按下 `scale(1.02)`（不改布局盒）；左 3px 线色条用 `linePalette`（数据语义，不随预设）；圆角保持 `--radius-sm`（与工作台 chip 同族锁）。
- 页面骨架（W10）：`.structure-layout`（flex 横排、`container-type: inline-size`、承载页面底色）> `.structure-main`（纵列）> `.structure-header`（工具条 32 + 小地图细条 36，**不在滚动容器里**）+ `.structure-page`（唯一滚动容器）；详情栏是 `.structure-layout` 末子。页头不滚动，所以不需要 sticky、`--z-page-chrome` 和不透明底：页头与画布都透明、共用宿主底色，只用 `--layer-stroke` 细线分隔（2026-10-01 用户：工具条背景与页面一致）。放进页头的组件不能再靠 `closest('.structure-page')` 找滚动容器，改为注入 ref（`TimelineMinimap scrollContainerRef`）。
- 工具条是平铺命令条（Fluent subtle 按钮 + 组间细分隔线）；图例是工具条「图例」按钮打开的共享 Popover（亚克力，内容恒为完整图例）；小地图是无卡片外观的整宽细条；右键菜单亚克力 + `closure-structure-popup` 进场。空态用 `EmptyState`。
- **两区可折叠 = 裁切不卸载**：区主体 `div.structure-zone-body` 是 subgrid 链成员，收起时 `height: 0; overflow: clip; visibility: hidden` + `inert`。必须用 `clip`（不建滚动容器、不破 subgrid 与后代 sticky），不用 `hidden` / `auto`；保持挂载让共享列轨、卷跳转、小地图测量、放置目标照常工作。任一区收起时不挂关联线层、隐藏 46px 间隙。收起态会话级（`structureSlice.structureZonesCollapsed`，不持久化、不随项目重置）。
- **定位进收起区**：凡「定位」类动作用 `structureZones.ts`——`preferVisibleInstance` 优先取展开区里的实例，`revealStructureTarget` 命中收起区时先展开、下一帧再滚动；横向的卷跳转只用前者、不展开。
- 「待编排」列：全书没有待编排场景时收窄到 56px（竖排标签 + 计数，绝对定位溢出到首条泳道的空单元格，不撑高表头行；`pointer-events: none` 保留放置目标），有一个就回到 220px。宽度单源 `pendingColumnWidthFor(...)`，共享列轨模板、名义列宽回退、小地图名义内容宽三处同源。
- 一次性高亮用 `sceneFlash.ts`（只切 DOM 类、只动 `box-shadow`）；「定位到场景」平滑滚动（减少动态下 `auto`）。**画布缩放保持即时**：缩放是 CSS `zoom`，所有测量按 rect ÷ zoom 换算，不能改 transform 过渡。
- **几何护栏**：`timelineGeometry`、`layout`、`useTimelineEdit` / `useWeavingEdit` / `useSceneGraphEdit`、`collectStackBands`、`useGridGeometry` 不改；凡改边框 / 内边距的元素保持外盒尺寸不变（用 `box-shadow` / `outline` / border-box 同宽描边）。
- **手动新建场景与无剧情线兼容（Wave 10）**：
  - `CreateSceneDialog`（`features/structure/CreateSceneDialog.tsx`）自管唯一 `modalStackStore` ID `'structure-create-scene-dialog'`，接入 `useDialogMotion(open)`，仅在 `closed -> open` 跃迁初始化表单（禁止打开期间因背景刷新清空用户输入），走合法 CAS `saveSceneGraph` 通道并在提交失败时给出可读错误提示，且标题回车提交必须守住 IME 组词态（`!e.nativeEvent.isComposing && e.keyCode !== 229`）；
  - 当 `scene_graph` 存在 `nodes.length > 0 && lines.length === 0` 时，必须由纯视图兜底泳道 `UNASSIGNED_LINE_ID` 渲染（覆盖 `ChapterWorkbench`/`NarrativeTimelinePanel`/`StoryTimeCanvas`/`TimelineMinimap`/`SceneDetailPane`），严禁回退空态或篡改源数据。

### 14.3 停靠详情栏（W10，结构页场景详情；可复用于其他页面）

- **不做跟随指针、可拖动的浮窗**（锚定位 / 翻转 / 钳位一整套机器，小窗够不到底、拖动后不能滚、被工具条点击误关）。改为页面布局行的末列：`aside[data-…]` + 内层 `PanelShell surface="layer"`（头部固定、`PanelBody` 唯一滚动区）。挂载点无条件渲染，无选中时组件返回 `null`。
- 宽度默认 360，左缘 `ResizeHandle` 320–520（左缘增量取反）；卡片在内容层里内缩 4px。宿主宽 < 900px（`@container (max-width: 899.98px)`）改为绝对定位覆盖层，表面 `--acrylic-fallback` + `--elevation-16`，层级 `--z-panel-overlay`。宽度 / 上次标签页是会话记忆（模块级小 store，不写 localStorage，测试 `beforeEach` 里重置）。
- 进出 `SlideIn from="right" unmountOnExit`；退场期间用渲染期派生的 `lastNode` 继续显示上一个对象，根元素 `inert`；挂起的防抖输入在关闭开始时冲刷。
- 头部：大字号标题输入 + 至多 3 个动作（定位、「更多」、关闭；删除等低频破坏性动作进「更多」）+ 一行只读身份信息。标签页放 `PanelToolbar`（`TabList size="small"`），`PanelBody` 带 `role="tabpanel"`。分组原则：能改的在前，只读参照在后。字段两两并排 `repeat(2, minmax(0, 1fr))`，标签在上。Fluent `Tab` 会多渲染一份隐藏加粗文字，测试按 `data-tab` 或 `.fui-Tab__content` 取文字。
- 说明文字用分节标题旁的 ⓘ（`span[role="img"][tabIndex=0][aria-label]` 包在 `Tooltip multiline` 里），不再放说明段落和彩色区域徽标；用作者语言写，不出现实现词。
- 关闭：✕、Esc（目标在输入框 / contenteditable / 对话框 / 菜单 / 列表框内时不关）、点滚动容器内的空白处（排除对象、表头、按钮、输入、菜单、对话框和栏自身；已脱离文档的目标不算空白）。点另一个对象只切换内容。监听挂 document capture 阶段，顺带记录打开方元素与来源区，供「定位」优先回到来源区。

## 15. 功能页页内面板（W7a / W7b）

| 场景 | 写法 |
|---|---|
| 页内列表栏 / 详情栏 | `PanelShell surface="layer"`，旧根类保留，在内容层里内缩 4px 成嵌套卡 |
| 栏头部是标签页 | 不渲染 `PanelHeader`，标签条自己占 40px 头部位 |
| 整页即面板（页面已在内容层上） | `PanelShell surface="chrome"`，避免卡中卡；`PanelHeader` 当页面头部，标题 24px |
| 文档画布里的导航列 | `PanelShell as="nav" surface="chrome" fill={false}` + `PanelRow as="button" compact` |
| 卡片式审阅面板（外层滚动） | `PanelShell surface="layer" fill={false}`（`--layer` 自带 overflow hidden，撑满会裁内容） |
| 工具条 | `PanelToolbar` 包旧容器（旧类名作测试锚） |
| 列表行 | 能换的换 `PanelRow as="button"`；DOM 不能动的只对齐视觉（32px / 4px 圆角 / hover 填充） |

- 加载态文案作 `PanelLoading label`（`role=status` 可访问名，不再是可见文字）；按文字断言的测试改 `getByRole('status', { name })`。
- **卡片** = `.closure-card`。hover 抬升只给「整卡可点」的卡；静态容器卡（含表单 / 列表）取消抬升。**阅读面不挂 `.closure-card`**（`--layer-fill` 材质态半透明），续写区、流式正文窗、设定详情保持不透明底。
- **标题层级**用 Fluent 字号 token：24px 页面标题 `--fontSizeBase600`、20px 分区 `--fontSizeBase500`、16px 卡片 `--fontSizeBase400`；列表分组头 12px semibold 次级色。不新造 `--text-*` 档。
- **11px 微标签例外**：正文与说明文字的字号地板是 12px，但「纯计数 / 键帽 / 胶囊」类微标签允许 11px（Win11 自身命令栏徽标同款），仅限既有这五处家族——`.closure-panel__count`（面板头部计数）、`.timeline-tag` / `.timeline-branch-pill`（版本历史标签 / 分支胶囊）、`.timeline-diff-count`（变更数徽标）、`.status-bar-kbd`（状态栏键帽）、`.search-result-group-count`（搜索分组计数）。新 UI 不再加新的 11px 位置；承载可读文案（哪怕是单个词的说明）一律 ≥ 12px。
- 间距：页面分节 24px、卡片网格 12px、卡内边距 16px。
- 星芒：每屏至多一处带星芒的空态；提示 / 无匹配 / 有内容但空闲等非真空状态 `decorated={false}`。
- 循环动画同屏 ≤ 1：写作页运行中只保留时间线运行节点的呼吸点，会话 chip 的呼吸点改为静态。
- 材料 / 手艺 / 拆书共用 `materials.css` 一套类：列表栏 = 卡片容器 `.materials-list`（**用 `overflow: clip` 不用 `hidden`**，否则表头 sticky 钉不住）；选中 / 展开 = 填充 + `inset 3px 0 0 var(--accent)` 指示条；分段切换 = Win11 SegmentedControl；三态用共享组件并透传原 `data-*` 锚；进度条用 `accent → accent-2` 渐变。拆书运行中的进度圆点不循环（同屏已有 Spinner）。
- 生图提示区是不透明输入面，`:focus-within` 给强调描边 + 柔光（与工作台 Composer 同语言）。
- **写作辅助抽屉与 Visual Studio 紧凑布局不变量（Wave 10）**：
  - 写作页 `.writing-aux-drawer` 悬浮覆盖断点统一与 `DetailPane` 对齐为 **`@container closure-detail-host (max-width: 899.98px)`**，配 28px 居中 subtle 关闭钮、审校抢救平台尺度列 `>= 144px`、锁定预览整数行高渐隐；
  - Visual Studio 顶栏严格单行（仅 `< 720px` 折行）+ Fluent `···` 溢出菜单 + 单一「配方与详情」入口（零重复）；Compose 采用 2×2 折叠摘要胶囊 + `position: sticky; bottom: 0` 不透明底主操作底栏（`--colorNeutralBackground1`）+ `<EmptyState>` 最小高度画布；Director 两行筛选统一 `primary` + `aria-pressed` 激活态；Cover 阶段与书名方式双列并排。
- **Fluent 宿主几何**：Griffel 会给 `DialogSurface` 注入 `max-width: 600px`、给 `DialogBody` 注入 grid 布局、给 Button 注入 `display: inline-flex`，单类覆盖无效——自定义宽度 / 布局 / 显隐一律写双类（必要时加 `max-width: none`）。

### 15.1 页内列表打开文档（W11a，PRD R13.7）

- 页面**自带列表**（写作章节列、设定文档列及同类）选中文档时在页内详情区编辑，不切 `mainView`；资源管理器 / 搜索 / 命令面板 / 助手工具打开文件仍走文件标签。
- 机制：`openFile(path, name, content, { activate: false })` 把文件放进 `openFiles`（自动保存、脏标记、外部改动横幅、关闭确认、会话快照同一套），不改 `mainView` / `activeFilePath`；渲染用 `features/editor/EmbeddedFileEditor`（冲突横幅 + `TextFileEditor`，头部带「在标签页中打开」）。页面自己记「当前打开的是哪篇」；读盘用序号 + 项目路径守卫，已在 `openFiles` 的直接复用（保住未保存改动）。
- 写作页主区分段「稿件 / 写作运行」；进审阅永远胜出（`setWritingPhase('review')` 同时切到写作运行）。`openWriting(chapter?)` = 切到写作页 + 选中该章 + 页内装入。
- 反模式：页内列表直接 `openFile(...)`（缺省激活）→ 整页换成文件标签视图，列表跟着卸载。
- **Fluent 组件上的显隐 / 布局规则必须双类**：`.x { display: none }` 与 Griffel 原子类同为 (0,1,0)，运行时注入在后者胜（设定页「返回列表」宽窗常显的根因）。jsdom 无 Griffel，只能锁 CSS 源面形态或真机看 computed。

### 15.2 共享停靠详情栏外壳与大纲页（W11c）

- 外壳 `shared/components/detail-pane`（`DetailPane` + `useRetainedItem` + `createDetailPaneStore` + `isBlankWithin` / `DETAIL_PANE_NON_BLANK_BASE`），行为与 §14.3 一致。宿主 flex 行加 `closure-detail-host`（`position: relative` + **具名**容器 `closure-detail-host`，避免被内部别的 inline-size 容器截胡），< 900px 改覆盖层（`@container closure-detail-host (max-width: 899.98px)`，写作页 `.writing-aux-drawer` 与之严格同源对齐）。新页面要停靠详情栏一律用它；结构页 `SceneDetailPane` 后续收敛到外壳。
- **portal 菜单的 React 点击会沿组件树冒泡回宿主**：整卡可点且内含「⋯」菜单时，卡片 `onClick` 先判 `e.currentTarget.contains(e.target as Node)`。
- 大纲页 = 页头（标题 + 字段状态命令区 `OutlineFieldStatus`）+ 整宽唯一滚动区（内容 max-width 1200）+ 阶段卡片网格（`repeat(auto-fill, minmax(240px, 1fr))`，整卡可点保留 hover 抬升，选中 = 描边 + 1px 阴影）+ 详情栏（概要 / 集纲 / 关联）。选中阶段、栏开合、草稿展开态按项目持久化（`outlineViewSlice`）；无持久化选中时软选中最近改动的阶段，**软选中不开栏**。
- 列表行拖拽只从把手发起（行里有输入框时整行 `draggable` 会把拖选文字变成拖行）；删除：结构性对象一律确认，空行直接删。
- 锁定 = 全部只读 + 顶部 MessageBar「解锁」。撤销 / 重做可限定字段：`undoField / redoField / canUndoField / canRedoField(scope?)` 取栈里最近一条属于该集合的记录（大纲页 `['outline', 'episode_outlines']`），缺省仍是全局栈顶；撤销前先冲刷挂起输入。
- i18n 加载器按顶层键浅合并：新键不能往已有命名空间另开文件追加，要么写进原文件，要么开新命名空间（大纲用 `outlinePage`）。

### 15.2b 设定页「列表 + 详情」两栏（W11b）

- 页面已是「内容层里内缩 4px 的嵌套卡」时，宿主 32px 内边距按页归零：页面样式表写 `.workspace-panel-content:has(> .xxx-page) { padding: 0; }`，页面自管页头内边距与 4px 内缩。
- 列表 = `PanelShell surface="layer"`；详情 = 不透明阅读面（`--surface-container-lowest` + 同描边同圆角），两卡间隔 4px，页头直接落在内容层上。详情不直接铺在内容层上（材质态合成约 0.92、壁纸态约 0.68）。
- 详情卡头 sticky 钉在详情滚动面顶部（不透明底，左右负外边距 + 等量内边距铺满滚动面宽）；卡头里的组内目录单行横向滚动，不换行。「跳到」先展开收起的组，下一次提交后再 `scrollIntoView`，滚前把目标分区 `scroll-margin-top` 设为卡头实测高度。
- 目录按钮可访问名用「跳到「X」」，不与组标题按钮「X」重名。
- 字段状态（版本 / 来源 / 需要重新生成 / 撤销重做 / 锁定）：锁定是 `ToggleButton`，可访问名恒定、按下态表达状态；撤销重做限定本页字段（设定页 `['asset_cards']`）。大纲与设定的状态组件形态相同，后续可上提为共享件。
- 共享分段单选原语 `SegmentedControl`（`shared/components/SegmentedControl.tsx` + `segmented-control.css`，弥补 Fluent v9 缺失）：内置 `role="radiogroup"` + `<button type="button" role="radio">`、WAI-ARIA roving tabindex（`ArrowLeft`/`ArrowRight`/`ArrowUp`/`ArrowDown`/`Home`/`End` 方向键移动即选中 + 自动跳过禁用项）、零特异性 `:where()` 的 `pill`/`compact`/`card`/`unstyled` 变体与 `renderOption` 槽位；Wave 16 为 `pill` / `compact` 接入 `useId()` 隔离的 `motion/react` `layoutId` 滑块（`SPRING_SNAPPY`，减少动态下退回静态填充）；全仓分段单选均收口于此。
- 测试：jsdom 的 `scrollIntoView` 桩在 `HTMLElement.prototype`，spy 要挂同一层；CSS 源面锁断言「不再出现某写法」时先剥注释。

### 15.3 侧栏面板的「分段 + 下钻」（W11d，世界面板）

- 220px 侧栏里有两张可下钻的总览列表时，不要常驻第二张：总览层 `PanelToolbar` = SegmentedControl（`role=tablist`，←/→ 漫游）+ 搜索（只作用于当前分段，两段各留搜索词，占位写清范围）。下钻后工具条换成「← 返回」+ 当前位置（单一返回替代双面包屑），返回落回原分段并用 `PanelRow selected` 标出上次进入的行。
- 详情视图每个只有一个滚动区，头部内容（过滤 chips、切线行、快照…）随列表一起滚，不做「固定 chrome + `overflow: hidden` + 内滚动列表」（窄栏里会把列表裁掉）。窗口化列表用 `useWindowedRows({ listRef })` 按列表在滚动区里的 `offsetTop` 起点计算。大块（快照）默认收起，展开限高自身滚动。
- 数据原文人话化：时点「第 N 时点」、路径首段按已知键映射（未知整条保留原文）、操作枚举映射，原文统一进 `title`。
- 不可用原因只在提示里时用 `disabledFocusable`；同一动作的鼠标快捷点（脊柱圆点）`aria-hidden` + `tabIndex=-1`，键盘只走可命名按钮。窗口化估高常量与 CSS 行高成对维护（`worldParts.tsx` 集中）。

## 16. 浮层统一（W7b）

| 浮层 | 表面 | 进出动效 | 层级 |
|---|---|---|---|
| 菜单 `MenuPopover`（含 ContextMenu、面板溢出菜单、标题栏菜单）、`PopoverSurface` | `closure-acrylic`（`overlays.tsx` 单点接入），8px 圆角 + `--layer-stroke` | Fluent 自带方向滑入 | `--z-context-menu` |
| Tooltip | `closure-acrylic closure-tooltip` | `closure-overlay-fade` 100ms，只动 opacity | `--z-tooltip` |
| Toast | `closure-acrylic closure-toast` | `closure-slide-in-right` 右侧滑入；成功提示带一颗静态星芒（计入预算） | `--z-notification` |
| 命令面板 | `closure-acrylic`，14px 圆角 + `--elevation-28`，遮罩为对话框的 45% | Fluent Dialog 进场；结果项前 8 项错峰 | `--z-confirm-dialog` |
| 通知中心 | `PanelShell surface="floating"` | `SlideIn from="up"` | `--z-notification` |

- 浮层几何写在 `materials.css` 的 `.closure-acrylic.closure-acrylic:is(.fui-MenuPopover, .fui-PopoverSurface, .fui-Tooltip__content, .fui-Toast)`，按 Fluent 根类限定。
- **不要给菜单 / Popover / Tooltip 加 CSS transform 关键帧**：Fluent 把定位写在同一元素的 transform 上，CSS transform 动画会覆盖定位，浮层会瞬移到左上角。Tooltip 只能动 opacity。
- 用户「动画效果」关时，`overlays.tsx` 的 `Menu` / `Popover` 包装传 `surfaceMotion={null}`（Fluent 只认系统减少动态）。
- **Toast Footer 网格布局（Wave 10）**：带操作按钮的 Toast（如 2A 待同步提醒）必须使用 Fluent `<ToastFooter className="closure-toast-actions">` 并设置 **`grid-column: 2 / -1`**（配合 `primary` / `secondary` 按钮层级），严禁放裸 `<div>` 落入第 1 列挤压正文。
- **浮层内的列表项静止透明**：Fluent `MenuItem` 自带不透明底色，铺在亚克力上会变成一格格色块。`materials.css` 用 (0,3,0) 规则把亚克力里的 `.fui-MenuItem` 静止置透明，hover / 键盘焦点 / 子菜单展开填 `--menu-item-hover`，按下 60%，禁用项不填，危险项（`closure-menu-item--danger`）悬停填 error 12%。命令面板选中项同理改为半透明填充。新浮层里的行同样不要铺不透明底色。
- **下拉框全局统一 Fluent 原生样式（2026-11-07 用户确认）**：全应用所有下拉框统一从 `shared/components/fluent` 引入 `Select` / `Dropdown` / `Combobox`，禁止使用原生 HTML `<select>`（独立 iframe `studio/embed` 除外）。`overlays.tsx` 中 `Select` / `Dropdown` / `Combobox` 统一渲染 Fluent 2 原生下拉触发器与 `Listbox` 亚克力浮层（`closure-acrylic` + `.fui-Option` 静止透明、悬停/聚焦填 `--menu-item-hover`；单测 `jsdom` 环境 `Select` 自动回退 `FluentSelect` 保持 `HTMLSelectElement` 测试兼容）。业务 CSS 对下拉框宿主只允许设置宽度与伸缩布局（`width` / `min-width` / `max-width` / `flex`），严禁在包装层或内部元素上叠加自定义 `border`、`padding`、`background` 或胶囊圆角（避免双描边或破坏 Fluent 原生外观）。

## 17. 开发态样板页（R11.4）

- 入口：开发构建下打开 `#/dev/fluent`（`src/dev/FluentSamples.tsx`，生产构建整段剔除），页首切到「设计系统」分组（`src/dev/DesignSystemSamples.tsx`）。
- 内容：表面与材质（`closure-layer` / `closure-card` / `closure-acrylic` / `closure-glass` 压在渐变与文字上，可直接看出当前材质下模糊是否生效）、面板族、三态与空态、设置卡片、导航指示（竖 / 横）、动效（重播入场、星芒迸发）、助手头像四种状态与四种出字特效、立绘。
- 页首可切主题、三套预设、透明效果、动画效果、显示立绘，**只改内存状态**（不调 setter、不存偏好），离开样板时恢复（`test/designSystemSamples.test.tsx` 守护）。
- 新增或修改共享件时先在这里补一块样板，再在 3 预设 × 亮 / 暗下看一遍；真机看样板：`vite build --config vite.sample.config.mts --mode development`（需 `NODE_ENV=development`，否则 `import.meta.env.DEV` 为假、样板被剔除）后用 `ELECTRON_RENDERER_URL=file:///…/index.html#/dev/fluent` 启动。

## 18. 待改进（各波提出，尚未处理）

- `PanelHeader` 支持标签页、可换行的 `meta` 槽；`PanelAction` 与 `EmptyState` 动作支持 `className` / `data-*`；`PanelError` 允许不渲染默认标题；`PanelRow` 容纳「主按钮 + 并列操作」；`PanelLoading` 可见说明行；`.closure-card--static` 静态卡修饰类；标题层级共享类；`NavIndicator` 支持单次不播动画、感知被兄弟元素推动、横排方向；紧凑空态默认不加星芒；Fluent `MotionBehaviourProvider`（需直接依赖 `@fluentui/react-motion`）统一关闭内建动效后可让 `useDialogMotion` 与 `surfaceMotion={null}` 包装退役
- （已处理）壁纸态内容层四周间隙色差——见 §10 补偿填充。

## 19. 0.5.0 根治重构与 W4 UI 架构硬契约（2026-11-25 更新）

> 来自 0.5.0 全盘根治重构（Wave C / D 及 W4A / W4B / W4C），所有新增或改造 UI 组件必须遵守：

1. **浮层默认尺寸零特异性（`:where()`）**：
   - `shared/components/fluent/overlays.tsx` 浮层表面的默认 `max-height` / `max-width` 上限统一写在 `global.css` 的 `:where(.closure-overlay-surface)` 零特异性规则中，**严禁在 `makeStyles` 原子类里硬写默认 `maxHeight`/`maxWidth`**，避免 Griffel 注入序静默吞掉业务浮层（如附加菜单、Popover）的自定义尺寸。
2. **统一 4 弹层壳与展示原语（`apps/desktop/client/ui/src/shared/components/shells/`）**：
   - 新弹层与通用状态面统一消费 `shared/components/shells/` 导出的 4 弹层壳 + 3 展示原语（样式同目录 `shells.css`）：
     - **`<AppDialog>`**（`AppDialog.tsx`）：不透明 Win11 ContentDialog 壳，统一接入 `useDialogMotion`、`modalStackStore` 与宽度档；
     - **`<AppDrawer>`**（`AppDrawer.tsx`）：侧滑抽屉壳（`side`/`size`/`surface`），统一接入 `modalStackStore` 与聚焦恢复；
     - **`requestConfirm()` / `requestConfirmWithChoice()` / `<AppConfirmDialog>`**（`requestConfirm.tsx`）：统一命令式确认弹窗入口（对接 `confirmStore`）；
     - **`<AppToast>` / `showAppToast` / `dismissAppToast`**（`AppToast.tsx`）：统一顶层通知壳与动作条；
     - **`<MarkdownView>`**（`MarkdownView.tsx`：纯 React 元素渲染、零 `dangerouslySetInnerHTML`，`sanitizeMarkdownHref` 严格白名单拦截 `javascript:`/`data:`/`vbscript:` 以及协议相对与 UNC 路径 `//`/`/\`/`\\`）、**`<EmptyState>`**（`EmptyState.tsx`）、**`<LoadingState>`**（`LoadingState.tsx`）。
3. **集中式模态优先级栈（`modalStackStore`）与单一属主契约**：
   - 所有非阻塞公告、引导、业务对话框/抽屉、命令面板、确认弹窗**必须接入 `shared/store/modalStackStore.ts`**（`announcement < onboarding < dialog < palette < confirm`）；打开业务模态时自动让位低优先级公告（防 `WhatsNew` 压盖抽屉）；
   - **单一属主与唯一 ID 契约**：全仓业务模态须由各子弹窗组件**自管注册且全局 ID 唯一**（如 `NewProjectDialog` 统一 `'new-project-dialog'`），**严禁父宿主（如 `TopBar`）重复调用 `useModalStackRegistration` 注册子弹窗同名 ID**（React 父 `useEffect` 晚于子执行，会静默覆盖子组件的 `dismiss` 守卫与焦点恢复）；
   - **`requestConfirmWithChoice` 复位规则**：`ConfirmDialog` 在 `!open || !options?.choice` 关闭态及选项集变更时必须清空/校验 `selectedChoice` 归属当前 `choice.options`，杜绝连开不同选项集时首帧闪现旧选项值；
   - **模态态全局快捷键拦截、模态栈顶序 Escape、Undo/Redo 模态门控、离项自动关闭与 `00000` 导览隔离（Wave 10 + W4A `useScopedHotkey` + Round 13）**：
     - 全局快捷键（`shared/hooks/useGlobalShortcuts.ts`）与新组件作用域快捷键（`shared/hooks/useScopedHotkey.ts`，优先级 `global < editor < dialog < modal`）触发前必检模态栈、焦点与 IME 组词态（`isImeComposingEvent`），模态打开期间强制拦截低层穿透；
     - **全局与捕获期 Undo/Redo 模态栈门控契约（Round 13）**：`apps/desktop/client/ui/src/features/editor/OutlineEditor.tsx` 捕获期 `Ctrl/Cmd+Z`/`Y`（含 `Shift+Z`）监听（早退判定 **`useModalStackStore.getState().hasAnyModal() || useConfirmStore.getState().confirmOpen || hasActiveBlockingModal()`**）与 `apps/desktop/client/ui/src/shared/hooks/useGlobalShortcuts.ts`（**`MODAL_BLOCKED_KEYS`** 纳入 **`'z'`** / **`'Shift+z'`** / **`'y'`** 且叠加 **`useConfirmStore.getState().confirmOpen`** 检查）在活跃模态或确认框开启时必须早退放行，禁止穿透撤销或重做底层大纲与编辑器内容；
     - 全局 `Escape` 关闭监听（`SettingsDialog` / `ExportDialog` 等）必须校验当前 ID 确为 `modalStackStore` **栈顶**（无更高优先级且无排在其后的同级 `'dialog'` 条目），且 `SettingsDialog` 的 `useModalStackRegistration` 必须注册尊重 `leaveGuard` 的关闭回调而非裸 `onClose`；
     - **详情栏 / 侧栏 / 通知中心与编辑器/浮层全局 `Escape` 防穿透守卫（Round 9–10）**：全 UI 详情栏、辅助抽屉与通知中心的全局 `Escape` 监听（`DetailPane.tsx`、`WritingAuxDrawerHeader.tsx` 的 `useAuxDrawerEscapeClose`、`SceneDetailPane.tsx` 与 `NotificationCenter.tsx`）在执行关闭前**必须前置检查 `useModalStackStore.getState().hasAnyModal() || hasActiveBlockingModal(...)`**（`NotificationCenter` 传 `{ excludeSelector: '.notification-dropdown' }` 排除自身 `role="dialog"` 避免自锁），并保留原有输入框/菜单选择器双保险，杜绝弹窗焦点落于 `document.body` 时按 `Escape` 穿透关闭底层栏；`TiptapEditor.tsx` 的**非模态地点悬停浮层必须使用 `role="region"`（严禁非模态浮层误挂 `role="dialog"` 污染 `hasActiveBlockingModal()`）**，且 **`TiptapEditor.tsx`、`AtlasFilesPanel.tsx` 与 `TimelineContextMenu.tsx`** 的全局 `Escape` 监听全部补齐四重守卫（`e.defaultPrevented || useModalStackStore.getState().hasAnyModal() || useConfirmStore.getState().confirmOpen || hasActiveBlockingModal()`）；
     - 项目级模态（如 `ExportDialog`、`features/cocreation/**` 弹层/抽屉）须在退出/切换项目时自动关闭（`panelsSlice` 重置 + `WritingCocreationSlot`/`AgentCocreationSlot`/`SettingCocreationRenameSlot` 按 `canonicalProjectKey` 追踪并切项即关）；
     - 6 站聚光灯导览（`tourStore` / `SpotlightTourOverlay.tsx`，P1 收敛轮 #2）严格限定于 `00000` 示范书沙盒，离场或切入真实项目立即关闭清空（无当前项目时拦截直接启动）；通过 **`useModalStackRegistration('spotlight-tour-overlay', effectiveActive, 'onboarding', skipTour)`** 接入全局 `modalStackStore`，移除无条件 capture 阶段拦截与 `stopPropagation()`，仅在 **`isTopModal('spotlight-tour-overlay')`** 时响应 `Escape` 与方向键（导览期间打开弹窗按 `Escape` 不误关导览），且 `useLayoutEffect` 依赖项对齐 **`effectiveActive`**。
4. **首屏路由级 CSS 拆分、`<= 350 KiB` 硬门禁与 CSS Houdini `@property` 隔离**：
   - `shared/styles/global.css` 仅引入首屏外壳与框架层样式，各页面/重度功能/弹窗样式随懒加载 chunk 按需加载；入口 `index-*.css` 由 `1,340.6 KiB` 降至 **`250.0 KiB`**（initial CSS `265.1 KiB <= 350 KiB`），并由 `scripts/check-bundle-size.mjs` 硬锁首屏入口 CSS 与任意单文件 CSS **`<= 350 KiB raw / 85 KiB gzip`**；
   - `shared/styles/layout/workspace.css` 声明 3 个 CSS Houdini **`@property`** 非继承分栏宽（`inherits: false`）：**`--closure-sidebar-width`**（初始 `260px`）、**`--closure-right-pane-width`**（初始 `410px`）、**`--closure-detail-pane-width`**（初始 `360px`），阻断拖拽调宽触发深层子树样式重算级联。
5. **3 基准色 `color-mix(in oklch)` 自定义主题引擎与亮暗极性单源化（`custom-theme.ts` / `customThemeEngine.ts` / `ClosureFluentProvider.tsx`，12A-UI & P1 收敛轮 #11）**：
   - 在完全保留既有素雅/樱霞/晴空深浅预设与壁纸系统不变的前提下，支持通过 3 基准色（`accent` / `surface` / `ink`）经 `deriveCustomThemeTokens`（CSS `color-mix(in oklch, ...)`）实时派生完整语义层与表面阶梯；
   - **亮暗阈值单源化（主进程与渲染进程严格对齐）**：`packages/shared-contracts/src/contracts/custom-theme.ts`（经 `packages/shared-contracts/src/ipc.ts` 重导出）单源定义 **`CUSTOM_THEME_DARK_LUMINANCE_THRESHOLD = 0.25`**、**`computeCustomThemeRelativeLuminance`** 与 **`resolveCustomThemeEffectiveMode(surfaceHex)`**（WCAG 相对亮度 `< 0.25` → `'dark'`，否则 `'light'`），主进程 `windowMaterialRuntime.ts` 与渲染进程 `customThemeEngine.ts` / `ClosureFluentProvider.tsx` 共用；
   - **WCAG AA 可读性自动兜底**：`ensureMinContrast(..., 4.5)` 强制保障正文与强调文字对比度 **`>= 4.5:1`**，语义状态色（`--error`/`--warning`/`--success`/`--info`/diff/plot/atlas）永不覆写；
   - **Fluent 2 复合品牌、DOM/亚克力同步驱动与 `preferences.yaml` 持久化（12A & P1 收敛轮 #11）**：`buildCustomFluentTheme` 同步输出完整 `colorCompoundBrand*` 阶梯；启用自定义主题时，由 `ClosureFluentProvider.tsx` 与 `customThemeEngine.ts`（`applyCustomThemeToDocument`）按 `resolveCustomThemeEffectiveMode(customThemeSeed.surface)` 同步驱动 **`data-theme`**、**`data-resolved-theme`**、**`color-scheme`**、Fluent 基底亮暗主题与 **`--acrylic-tint`**（半透明 `rgba` 随亮/暗模式取 `0.8` / `0.85`），关闭自定义主题时完整移除托管属性并还原默认预设与原生主题；**主进程 `preferences.yaml`（`UserPreferencesConfig.customTheme`）为持久化真源**，`customThemeEngine.ts` 启动期从 `preferences.yaml` 水合并对既有老 `localStorage`（`STORAGE_KEYS.customThemeSeed`，退居防闪烁启动缓存，零裸 `localStorage`）执行一次性迁移写回，同步经 `windowMaterialRuntime.ts` 联动 Electron `nativeTheme.themeSource`。
   - **自定义主题与壁纸共存及不透明底布（App Wallpaper 2026-11-28）**：`customThemeEngine.ts` 仅向 `<html>` 写入 `--custom-*-base` 基底变量，**严禁内联覆写 `--background`/`--surface`/`--layer-fill`/`--chrome-fill` 等表面 token**；`global.css` 在 `html[data-wallpaper="on"]:not([data-transparency="off"])` 下始终以不透明 `html { background-color: var(--wallpaper-canvas-base) }` 托底（避免低不透明度壁纸透出 Electron 白底），并经 `color-mix(in srgb, var(--wallpaper-*-base) <alpha>%, transparent)` 统一派生亮/暗/自定义三色半透明面板；壁纸加载失败时自动撤销 `data-wallpaper` 回归不透明主题。
6. **`electron.vite.config.ts` Fluent 单实例去重防线（`resolveFluentSingletonAliases()`）**：
   - `apps/desktop/client/shell/electron.vite.config.ts` 的渲染端 `resolve.alias` 必须保留 `resolveFluentSingletonAliases()`，将 `@fluentui/{react-motion,react-shared-contexts,react-utilities}` 统一解析至单份 `fs.realpathSync.native` 目录，根治 pnpm 多实例并存导致对话框/Popover 运行时抛出 `TypeError: presenceFn is not a function` 崩溃。
7. **大长篇列表虚拟化 & 画布高频状态局部化**：
   - 长篇章节列表、叙事时间轴、设定集、资产列表/矩阵**必须虚拟化或窗口化渲染**，禁止千级节点全量直出 DOM；
   - `AtlasEditor` 等交互画布的 60–120Hz 相机平移/缩放状态必须用 `ref` + 局部渲染更新，**禁止高频写入 React state 触发整树重绘**；
   - 折叠态保活子树（如侧边工作台收起态）加 `content-visibility: hidden` 避免隐藏态持续布局计算。
8. **Badge 字号地板 & 统一 `<FluentIcon>`（禁混用彩绘 Emoji）**：
   - 最小徽标 `Badge` 守住 **`>= 11px` 字号地板**（`overlays.tsx` `badgeSmall: max(11px, ...)`），一切承载可读文案的元素一律 `>= 12px`；
   - 全站图标统一使用 `shared/components/fluent/icons.tsx` 的 **`<FluentIcon>`**，**严禁在按钮、标题、场景卡、导航或提示文案中混用彩绘系统 Emoji**（如 `✨🎯🚀📍🔑🔒🪝🗺⭐🎭`）。
9. **主题切换 ViewTransition 三 Promise 全捕获**：
   - 主题切换调用 `document.startViewTransition` 统一经 `shared/utils/viewTransition.ts`，**必须同时捕获 `ready`、`updateCallbackDone`、`finished` 三个 Promise 的 rejection**，并在 CSS 中配合 `::view-transition { pointer-events: none; }`，杜绝切主题偶发异常 Toast 或拦截连击。
10. **10 语零硬编码（禁二元 `isZh`/`locale === 'en-US'`）与本地预览/资产接线红线**：
    - 所有新增 UI 文案、反重力对话框与流光文案（47 键）、模型就绪度引导（`useModelReadiness` 8 键）与协创内部枚举/错误提示（`cocreation.enums.*` / `cocreation.errors.*`）必须遵守 [i18n/multilingual-contract.md](../i18n/multilingual-contract.md)（16 域 YAML 全 10 语同步、`{var}` 完整传参、严禁在 `apps/desktop/client/ui/src/**` 使用二元 `isZh ? ... : ...` / `locale === 'en-US'` 硬编码面向用户文案、严禁向界面裸露内部枚举或英文错误码、短控件防德/西/法/俄语截断，由 `node scripts/check-i18n-parity.mjs --require-all-10` 守卫）；
    - 本地路径图片预览（`NewProjectDialog` / `AssetsPanel` / `AgentToolCard` 等）统一经 `shared/utils/projectCoverUrl.ts` 的 `resolveProjectCoverUrl` 逐段编码特殊字符，严禁裸拼 `orison-file:///`；视觉工坊地点氛围与地标绑定统一读取 `creativeFields.asset_cards`，且 **`StudioOperationPanel.tsx`** 绑定地图地标兜底分支必须经 **`normalizeAssetRelativePath`** 匹配既有资产并对齐真实 **`targetAssetId`**，将既有资产 `summary` 传给 **`upsertAtlasLandmarkRef`**，**严禁传 `undefined` 清空既有摘要**；`LocalDecisionResourceSection` 失败分支不覆写已下载权重态；`PrivacySettingsPage.tsx` 增强模式徽章直读 10 语 `enhancedRuntime.capsule.*Short` 键（严禁语言相关正则前缀裁剪）；`StudioServiceSettingsPage.tsx` 保存失败经 `t('settings.modelSaveRejected')` 与 `role="alert"` 明确反馈；`StudioDictionarySettingsPage.tsx` 与 `PublishBundleWorkspace.tsx` 按 `downloadAvailable`/`calibrationStatus`/`executableReady` 诚实呈现可选本地视觉工具状态（待校准时禁用下载并阻断手填 URL/SHA-256 表单，超分选择器仅列出 `installed && executableReady !== false` 就绪工具）。
11. **0.5.0 精细打磨交互收口契约（6A / 9A-UI / 10A-UI / 11A-UI / 12A-UI）**：
    - **对话面板极简收口（6A）**：彻底下线冗余前端组件 `AgentSteeringBar` 与死挂载 `ProposalOverlayCard`（`features/cocreation/{AgentSteeringBar,ProposalOverlayCard}.tsx` 已删除），运行中插话统一收口至主输入框持久插话，撤销统一走后端 Git 与 `TurnReverseUndoAction`；
    - **大纲安全删除与回收站强风险提示（9A-UI）**：`OutlineEditor.tsx` 与 `PhaseDetailPane.tsx` 删卷/删集统一收口至 SafeDelete 管线（移除绕开回收站的直接删除路径）；`TrashRestoreDrawer.tsx` 对非最新回收站条目显式渲染强风险警告（`isNonLatest` / `newerEntriesCount` / `willOverwriteWholeFiles` / `modifiedAfterArchiveFiles`）并在还原后展示恢复前 Git 检查点锚点（`preRestoreGitCommitOid`）；
    - **设定页降全龄防泄密清选中态（10A-UI）**：`SettingPage.tsx` 在切换/降级至全龄态隐藏 `adultOnly` 设定卡时，自动清空已选中的受限卡选中态（`selectSettingCard(null)`），并展示不含任何敏感卡标题/内容的无泄密隐藏计数提示条（`hiddenAdultCardCount`）；
    - **视觉工坊去冷却控件、禁选未实现模型、R18 默认去遮罩与封面增强（11A-UI + 移除生图自动等待）**：`BatchQueueWorkspace.tsx` / `ComposerStudioWorkspace.tsx` / `StudioOperationPanel.tsx` / `StudioDictionarySettingsPage.tsx` 彻底移除人为生图冷却设置与倒计时显示，模型选择器限定 `SELECTABLE_VISUAL_GENERATION_MODELS`（0.5.0 禁选 `google_gemini_imagen_4`），R18 资产默认不启模糊遮罩（`linkSafeVisualBlurShield: false`，保留手动开关/Boss 键/`force_blur`），`CoverStudioPanel.tsx` 支持 `setAsProjectCover` 写回与 `nai_v5_native_text` 双件导出；
    - **世界图册经典线性 Undo/Redo（12A-UI）**：`AtlasEditor.tsx` 统一经 `resolveAtlasLinearHistoryStacks` 收口为经典线性 Undo/Redo 栈。
12. **P1 收敛轮 #12（Round 16）编辑器跨文件隔离、沙盒只读、插图边界正则与弹窗重置契约**：
    - **编辑器跨文件隔离与 IME/沙盒保护**：`TextFileEditor.tsx` 对 `<MarkdownEditor key={file.id} />` 与 `<CodeEditor key={file.id} />` 按 `file.id` 隔离挂载；`MarkdownEditor.tsx` 闭包锁定 `targetFileId`/`targetFilePath`/`targetFrontmatter`/`targetMarkers` 并在切文件时重置 `liveBodyRef`；`fileTabsSlice.ts` 在 `cycleActiveFile`/`openFile` 切签与 `requestCloseFile`/`closeOtherFiles`/`closeFilesToRight`/`closeAllFiles` 四关签入口首行调用 `flushPendingEditorContent()`；`CodeEditor.tsx` 仅 `[file.id, isUnloaded]` 恢复视口、尾沿防抖+IME 组词保护写回视口，且 `00000` 沙盒下 `<textarea readOnly={isSandboxShowcase}>`；
    - **导出插图边界匹配与弹窗跨项重置**：`ExportDialog.tsx`（`buildExportVisualBindings`）章节/场景插图匹配按 ID 长度降序使用非字母数字边界正则防 `ch-10`/`sc-10` 错绑 `ch-1`/`sc-1`；`DrawVariantsModal.tsx` 按 `targetScopeKey` 切章/切项目重置 `session` 并拦截过期回包；`DeepInquiryWorkbench.tsx` 提交决策成功与切换 `diCurrentRunId`/`projectPath` 时清空 `selectedOptionIds`；`agentSettingsSlice.ts` 为 `skillPackages` 接入 `registerProjectReset` 与 `currentProject?.path` 守卫（原 `AgentSettings.tsx` 已于 Wave 17 移除；状态细则见 [state-management.md](state-management.md)）。
13. **P1 收敛轮 #13（Round 17）编辑器查找防抢焦、`findRequest` Nonce/分屏隔离、时间线重置与公开发布过滤契约**：
    - **查找高亮防抢焦与分屏活跃路由**：`CodeEditor.tsx` 查找高亮严禁调 `ta.focus()` 抢走搜索框焦点（仅关闭查找条时回焦编辑区）；`editorCommandSlice.ts` 注册 `registerProjectReset` 清空 `findRequest` 并提供 `registerEditorFindTarget` / `isActiveEditorFindTarget` 分屏活跃路由，`TiptapEditor.tsx` 与 `CodeEditor.tsx` 经 `handledFindNonceRef` 仅响应新到达 nonce；
    - **时间线全量重置与公开发布 `force_blur` 排除**：`TimelinePanel.tsx` 经 `clearTimelineState` 在切项目与非 Git 仓库早退时全量清空提交/分支/草稿态；`PublishBundleWorkspace.tsx:handleRunPublish` 在公开发布/全龄/公开轨下与主进程 `visualDirectorIpc.ts` `visual-publish:run` 前后端双层排除 `blurOverride === 'force_blur'` 与 `adult_only` 资产（授权私人归档保留）。
14. **P1 收敛轮 #14（Round 18）编辑器 IME/CapsLock 快捷键、大纲冲刷屏障、`CodeEditor` 顶栏历史与封面/头像/内联图 `force_blur` 双端拦截契约**：
    - **`TiptapEditor.tsx` IME 组合保真与 CapsLock 查找兼容**：响应式 `spellCheck` 更新调用 `editor.setOptions` 必须保留 `...prevProps`（严禁覆盖抹除 `handleDOMEvents.compositionend`）；`finishComposition` 在 `handleDOMEvents.compositionend` 与 `onCompositionEndCapture` 双路径消费 `deferredExternalSyncRef`；查找快捷键 `Ctrl/Cmd+F`/`H` 使用 `e.key.toLowerCase()` 并校验 `!e.altKey && !e.shiftKey` 兼容 CapsLock；
    - **`OutlineEditor.tsx` 冲刷屏障**：挂载期注册 `registerEditorContentFlush` 与 `registerPendingEdit`（`id: 'outline-editor'`，`isDirty` 校验 `hasPendingOwnerEdit`），项目切换与卸载前先行冲刷防跨项目串写；
    - **统一编辑器历史与原生表单隔离（`editorCommandSlice.ts` + `CodeEditor.tsx` + `TopBar.tsx`）**：提供 **`EditorHistoryHandler`** / **`registerEditorHistoryHandler`** / **`dispatchEditorHistoryCommand`**（保留 `TiptapHistoryHandler`/`registerTiptapHistoryHandler`/`dispatchTiptapHistoryCommand` 别名），经 `handlerOwnsTarget` + `isNativeFormField` 隔离嵌套原生 `<input>`/`<textarea>`（如查找框）防外层编辑器劫持；`CodeEditor.tsx` 注册历史处理器并补齐 CapsLock `Ctrl/Cmd+F`/`H` 与 `!e.altKey && !e.nativeEvent.isComposing` 守卫，`TopBar.tsx` 经 `runEditorHistoryCommand` 统一路由 Tiptap / CodeEditor 顶栏撤销与重做；
    - **公开发布封面/头像/内联图 `force_blur` 前端协同拦截（`PublishBundleWorkspace.tsx`）**：`buildExportBindings`（含 `metaCoverBlocked` 封面拦截与插图过滤）与 `handleExportPoster`（头像映射过滤）与主进程双端对齐，公开导出统一拦截 `blurOverride === 'force_blur'`（授权全书私人归档且 `publicOnlyRedaction === false` 保留）。
15. **P1 收敛轮 #15（Round 19）查找替换防抢选区契约**：
    - **`FindReplaceBar.tsx` 静默计数刷新与显式跳转高亮分离**：`apps/desktop/client/ui/src/features/editor/FindReplaceBar.tsx` 通过 `prevSearchRef` / `nextReplaceOffsetRef` / `adapterRef` / `activeIndexRef` 与 `safeActiveIndex` 严格拆分「静默刷新匹配计数/钳制 `activeIndex`」与「显式触发 `adapter.highlight(...)`」——仅在 `query`/`caseSensitive` 变更、`goPrev`/`goNext`/回车导航及显式 `doReplaceOne` 推进时调用 `adapter.highlight`；编辑器正文打字触发 `docRevision` 递增或 `adapter` 重建时**严禁抢占编辑器选区、滚屏或覆写正文**。
16. **P1 收敛轮 #17（Round 21 + R1）编辑器正文选区锚点与导出 UTF-8 BOM 剥离契约**：
    - **`TiptapEditor.tsx` 正文选区上下文与 `MarkdownEditor.tsx` 正文锚点防切入元数据**：`apps/desktop/client/ui/src/features/editor/TiptapEditor.tsx` 扩展 `SelectionInfo` 输出真实 ProseMirror 正文上下文 **`prefix`** / **`suffix`** / **`bodyRange`**（经 `buildSelectionInfoFromDoc` / `readEditorSelection` / `buildSelectionInfoFromInlineRequest`）；`apps/desktop/client/ui/src/features/editor/file-editor/MarkdownEditor.tsx` 导出 **`resolveMarkdownSelectionAnchor`**，结合 `getFrontmatterBlock` 与 `CHAPTER_MARKER_LINE_RE` 将选区精确映射回完整文件的正文偏移（`rangeHint.from >= frontmatter.length`、跳过 `<!-- mat-chapter ... -->` 标记行，并在零宽选区落在 `<!-- mat-chapter -->` 边界时保证 `rangeHint.from <= rangeHint.to` 无倒置），严禁切入 YAML frontmatter 或章标记；
    - **全格式导出可选前导 UTF-8 BOM 与尾随空格兼容（`exportBuilder.ts` + `exportTrackFilter.ts`）**：`apps/desktop/client/ui/src/shared/export/exportBuilder.ts`（`FRONTMATTER_RE` / `FRONTMATTER_CAPTURE_RE` / `prepareChapterBodyForExport` / `sanitizeManuscriptBodyForExport`）与 `apps/desktop/client/ui/src/shared/export/exportTrackFilter.ts`（`FRONTMATTER_BLOCK_RE` / `inspectSnapshotChapter`）统一兼容可选前导 `\uFEFF?` 与闭合分隔线尾随空格 **`---[ \t]*(?:\r?\n|$)`**，且 `prepareChapterBodyForExport` 必须先剥除前导 BOM 再调用 `stripFrontmatter`，防止带 BOM 或尾随空格章节的 frontmatter 或双轨标记漏剥。
17. **P1 收敛轮 #28（Round 32）视觉词典切项清零重载与写作规则全链路同步契约**：
    - **视觉词典设置页与 Slice 切项目即时清零并防慢响应串项**：`shared/api/visualStudioApi.ts` 的 **`getVisualDictionaryStats(input?: { projectPath?: string })`** 透传可选 `{ projectPath }`；`shared/store/visualStudioSlice.ts`（`VisualSliceHost` 补 `projectOpenEpoch`，新增单调 **`profileResourcesReqSeq`**）在 **`resetProjectState()`** 同步递增 `profileResourcesReqSeq` 并清零 **`visualDictionaryStats: null`** / **`visualCommunityPacks: []`** / **`visualCodexSources: []`**，**`refreshVisualProfileResources`** 补齐 `projectEpoch` + `projectOpenEpoch` + `profileResourcesReqSeq` + `sameProjectPath` 四重守卫丢弃跨项目/慢到达的 R18 响应；`shared/components/settings/StudioDictionarySettingsPage.tsx` 订阅 `currentProject?.projectId`/`path` + **`projectOpenEpoch`**（`projectScopeKey`），切项目/重开时立即清空本地 `stats`/`codexSources`/`communityPacks`/`ftsResult` 再带 `{ projectPath }` 重载，并由 `mountedRef` + `loadSeqRef` + `projectOpenEpoch` 守卫加载与 **`handleRunFtsSearch`**；
    - **写作规则模块缓存重置、IPC 优先与外部/切分支变更同步**：`features/writing-rules/writingRulesApi.ts` 接入 **`registerProjectReset`**（`clearCachedWritingRules` 维护 `cacheResetEpoch`/`mutationSeqByProject`/`readSeqByProject`）、**`resolveExportWritingRules`** 优先经主进程 IPC 拉取最新配置并回刷缓存与 store（单项目 `clearCachedWritingRules(projectPath)` 或较新变更作废在途读时 **`commitReadRules`** 与 **`resolveExportWritingRules`** 直接返回 `null`，绝不 `?? parsed` 回吐过期规则）、`shared/hooks/useToolEvents.ts`（导出 **`isWritingRulesPath`**）在 `settings/writing-rules.json` 变更与 `git:changed` 时失效缓存并刷新 `loadProjectWritingRulesConfig`、`shared/store/agentSettingsSlice.ts` 以 **`writingRulesLoadSeq`** + **`projectOpenEpoch`** 守卫加载，且 **`ExportDialog.tsx`** 与 **`PublishBundleWorkspace.tsx`**（`resolveLiveExportScope`）订阅 **`projectOpenEpoch`** 同步最新规则并刷新 `ipcProfile`（完整状态细则见 [state-management.md](state-management.md)）。
18. **Linux 桌面适配 UI 契约（窗口控件、CJK 回退、Renderer 大小写敏感、Keyring 横幅与二期交互容错）**：
    - **Linux 窗口控件与暗色不透明底**：`shared/components/WindowControls.tsx`（导出 `detectIsLinux()`）保留首查 `isMaximized()`（防乱序）并订阅 `system.onMaximizedChanged`（卸载清理），`features/top-bar/TopBar.tsx` 仅 `platform === 'linux'` 在标题栏空白区双击触发 `system.maximize()`（排除按钮/菜单/输入交互子树）；主进程配 `autoHideMenuBar: true` 与 `resolveOpaqueWindowBackground` 消除暗色白闪；
    - **Linux CJK 字体回退、三基准字体探针与 PDF/EPUB 无衬线兜底**：`shared/themes/fontFamilies.ts` 与 `shared/styles/tokens.css` 同步补齐 `Noto Sans CJK SC` / `Noto Serif CJK SC` / `Noto Sans Mono CJK SC` / `Source Han` / `WenQuanYi Micro Hei` / `WenQuanYi Zen Hei`（同步覆盖 `fonts.ts`、`CoverStudioPanel.tsx`、`exportBuilder.ts`、`ExportDialog.tsx`），不改 Win/macOS 首选字序；主进程 `manuscriptExportIpc.ts` 与 `manuscriptExportVisuals.ts` 的 PDF/EPUB 导出在 `Georgia, serif` 前补 `"Noto Sans CJK SC", "WenQuanYi Micro Hei"` 无衬线 CJK 兜底；`shared/components/settings/fonts.ts` 的 **`isFontInstalled`** 采用三基准宽度对比法（混合探针 `'mmmmmmmmmmlli永国体字汉'`、`WeakMap` 缓存纯 `monospace`/`sans-serif`/`serif` 基准宽、`>= 0.5px` 阈值、转义单引号、无 canvas 兜底 `true`）根治 Linux Fontconfig 宽度坍缩，并在 `CHINESE_FONT_PRESETS` 末尾去重补充 5 项 Linux 常见中文字体预设（`Noto Sans SC`/`Noto Serif SC`/`LXGW WenKai`/`Sarasa Gothic SC`/`AR PL UMing CN`，共 24 项）；
    - **更新外链打开与 Wayland 失焦剪贴板容错**：`shared/components/UpdateAvailableDialog.tsx` 的 `openDownload` 改走 `system.openExternal(url)`（`try`/`Promise.resolve(...).catch(() => {})` 兼容同步与异步 reject，保留 `window.open` 兜底）；4 处剪贴板写入入口（`features/timeline/TimelineFileDiffDrawer.tsx`、`features/world-state/WorldSystemTablesView.tsx`、`features/craft/CraftPackDetail.tsx`、`features/craft/CraftSkillDetail.tsx`）统一做 `navigator.clipboard?.writeText` 存在性校验与 `try/catch` 容错（失败记 `console.warn` 且绝不误弹成功 Toast，零硬编码文案）；
    - **Renderer 严格大小写敏感路径收敛**：`shared/store/canonicalProjectPath.ts` 提供单源 **`isCaseInsensitivePathPlatform()`**、**`normalizeRelativePathForCompare(rel, opts)`** 与按段剥离的 **`stripPathPrefix(full, root, opts)`**（仅 Windows 盘符/UNC 或 `win32` 折叠大小写，POSIX 路径严格保留大小写，全量收敛各 slice/hook/编辑器/面板/导出 `file:///` 路径比较）；
    - **`StrictSecretVault` 无头/弱 Keyring 设置页提示（3 个设置页横幅 + 4 处凭据报错链路 + 10 语 4 键）**：`shared/api/settings.ts` 导出 `KeyEncryptionDiagnostics` 与 `getKeyEncryptionDiagnostics()`；**3 个设置页**（**`ModelSettingsPage.tsx`**、**`ResearchSettingsPage.tsx`**、**`StudioServiceSettingsPage.tsx`**）挂载 Fluent 2 **`shared/components/settings/SecretVaultWarningBanner.tsx`**（`<MessageBar intent="warning" layout="multiline" politeness="polite">`）横幅，**4 处凭据报错链路**（上述 3 页含 `useModelLibrary.ts`，另含 **`GoogleConnectionSection.tsx`**）接入 **`shared/utils/secretVaultError.ts`** 的 **`resolveSecretVaultErrorMessage`**（其中 `StudioServiceSettingsPage.tsx` 修复 `sendStudioGlobalCommand` 吞掉 `{ ok: false, error }` 误报代理密码成功 bug，`ResearchSettingsPage.tsx` Vault 错误走 inline alert 与 toast 不误锁 `needsReadback`）；10 语 `settings.yaml` 同步新增 4 键。
19. **macOS `hiddenInset` 交通灯留白、全屏同步、窄窗抽屉/跳转链避让与动态快捷键契约（详见 [../shell/macos-adaptation-contract.md](../shell/macos-adaptation-contract.md) §5）**：
    - **交通灯 78px 留白与全屏态零占位**：macOS 主窗口采用 `titleBarStyle: 'hiddenInset'` 与 `trafficLightPosition: { x: 14, y: 13 }`；`shared/styles/layout/topbar.css` 的 `.topbar-traffic-light-spacer` 宽 `42px`（叠加顶栏 `24px` 左内边距 + `12px` gap = **`78px`** 精准避让交通灯右缘 `66px` + `12px` 呼吸间距），并在 **`html[data-window-fullscreen="true"]`** 下 `display: none` 彻底收起；
    - **全屏态与平台属性同步、原生菜单动作派发与全视图 Undo/Redo 闭环**：`shared/hooks/useWindowFullScreen.ts`（`useWindowFullScreen`）订阅 `window.closureDesktop?.system?.isFullScreen` 与 `onFullScreenChanged`，由 `shared/themes/ClosureFluentProvider.tsx` 写入 `html[data-platform]` 与 `html[data-window-fullscreen]`，并订阅 `onMenuAction` 经 `dispatchNativeMenuHistory`（兼容 `[contenteditable=""]`）与设置/帮助路由承接原生菜单动作；`shared/store/editorCommandSlice.ts`（`findOwningEntry`）按最内层嵌套容器优先路由（如 `OutlineEditor` 内嵌 `TiptapEditor`），并经 `features/editor/outlineHistoryRegistration.ts`（`useOutlineHistoryBinding`）与 `features/atlas/AtlasEditor.tsx` / `features/atlas/editor/useAtlasGeometryEditing.ts` 接入 `registerEditorHistoryHandler`，完整闭合 macOS `Cmd+Z` / `Shift+Cmd+Z` 跨编辑区、大纲与图册撤销重做；
    - **窄窗导航抽屉与无障碍 Skip-Link 避让交通灯**：`shared/styles/layout/sidebar.css`（`.workspace-nav-drawer` / `.fui-DialogSurface.workspace-nav-drawer` 置 `top: 38px; height: calc(100vh - 38px); max-height: calc(100vh - 38px)`）与 `shared/styles/global.css`（`.skip-link:focus` 置 `top: calc(38px + var(--space-xs))`）在 `html[data-platform="darwin"]:not([data-window-fullscreen="true"])` 下精确避开红绿灯热区；
    - **动态调用期平台快捷键单源（`apps/desktop/client/ui/src/shared/platform/macosShortcuts.ts`）**：`isMacPlatform`、`isPrimaryMod`、`isZoomWheelMod`、`matchesKeyCode`、`isFindShortcut`、`isReplaceShortcut`（macOS `⌥⌘F` 避开 `Cmd+H`）、`isTabCycleShortcut`（全平台 `Ctrl+Tab` 避开 `Cmd+Tab`）、`formatPrimaryModLabel`、`formatShortcutTokens`、`formatShortcut` 与 `formatReplaceShortcut` 全部按调用期动态求值（**严禁模块顶层缓存 `isMac`**，输出零自然语言），全量接入 `TopBar.tsx`、`WindowControls.tsx`、`ShortcutsDialog.tsx`、`useGlobalShortcuts.ts`、`useScopedHotkey.ts`、`TiptapEditor.tsx`、`CodeEditor.tsx`、`WritingPage.tsx`、`StatusBar.tsx`、`Toast.tsx`、`StoryTimeCanvas.tsx`、`StructurePage.tsx`、`commandRegistry.ts`、`WorkbenchDraftPanel.tsx` 与 `features/atlas/messages.ts`。
20. **本地模型三卡统一进度框 `<LocalModelProgressBox>` 与 `borderBeamRenderer.ts` 真弧长流光渲染契约（2026-11-28）**：
    - **`<LocalModelProgressBox>` 三卡统一进度框（`apps/desktop/client/ui/src/features/model-settings/LocalModelProgressBox.tsx` `113L` + `model-providers.css`）**：本地 Embedding（`EmbeddingSettingsSection.tsx`）、Reranker（`RerankerResourceCard.tsx`）与 H2O 本地决策（`LocalDecisionResourceSection.tsx`）三卡统一复用 `<LocalModelProgressBox>`——外框锁定 `.local-model-progress` 浅底框令牌（`background: var(--settings-surface)`、`border: 1px solid var(--settings-card-stroke)`、`border-radius: var(--radius-2xs)`、`padding: var(--space-sm)`），内嵌 Fluent `<ProgressBar thickness="large" value={normalizedRatio} />`（有效 `[0, 1]` 比率或 `percent` 渲染确定态并展示 10 语百分比，缺省/`undefined` 渲染 indeterminate 并回退可读 `phaseLabel`），并共享导出 **`formatTransferBytes`** 与 **`formatTransferSpeed`**（配合 `tabular-nums` 与 `--font-mono`）统一展示字节与实时速率；
    - **`borderBeamRenderer.ts` 真弧长 Voronoi Canvas 2D 双 Pass 轮廓内裁切（`apps/desktop/client/ui/src/features/agent-panel/composer/borderBeamRenderer.ts` `727L` + `BorderBeamOverlay.tsx` `270L`）**：以 `computeRoundedRectGeometry` + `buildVoronoiSegments` 将圆角矩形四直边与四圆角映射为真弧长 Voronoi 线性/锥形渐变场，结合 `evaluateBeamEnvelope`（$\sin^p(\pi u)$ $C^2$ 双向钟形包络）彻底消除虚线阶梯断层；`renderBorderBeamFrame` 借离屏 `scratchCanvas` 执行双 Pass `destination-in` 零接缝合成——Pass 1 内向微晕严格经外轮廓 `traceRoundedRectPath` + `mainCtx.clip()` 裁切于胶囊轮廓内（零圆角外溢晕），Pass 2 沿 1px 边框中心线绘制细锐均匀核心光丝；`computeOrbitDurationMs` 保持跨宽窄容器近似恒定弧长流速，`reducedMotion` 下自动切换 `paintStaticReducedMotionFrame` 静态内裁切柔光边，空闲淡出后卸载画布零功耗。
21. **总览防写崩护栏默认全折叠、文风工作台净化/全龄物理隔离与生图工作台双态画布契约（2026-11-28）**：
    - **总览页「防写崩护栏」默认全折叠（`WorldGuardrailsSection.tsx` + `overviewSetup.css`）**：外层区块与全部 6 张子卡默认全折叠，外层头仅展示标题、已启用计数、快捷启用摘要条与展开/按流派套用预设/唤醒 AI 按钮；套用流派预设后保持折叠态并给出简短成功徽标（组件已精炼移出 god-file 债务）；
    - **文风工作台未确立态、全龄 R18 物理隐藏与全界面去黑话红线**：
      - **未确立态不假套标杆流派**：`WritingRulesPage.tsx` / `FiveStageStyleSection.tsx` / `writingRulesApi.ts` 对接单源 `isWritingStyleEstablished` / `styleConfirmed` / `getActiveStyleSuiteId() -> string | null`，文风未确立时严禁误标「都市强节奏」为当前整套，改为顶部温和引导卡 +「唤醒 AI 帮我定风」与流派网格，确立后再展开五环节微调卡；首章强门禁 `foundation.writing_style_established` 经 `preWriteReadinessStore.ts` / `PreWriteReadinessModal.tsx` 直跳 `writing_rules` 页；
      - **全龄态 4 处物理隐藏 R18 控件**：全龄（`!r18Unlocked`）下 `IntimacyAndWelfareSection.tsx` 物理不渲染 `adult-r18-panel`、`WritingRulesPage.tsx` Tab 4 切为「情感张力与合规留白」（零 `R18`）、`FiveStageStyleSection.tsx` 过滤 2 张 R18 套装并移除解锁提示（标杆计数动态 10/12）、`CameraDisciplineSection.tsx` D7 下拉过滤 `raw_direct` 并屏蔽跨轨提示；解锁后默认温柔档 `'gentle_mutual'`；
      - **严禁外露内部工程或学术黑话**：面向作者的可见文案与控件（含总览、文风、大纲、生图与设定页）严禁裸露 `S0–S4`、`D1–D8`、`①②③④⑤`、`L{tier}`、`白盒`、`热层`、`Tokens`、`Opus 0-Anlas`/`Opus 0 点`、`Tier S–C`、`Milestone A/B`、`有限理性`/`机械降神`/`桑德森定律` 或 `style.md`/工具 ID 等内部标识；
    - **生图工作台紧凑双态分支演化与封面工坊增强**：单图版本演化采用「中栏紧凑演化条 + 全窗 `modalStackStore` 分支画布（相机平移/缩放 ref 局部化，遵循 §19.3 与 §19.7）」双态，适配紧凑中栏而不挤压创作区；封面工坊（`CoverStudioPanel.tsx`）支持书名上下位置（`titlePosition: 'top' | 'bottom'`）与 `9:16` 竖版画幅（`vertical_webnovel_9_16` 安全区预设）。
22. **对话面板系统回注静默、Flex 列 `<MessageBar>` 防 36px 塌陷与 `closure-ref://` 安全引用契约（2026-11-29 Wave 14）**：
    - **系统唤醒事件全链路静默**：`shared/api/agent.ts` 锁定单源谓词 `isHiddenSystemUserMessage(m)` / `isAuthorUserMessage(m)`，覆盖 `session_state_note`、`methodology_nudge`、`chain_completed_event`、`bg_completed_event` 及全部合成/历史无 `kind` 系统回注前缀，统一接入 `lastRetryableUserMessage`、`AgentMessages`、`messageGrouping`、`AgentTurnScrubber`、`DeepInquiryProposalCard`、`narrativeReadUsage` 与 `agentSessionSlice.resumeAgentTurn`，严禁渲染为用户气泡或充当重试目标；
    - **Flex 列容器内 Fluent `<MessageBar>` 防 36px 塌陷硬约束**：Fluent v9 `.fui-MessageBar` 自带 `min-height: 36px`（覆盖 Flexbox `min-height: auto` 保护），置于纵向 flex 滚动/列容器（`.agent-messages`、`.agent-panel-main`、`.agent-msg-assistant`）时**必须**设 `flex-shrink: 0; height: auto; min-height: 0;` 且显式传 `layout="multiline"`；**严禁**用旧 `.agent-message-error { display: flex; flex-wrap: wrap }` 劫持 Fluent Grid，必须以双类选择器 `.agent-message-error.fui-MessageBar` 锁定原生两行 Grid（`grid-template-columns: auto minmax(0, 1fr); grid-template-areas: "icon body" "secondaryActions secondaryActions"`）、隐藏 `.fui-MessageBar__bottomReflowSpacer` 并对 `.fui-MessageBarBody` 设 `min-width: 0; white-space: normal; overflow-wrap: anywhere`；
    - **对话正文链接去伪装与 `closure-ref://` 严格白名单**：`shared/utils/agentMarkdownLinks.ts`（`parseSafeAgentMarkdownHref`）与 `shared/utils/markdown.ts`（`renderAgentMessageMarkdown`）仅放行公网 `https://` 与严格校验通过的站内引用 `closure-ref://inquiry/<runId>[?tab=report|cards|triage|route|dag&card=<cardId>]` / `closure-ref://doc/<encodedProjectRelativePath>`（拒绝 `file:`/`javascript:`/`data:`/`http:`、`..` 穿越、盘符、反斜杠、NUL 与 `.closure`/`.orison`/`.git`）；未通过校验的 `<a>` 强制剥除 `href` 及死锚点属性；`agent-panel.css` 仅对 `.agent-msg-md a[href]` 着链接色，`.agent-msg-md a:not([href])` 明确退回普通正文（`color: inherit; text-decoration: none; cursor: text`）；`closure-ref://` 链接采用行内可折行 Fluent 2 小圆角（`--borderRadiusMedium` 4px，禁 `--radius-pill`）并经 `AgentMessageItem.tsx` `onClick` 委托路由至 `openExternalLink`、`diRequestOpenWorkbench`（支持 `tab`/`cardId` 定位）或 `readFile` + `openFile(..., { activate: true })`；
    - **`recall_story(mode="materials")` 折叠摘要可读化**：`toolMeta.ts` 优先消费 `metadata.displayTitle`，次按 `metadata.reportKind` 或历史内部文件名（`REPORT.md` / `AUDIT_REPORT.md` / `LANDING_REPORT.md` / `card-*.md`）映射到 10 语可读标签，普通作者自命名文件保留清晰文件名；
    - **用户气泡烘焙附件前缀剥离与 `nativeOutcome` 统一本地化**：`shared/utils/userAttachmentPrefix.ts`（接入 `shared/api/agent.ts` `hydrateHistoryUserMessage` 与 `AgentMessageItem.tsx`）解析并剥离位于用户消息开头的全部 8 类 `renderAttachmentsIntoContent` 指针块及可选 `Author Mid-Run Steering Directives` 头，将附件去重合并回 `.agent-msg-references` 芯片且还原本真用户正文（复制与重试一致）；`shared/utils/agentErrorDisplay.ts` 统一 `AgentMessages` 与 `AgentMessageItem`（`nativeOutcome.errorMessage`）的后端/ACP 内部错误码 10 语映射，严禁向作者裸出 `cli-acp-input-transfer-unqualified` 等英文内部码；
    - **运行中补充消息顶部停靠队列抽屉与新会话默认执行态**：`WorkbenchMessageReceipts`（`.workbench-queue-drawer`）在主输入框中**必须置于 `.agent-input-area.closure-composer-capsule` 外部正上方**（严禁嵌套进输入框内部），与 800px 展开态/340px 窄侧栏同轴对齐；以顶部紧凑状态栏（圆点 + `待送达队列 · N 条`/状态摘要 + 随时可切换展开/收起箭头 + 异常态 `刷新回执`）配合 `<CollapseMotion>` 承载可滚动多条排队列表，逐条提供「重新编辑」与「取消插入 / 清除提示」（均采用 Fluent 2 小圆角按钮，零 `--radius-pill` 与零裸色）；「重新编辑」先经 `workbench:cancel-message`（或本地 `dismiss`）确认取消成功再回填并聚焦输入框（已有未发草稿时用 `\n\n` 拼接保底不覆写），若后端返回 `already-consumed` 则不回填、刷新回执并弹温和提示；非 `00000` 沙盒作品调用 `newAgentSession()` 强制默认 `agentMode: 'execution'`，`switchAgentSession()` 仅同步内存态、严禁反向污染 `localStorage['closure_agentMode']`。
23. **Wave 16 全应用动效系统收敛与性能/退场硬契约（2026-11-30）**：
    - **单源物理预设（`shared/components/motion/presets.ts`）**：统一导出 `SPRING_SNAPPY`（`520/38/0.7`）、`SPRING_GENTLE`（`420/38/0.8`）、`EASE_ENTER`（`0.2s [0.1,0.9,0.2,1]`）、`EASE_EXIT`（`0.12s [1,0,1,1]`）、`STAGGER_STEP_MS = 22`、`STAGGER_CAP_MS = 150`、`SHORT_LIST_LAYOUT_MAX = 20`；
    - **共享动效原语升级与覆盖**：新增 `ContentTransition`（支持 `active` 保活显隐，接入 `DetailPane` tabs、`PanelBody` `stateKey`、`WorkspaceLayout.tsx` Atlas 保活与 `App.tsx` 项目页↔工作区 `distance={0}` 切换）、`AnimatedShortList`（`<= 20` 项非虚拟短列表，超阈值自动降级静态）、`CopyIconButton` / `useCopyFeedback`（剪贴板复制→打勾统一微反馈）；升级 `SpringCollapse`（补 `keepMounted` + `inert` + `aria-hidden`，统一接管 `Collapsible` / `PanelSection` / `SettingsExpander` / `TurnTrace` / `ChainRunCard`）、`SegmentedControl`（`pill`/`compact` `useId()` 隔离 `layoutId` 滑块）、`AlertBanner`（`animated`）、`EmptyState` / `PanelEmpty` / `PanelError`（`closure-fade-in`）与 `WorkspaceLayout` 底部面板 `SlideIn`；`ContentTransition` / `SpringCollapse` 在 `jsdom` 或减少动态下退化静态 DOM（防首帧 `opacity: 0` 假阴性），真实 Electron/Chromium 保留完整动画；
    - **减少动态总闸、性能保护区与弹窗退场红线**：`motion.css` 归零旧 `--duration-fast/base/slow` 并以 `html[data-motion="reduced"] *, *::before, *::after` 全量封堵漏网；严守 3 处 `@tanstack/react-virtual`（`WritingChapterSidebar`/`AssetsPanel`/`ComposerProDeckDictionary`）、5 处编辑器/画布（`TiptapEditor`/`CodeEditor`/`StoryTimeCanvas`/`AtlasEditor`/`CharacterGraph`）、`FileTabBar` 零切签动效、`FileTreeNode` `>50` 子节点自动静态降级、`EditorStatusBar` `600ms` 停顿防抖+切章即时更新；严禁在 `Dialog`/`AppDialog`/`Drawer`/`DetailPane` 顶层写 `if (!open) return null` 掐死退场动画（透传 `open` + 按需 `useRetainedItem`）。
24. **Wave 17 真 L→R 流式/输入渐显、滑行光标与设置/工作台收口契约（2026-12-01）**：
    - **共享 L→R 擦出原语（`shared/styles/motion.css`）**：新增 `@keyframes closure-stream-wipe-ltr` 与 `.closure-stream-reveal`（`display: inline` + `box-decoration-break: clone` + `var(--on-surface)`/`transparent` 250% 羽化 `mask-image` / `-webkit-mask-image`，220ms `var(--curve-decelerate-mid)`，零裸色合规，`html[data-motion="reduced"]` 与 `@media (prefers-reduced-motion: reduce)` 自动剥离 mask 直显），以及未裁切独立星尘微粒 `.closure-stream-spark`（避免 `mask-image` 裁切 `::after` ✦）；
    - **`GlidingStreamCaret` 与 `GlidingTextareaOverlay`（`shared/components/motion/`）**：`GlidingStreamCaret` 调优为 `GLIDING_CARET_SPRING`（`stiffness: 320, damping: 30, mass: 0.5`）并扩展 `caretSource: 'stream' | 'typing'`、`horizontalGap`、`clipToContainer`；`GlidingTextareaOverlay` 实现 `<textarea>` 像素对齐透明覆层 Mirror Overlay（Word Joiner `\u2060` 锚点 + `clientWidth/clientHeight` 扣滚动条对齐），**严守 5 条防炸红线**：① 中文 IME 组合期切回原生 + `compositionend` 词组渐显、② 非空框选退回原生 `::selection`、③ 粘贴/撤销/删除/单次 `>16` 字不播渐显且 `>1500` 字完全降级原生、④ `ResizeObserver` + `scroll` 同步、⑤ 失焦/`readOnly`/`disabled`/关闭开关/无几何 `jsdom` 零挂载；
    - **零外包 `<div>` `Textarea` 底座与创作裸框覆盖**：`shared/components/fluent/Textarea.tsx` 通过 Fluent `root` slot 直接挂入 `GlidingTextareaOverlay`（零外包 `<div>`，100% 保护 `> .fui-Textarea` 直接子选择器与转发 `ref`，支持 `disableTypingReveal`；`Composer.tsx` 改引 `./Textarea`，`CandidateQuestionCard` 已迁移至该共享 Fluent 2 `<Textarea>` 底座），其余 5 处创作裸 `<textarea>`（`AgentInput` / `StyleInputDialog` / `OutlineSandboxView` / `EscalateAdjudicationCard`）显式挂载 `GlidingTextareaOverlay`；
    - **L2 `TiptapEditor` 原生渐显（排除 `CodeEditor`）**：`features/editor/TiptapTypingRevealExtension.ts` 零新增依赖复用 `@tiptap/react` 原生 `Extension` + `addDecorations()` + `Decoration.Inline`（O(1) 检查 `tr.steps[0]` 1–12 字纯文本插入，260ms 自动归零，不进文档/撤销/Markdown，IME/粘贴/撤销/关闭开关零装饰），配套独立 `TiptapGlidingCaret`（`coordsAtPos` 复用同款弹簧并在 `.tiptap-prose-host` 视口内严格裁剪不越过工具条）；**严格排除 `CodeEditor`**；
    - **AI 流式零重建与 `typingRevealEffect` 独立开关**：`AgentMessageItem.tsx` `ActiveStreamingBlock` + `markdown.ts`（`extractPureTrailingTextAppend` 等）消除每帧 `dangerouslySetInnerHTML` 重建，挂载期 `initialTypewriterEligibleRef` 锁存修复 500ms 截断，且 `agentSessionSlice.ts` 切会话/取消水合历史一律盖章 `settledHistory: true`；`settingsSlice.ts` 新增 `typingRevealEffect`（默认 `true`，`'closure.typingRevealEffect'`）同步 `html[data-typing-reveal="on|off"]` 并受 `animationEffects === false` 一票否决，于 `VisualEffectsSection.tsx` 提供零回声开关并升级 `StreamEffectPreview`；
    - **移除 `AgentSettings` 与迁移 `ExternalMcpDiscoverySection`**：彻底删除工作台冗余 `features/agent-panel/AgentSettings.tsx` 及溢出菜单「设置」入口；`ExternalMcpDiscoverySection` 迁至 `shared/components/settings/ExternalMcpDiscoverySection.tsx`（升级 `<AlertBanner>`/`<FieldError>`/`<InlineNotice>`，净消旧路径 5 处基线债与 `agent-panel.css` `.agent-settings-pkg-count` 1 处胶囊债）并挂入 `ResearchSettingsPage.tsx` `<SettingsExpander>`。
25. **Wave 18D 活体缺口树全景驾驶舱、共读 DAG 图谱、对话实时指挥聚焦条、`/learn` 技能结晶与安全徽标常态静默契约（2026-12-02）**：
    - **Living Gap Tree 全景驾驶舱（`features/deep-creative/v2/`）**：`LivingGapTreePanorama.tsx` 呈现多层深度 DAG 泳道（14 态生命周期徽标、多父 Join、`canonicalRuling` 锁定态与硬约束展示）、`inquiry_paths` 拒否/延后账本（支持带 `rebuttalToReason` 的一键 `reopen`）与快捷拉回对话；`BranchRulingStrip.tsx` 提供非阻塞单分支 `awaiting_author` 拍板条（`approve`/`reject`/`reframe`/`defer`）；`HotLimitsAndPlanDrawer.tsx` 复用 `AppDrawer`（入 `modalStackStore`、`:where()` 尺寸、`Esc` 关闭、**禁顶层 `if (!open) return null`**）支持热调 `maxDepth`(1–12)/`maxNodes`(1–500)/`cardsPerNode`(1–12)/`executionMode` 与在线改计划/`consult`；`SemanticCoverageAuditView.tsx` 基于 `CoverageMapAuditReport` 呈现五维语义闭环与 Misaka `presuppose` 隐含前提症候（`ScenarioLauncherSection.tsx` 彻底移除旧静态假分 `DEFAULT_COVERAGE`）。
    - **共读工作区 DAG 图谱（`ReadingDagGraphView.tsx` + `DeepReadWorkspace.tsx`）**：可视化多父共读 DAG、透镜 `lens` 徽章与派生类型，支持分叉多视角（`fork`）、交叉对比合流（`compare`）、换透镜重读（`reread`）与隐含前提深挖（`presuppose`）直调 `readingDagAction`。
    - **常态静默对话实时指挥聚焦条（`features/agent-panel/DeepInquiryFocusStrip.tsx`）**：挂入 `AgentPanel.tsx`，严守 §23.3 常态静默——当前项目无运行中或待拍板深度推演时返回 `null`（零占位），活跃时单行展示深度/节点进度、待拍板单分支摘要与「去全景看树 / 在对话中回应」入口，绝不自动抢切 Tab。
    - **`/learn` 技能结晶弹窗（`features/craft/LearnSkillDialog.tsx`）**：基于 `AppDialog`（自动接入 `modalStackStore`、焦点恢复、栈顶 `Esc` 与退场动画）调用 `window.closureDesktop.craft.crystallizeLearnedSkill`，结构化呈现落盘路径、`descriptionTruncated`、Hermes `warnings`/`blockedReasons` 与 `00000` 沙盒只读拦截态。
    - **跨页 Handoff 公共贯通桥（`shared/utils/deepCreativeEntryBridge.ts` + `features/deep-creative/v2/deepCreativeHandoff.ts`）**：统一经 `window.__CLOSURE_DEEP_CREATIVE_HANDOFF__`（冷挂载缓存与消费清理）+ `CustomEvent('closure:deep-inquiry-handoff')`（热派发）贯通 `leader_chat` / `living_gap_tree` / `deep_read_dag` 三目标，连接总览、设定卡、世界状态、大纲、场景、材料库与拆书页自然工作流入口（`AgentPanel`/`AgentInput` 消费 `leader_chat` 仅预填聚焦输入框不自动发送）。
    - **安全徽标常态静默与零 `vendor-fluent` 增量红线**：`MethodologyPicker.tsx` 与 `CraftSkillsView.tsx` 消费 `deepInquiry.listExpertProfiles` 展示 2 层专家画像与项目/结晶技能时，安全态严格遵守常态静默——**`clean` 零徽标**，仅 `warn` 显示克制告警、`blocked` 置灰不可选并明示拦截原因；全量复用 `shared/components/{fluent,shells,feedback}`，零新增直接 `@fluentui/react-components`/`@fluentui/react-icons` 导入（`vendor-fluent` 增量 `0 B`）。
26. **Wave 19C 编剧蓝图可视化编辑面、行内 AI Hook #1、Hindsight Hook #11 面板、开篇竞技场专席与对话回执胶囊契约（2026-12-04）**：
    - **构思/大纲/结构/角色编剧编辑面**：总览默认折叠 `CreativePhilosophySection.tsx`（上限 3 原型 / 2 核心文笔标尺）、大纲顶栏 `Ch13DualModeStrip.tsx`（满 3 章自动折叠）+ `PhaseBoxScriptBudgetSection.tsx`（挂载于 `PhaseDetailPane` 与 `StoryUnitInspectorPane`）+ `EpisodeDramaticBudgetSection.tsx`（挂载于 `EpisodeTacticalPane` 含场次直跳）、结构画布 `SceneDetailCraftTab.tsx`（`SceneDetailPane` `craft` 页签）+ `SceneCard.tsx` 权重/极性微标，以及角色 `fieldSpec.ts` `dramaticBone` 5 字段分组与 `GrowthCurveFourBeatEditor.tsx`（挂载于 `CharacterTierStudioSection.tsx`，遵守字段锁与 `00000` 沙盒只读）。
    - **写作规则文笔标尺、Hindsight 记忆面板（Hook #11）与行内 AI Hook #1**：`WritingRulesPage.tsx` 在五环节区挂入 `ProseScaleCalibrationSection.tsx`（含懒加载直达 `StyleLearningDrawer`）并新增 `hindsight` 页签挂载 `HindsightMemorySection.tsx`（经 `shared/api/hindsightApi.ts` 接入 8 条受守卫 IPC，5 子视图 + `resolveNextPromoteScope` 拦截 `adult_only -> global` + **Hook #11** 监听 `closure:tool-event` `hindsight:changed` 同项目自动刷新 + `loadSeqRef` 切项竞态守卫）；`TiptapEditor.tsx` + `inlineAiEdit.ts` 接入 **Hook #1**（`resolveInlineChapterCraftContext` + `formatInlineCraftContextBlock`，自动注入 Hindsight 意见、`proseScaleCalibration` 与当前章 `craftBlueprint`，`<= 2,600` 字符且 `00000` 跳过记忆读取）。
    - **开篇竞技场专席、常态静默回执胶囊与技艺工坊真实钉选**：`OpeningArenaPanel.tsx` 挂于 `DrawVariantsModal.tsx` 承接 2–10 案盲排对比/同题三景/多案杂交/批评重抽；`AuthorOpinionReceiptPill.tsx` 挂于 `AgentMessageItem.tsx` 严守 §23.3 常态静默（无回执返 `null`，展开经 `SpringCollapse` 撤回含反重学墓碑/调作用域/跳 `hindsight` 页签，详见 [agent-panel.md](agent-panel.md)）；`CraftPage.tsx` + `craftHubNavigation.ts` 将指南钉选真实持久化至 `creative_preferences.pinnedCraftGuideIds`（上限 12，含旧 `localStorage` 迁移与 `00000` 拦截），`CraftSkillsView.tsx` 5 类作者分组 + `CraftGuideDetail.tsx`/`CraftSkillDetail.tsx` 经 `dispatchDeepCreativeHandoff` 一键引用或启动；全批零新增直接 `@fluentui/*` 导入（`vendor-fluent` 增量 `0 B`），全量复用 §23 原语并受 `designSystemGuards.test.ts` 守护。

---

## §21. 统一单屏生图工作台、多图标签卡与容器查询硬契约（2026-11-28）

1. **统一单屏创作面（彻底移除 `[手动精修 | 生成图片]` 双页切换）**：
   - `ImageStudioCreateTab.tsx` / `ImageStudioEditor.tsx` / `ComposerStudioWorkspace.tsx` 统一收口为单屏工作台（画布舞台区 + 3 页签提示词舱 `提示词 | 参数 | 参考 (n)` + 粘底生成条 `ImageStudioGenerationBar.tsx`）；
   - 原 `StudioOperationPanel` 托管规划收编入按需打开的 **`StudioManagedOpsDrawer.tsx`**（Fluent `<AppDrawer>`，强制入 `modalStackStore` 并支持 `Esc` 关闭，遵循 §19.2）；
   - 导演板、封面工坊、画风演化实验室、详情面板与托管规划 5 处回流统一经单源 `handleLoadIntoComposerTab` / `handleApplyExtractedDnaToComposer` 注入主工作台，仅认显式锁定的全书画风包（`lockedForBook === true`，禁止静默回落 `stylePacks[0]`）。
2. **多图画布标签卡（`ImageStudioTabsBar.tsx`）与 AI 实时协同草稿**：
   - 支持最多 **`16`** 个并发画布标签（`MAX_COMPOSER_TABS = 16`），支持缩略图双轨模糊透传（`<SafeVisualImage rail={...} blurOverride={...} />`）、双击重命名、复制/关闭与 AI 改动提示点及撤回条；满 16 标签时 `create_tab` 严禁穿透覆写当前活跃标签；
   - 经 `syncVisualStudioLiveDraft`（节流同步内存态镜像）与 `onVisualStudioDraftPatched` 实现对话工作台 `studio_prompt_edit` 实时协同改词（绝不静默触发付费生图）。
3. **可拖拽 Tag 词块编辑器（`ImageStudioTagBlockEditor.tsx`）**：
   - 提供 **`[按块 | 按文本]`** 实时双向同步，复用 `@closure/novelai-core/prompt` 与去重分析，支持拖拽/键盘排序（`Alt+←/→`）、`+`/`-` 权重调节（调权时同步清 `raw_segment`/`syntax_issue` 确保语法异常块即时生效）、单击启停、双击编辑与整句自然语言保留。
4. **双断点 Container Queries（`visualStudio.css`，零 `@media` / 零裸色 / 零 `backdrop-filter`）**：
   - 窄容器（`< 960px`）自动切为紧凑可折叠画布（`max-height: 240px`）+ 上下流式提示词舱；宽容器（`>= 960px`）采用左右双栏（`minmax(0, 1.15fr) minmax(380px, 1fr)`）；亮/暗双主题全量复用 Fluent 2 语义令牌。

---

## §22. Fluent UI 2 圆角契约与工具调用卡单行规范（2026-11-29）

1. **Fluent UI 2 控件圆角阶梯（`2 / 4 / 6 / 8px`）**：
   - **常规控件与标签**：按钮、Tab、`SegmentedControl` 选项、文字芯片与 `<Badge>` 统一采用克制小圆角——`--borderRadiusSmall`（`2px`）用于微小标记，`--borderRadiusMedium`（`4px`）用于按钮/选项/Tab/文本 `<Badge>`，`--borderRadiusLarge`（`6px`）用于分段轨道/顶栏模式容器/任务胶囊按钮，`--borderRadiusXLarge`/`--radius-card`（`8px`）用于卡片/面板/浮层；
   - **`<Badge>` 默认 `rounded`**：`shared/components/fluent/overlays.tsx` 包装器默认 `shape = 'rounded'`（Fluent 2 标准 `4px` 圆角矩形），覆盖全应用中文状态标签；仅纯数字计数角标按需显式传 `shape="circular"`；
   - **`999px`（`--radius-pill`）/ `50%`（`--radius-circle`）严格白名单**：仅允许用于头像、小圆点/状态点、进度条与分布区间轨、Switch 滑轨、纯数字角标、滚动条及 `2–3px` 细选中指示条（如 `::after` 底线）；**严禁对 `.fui-Button` / `.fui-Tab` / `.fui-Input` 覆写 `--radius-pill` 或 `999px`**；
   - **独立设计保留豁免**：聊天底部悬浮输入胶囊（`22px` 圆角）与圆形发送/停止按钮（`ComposerFooterBar.tsx` / `.composer-primary-circle-btn`）为明确独立的视觉设计，永久保留不归入常规按钮圆角收敛。
2. **`SegmentedControl` 尺寸与圆角统一**：
   - `segmented-control.css` 轨道固定 `var(--borderRadiusLarge, 6px)`、选项固定 `var(--borderRadiusMedium, 4px)`，且 `size="md"` 规则排在 `--compact` 之后避免零特异性层叠误吞；
   - 原 32px Fluent `<Button>` 表单页（`WorkingStyleSection`、`WorldGuardrailsSection`、`RhythmRulerSection`、`Step1AppearancePersona`、`PhaseTitleRuleQuickCard`、`WritingReferenceDrawer`、`NewProjectDialog`、`LeaderPersonaCardGroup`）统一显式传 `size="md"`（`30–32px` 舒展尺寸），清除残留的旧胶囊按钮类（如 `.overview-working-style-seg-btn`）。
3. **工具调用卡片严格单行化与语义摘要（`AgentToolCard` / `TurnTrace` / `toolMeta.ts`）**：
   - `.agent-tool-card-header` 与 `.agent-trace-toggle` 强制 `flex-wrap: nowrap; align-items: center;`，工具名 `.agent-tool-card-name` 固定 `flex: 0 0 auto; white-space: nowrap;`，摘要 `.agent-tool-card-summary` 固定 `flex: 1 1 auto; min-width: 0; max-width: none; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;`，右侧计数/状态与折叠箭头 `flex-shrink: 0`；
   - 主视觉行不渲染「桥」等内部工程徽标，仅保留于 `title` 诊断 tooltip；
   - `wiki_search` / `web_search` 优先消费 `metadata.query` + `metadata.count` 展示紧凑单行摘要，`web_fetch` 消费 `metadata.finalUrl ?? metadata.url` 提取域名与短路径摘要。
4. **永久自动化护栏（`apps/desktop/client/ui/test/designSystemGuards.test.ts`）**：
   - CSS 护栏拦截任何对 `.fui-Button` / `.fui-Tab` / `.fui-Input` 覆写 `--radius-pill` / `999px` 的声明（白名单仅放行 `2–3px` `::after` 底线指示条与独立 Composer 胶囊按钮）；
   - TSX 护栏拦截非纯数字文本 `<Badge>` 新增 `shape="circular"`（历史存量登记于只减不增的 `CIRCULAR_TEXT_BADGE_EXEMPTIONS`）；
   - **收敛水位线（只减不增棘轮）**：`pill-radius-ratchet` 由 `251` 收紧至 `46`、`no-raw-action-button` 当前基线锁定 `204`、`no-raw-ui-emoji` 锁定 **`0`**，配合 G2/G4a/G4c 0 债务硬错共同阻断视觉与交互退化。

---

## §23. 全应用唯一 UI 复用目录与界面克制/常态静默原则（2026-11-30 Wave 15–16）

> 配套速查表见 `apps/desktop/client/ui/src/shared/components/README.md`。新增任何用户可见界面元素前，必须先在下表定位唯一共享原语；严禁在 `features/**` 内复制粘贴第二套提示条、弹窗、状态点、裸按钮或状态动画。

### 23.1 六大反馈与状态原语（唯一来源）

| # | 原语 | 权威入口 | 唯一适用场景 | 禁止替代物 |
|---|---|---|---|---|
| 1 | `AlertBanner` | `shared/components/feedback` | 阻断/重要告警、错误、成功横幅（内置 Fluent `<MessageBar layout="multiline">` + 防窄栏 36px 塌陷网格 + Fluent `<Button size="small">` + 可选 `animated` 弹簧轻入场） | 禁止在 `shared/components/` 外手写 `<MessageBar>` 或手写带边框 `role="alert"` `<div>` |
| 2 | `InlineNotice` | `shared/components/feedback` | 轻量非阻断内联提示条（`info` / `warning` / `success` / `neutral`，12px `--on-surface-variant` + 14px `FluentIcon`） | 禁止在 `features/**` 手写自定义灰底/黄底提示条 |
| 3 | `FieldError` | `shared/components/feedback` | 表单字段、抽屉输入、附件芯片等紧凑单行局部校验错误（`role="alert"` + 14px error 图标 + 12px `--error`） | 禁止手写 `<p role="alert">` / `<span className="*-error">` |
| 4 | `StatusIndicator` | `shared/components/feedback` | 全部微状态点与实时计数（`running`→`<Spinner size="extra-tiny">`，其余→`<PresenceBadge size="extra-small">` + 可选 `<CounterBadge>` / `<AnimatedMetric>`） | 禁止手搓 6px/8px 彩色 `border-radius: 50%` 状态圆点或重复脉冲 `@keyframes` |
| 5 | `PanelError` / `PanelLoading` / `PanelEmpty` | `shared/components/panel` | 全部侧栏、底部面板与页内子视图的错误/加载/空态三态（`EmptyState` / `PanelEmpty` / `PanelError` 统一配 `closure-fade-in`） | 禁止各面板分别实现报错盒、骨架屏或空态占位 |
| 6 | `showAppToast` / `Toast` | `shared/components/shells` + `shared/components/Toast.tsx` | 全局瞬时非阻断结果反馈（唯一挂载宿 `Toast.tsx`，命令式队列派发） | 禁止另建 Toast 宿或对普通开关回声弹 Toast |

### 23.2 七大基础 UI 原语（唯一来源）

| # | 职责域 | 权威入口 | 核心导出与硬约束 |
|---|---|---|---|
| 1 | Fluent 基础控件与图标 | `shared/components/fluent` | `Button`、`DangerButton`、`ToggleButton`、`Input`、`Textarea`（零外包 `<div>` `root` slot 挂入 `GlidingTextareaOverlay`，支持 `disableTypingReveal`）、`Checkbox`、`Radio`/`RadioGroup`、`Switch`、`Slider`、`Select`/`Dropdown`/`Combobox`、`Menu*`、`Popover*`、`Tooltip`、`Badge`（默认 `rounded` ≥ 11px）、`FluentIcon`（Wave 22C `icons.tsx` 改用零依赖单 `<svg>` 20px 官方路径渲染，将 `vendor-fluent` 压至 `766.4 KiB`；禁彩绘 Emoji、禁裸 `<select>`、禁裸 `<button>` 动作钮、禁裸 checkbox/radio/range） |
| 2 | 对话框与确认 | `shared/components/shells` | `AppDialog`、`requestConfirm`、`requestConfirmWithChoice`、`AppConfirmDialog`（统一接 `modalStackStore`、`useDialogMotion` 与 `closure-global-dialog` 不透明 Win11 表面；**禁顶层 `if (!open) return null` 掐死退场动画**） |
| 3 | 抽屉与停靠详情栏 | `shared/components/shells` + `shared/components/detail-pane` | `AppDrawer`（入 `modalStackStore` + `Esc` 关）、`DetailPane`（可调宽停靠，`< 900px` 自动覆盖层，tabs 内置 `ContentTransition`；**禁顶层 `if (!open) return null`**，配合 `useRetainedItem` 防退场闪空） |
| 4 | 面板统一壳 | `shared/components/panel` | `PanelShell`、`PanelHeader`、`PanelToolbar`、`PanelBody`（支持 `stateKey` 纯淡入）、`PanelSection`（内置 `SpringCollapse`）、`PanelRow`、`PanelFooter`（所有 `*Panel.tsx` 入口强制使用） |
| 5 | 设置卡片族 | `shared/components/settings` | `SettingsPageHeader`、`SettingsGroup`、`SettingsCard`、`SettingsExpander`（内置 `SpringCollapse` + `keepMounted` + `inert`/`aria-hidden`）、`ExternalMcpDiscoverySection`（挂于 `ResearchSettingsPage.tsx` `<SettingsExpander>`）、`useDialogMotion`（纯展示，底色走 Fluent 中性色不透壁纸） |
| 6 | 空态、加载与骨架 | `shared/components/EmptyState.tsx` + `shared/components/shells` + `shared/components/PageSkeleton.tsx` | `EmptyState`（含 `closure-fade-in`）、`LoadingState`、`PageSkeleton`（统一 `closure-shimmer` 扫光与 `aria-busy` 语义） |
| 7 | 折叠、分段与动效/数字原语 | `shared/components/` + `shared/components/motion` + `shared/components/react-bits` | `Collapsible`（禁裸 `<details>`，内置 `SpringCollapse`）、`SegmentedControl`（Fluent 2 4px/6px 小圆角，`pill`/`compact` 含 `useId()` 隔离 `layoutId` 滑块）、`presets.ts`（`SPRING_SNAPPY`/`SPRING_GENTLE`/`EASE_ENTER`/`EASE_EXIT`/`STAGGER_STEP_MS`/`STAGGER_CAP_MS`/`SHORT_LIST_LAYOUT_MAX`）、`MotionProvider`、`SpringCollapse`、`ContentTransition`、`AnimatedShortList`（`<= 20` 项）、`CopyIconButton`/`useCopyFeedback`、`GlidingStreamCaret`（320/30/0.5 + `stream`/`typing` 源）、`GlidingTextareaOverlay`、`AnimatedMetric`、`FadeRise`/`ScaleFade`/`SlideIn`/`CollapseMotion`/`StaggerGroup`、`ShinyText`（零 Tailwind，全走 Fluent + `motion/react` + Closure Token，严守 §5 性能保护区红线） |
| 8 | 零特异样式、虚拟列表与大文档缓冲（Wave 22C） | `shared/styles/primitives.css` + `shared/components/VirtualList.tsx` + `shared/hooks/createProjectResource.ts` + `shared/store/documentBufferRegistry.ts` | `primitives.css`（`@layer closure-primitives` + `:where()` 零特异性布局/表面/滚条原语，零 Tailwind）；`<VirtualList>` / `useVirtualWindow`（`DEFAULT_VIRTUAL_THRESHOLD = 40`，基于 `@tanstack/react-virtual`，已覆盖 6 大长列表并退役 `useWindowedRows.ts`）；`createProjectResource` / `subscribeDocumentVisibility` / `createProjectEpochGuard`（单监听器可见性订阅 + 跨切项防竞态，消灭稳态轮询）；`DocumentBufferRegistry` + `documentWorker` + `DeltaHistoryStack` + `tiptapSerializationScheduler` + `project:read-file-chunk`（大文档外部非 Zustand 缓冲与零卡顿编辑） |

### 23.3 六条界面克制与常态静默硬原则

1. **开关零回声（Toggle Zero-Echo）**：开关（`Switch` / `Checkbox` / `MenuItemCheckbox` / 模式直切钮）的即时视觉态变化本身就是反馈；**禁止**在切换常规开关后额外弹 Toast、横幅或新增同义状态徽标造成双重回声（仅切换失败回滚或触发重型后台动作时才提示）。
2. **常态静默（Silent-by-Default）**：系统健康、空闲、默认配置、无告警或正常就绪态**不渲染额外绿灯、已启用徽标、装饰提示框或空占位条**；界面信息仅在发生异常、需要作者决策或正在推进耗时任务时按需浮现，完成后自动收敛归位。
3. **单卡徽标上限与作者语义红线**：单张卡片或消息头原则上**至多 2 个**高信息密度徽标；严禁向作者暴露内部工程词、协议名、节点 ID 或架构黑话（如 `桥`、`L1`、`kebab-case` 节点名、`cli-acp-*` 错误码等），全部收敛为自然作者语言。
4. **折叠/展开不重复**：折叠头（`Collapsible` / `SettingsExpander` / `TurnTrace` / `PanelSection`）已显示的标题、摘要、计数或主操作，**禁止**在展开体顶部重复再渲染一遍；展开体只承接真正的增量细节与二级操作。
5. **单槽态势与终态可关闭 / 原因优先**：对话流与底栏严禁永久堆叠 `isTerminalFailed` / `isCancelled` 终态红卡；所有面向作者的失败卡必须提供持久化关闭（Dismiss）入口或归档入 `WorkbenchTaskCapsule`「最近异常」；**原因优先**：仅当 `reasonCode === 'budget-paused' || budget?.hasViolation === true` 时才展开预算区（中性称「本次观测用量」），非预算原因失败严禁将 Token/冻结/额度保护作为红卡正文展示。
6. **高价值常态信息白名单**：常态常驻仅限作者高频创作决策必需的极少数信号——当前模型/思考档、真实上下文容量环、权限两档（执行/讨论）、未保存脏状态、待处理阻塞/提问计数与流式推进态；其余诊断、次级说明与低频入口一律按需浮现或收口进溢出菜单/二级抽屉。

### 23.4 已登记业务组合原语（100% 复用 §23.1–23.2，零新债）

| 组合组件 | 权威入口 | 复用既有 §23 原语与硬约束 |
|---|---|---|
| `StyleExemplarLibraryPanel` | `features/writing-rules/exemplars/StyleExemplarLibraryPanel.tsx` | 拆书页与文风规则页共享：复用 `InlineNotice`（静音/全龄隐藏提示）、`SegmentedControl`（密度档/6 场景筛选）、`Collapsible`/`SpringCollapse`（原文展开、已剔除与专名表默认折叠）、`Switch`（零回声）、`Button`/`ToggleButton`、`Badge`（`rounded`，单卡 `<= 2` 徽标）与 `FluentIcon`（零 Raw Emoji、零直接 `@fluentui/*`） |
| `MaterialPassagePickerDialog` | `features/writing-rules/exemplars/MaterialPassagePickerDialog.tsx` | 复用 `AppDialog size="wide"`（始终透传 `open`，禁顶层 `if (!open) return null`）、`Select` 与 `Button`；实时 `tabular-nums` 显示字数建议带 |
| `PreWriteReadinessToolCard` | `features/agent-panel/PreWriteReadinessToolCard.tsx` | 挂载于 `AgentToolCard`：复用 `AlertBanner intent="warning"`、`Button`、`requestConfirm`（跳过二次确认；缺模型/沙盒禁跳）与 10 语 `preWriteReadinessI18n.ts`（严禁直出 `.summaryZh`） |
| `DeliveryReceiptExemplarSummary` | `features/cocreation/DeliveryReceiptExemplarSummary.tsx` | 挂载于 `FinalContextInspectorModal`（常态静默）：仅命中 `style_exemplars_pinned`/`style_exemplars_dynamic` 块时按既有 `Badge`/`tabular-nums` 展示段数、字数、密度档、抽象静音态与已投递标题清单 |
