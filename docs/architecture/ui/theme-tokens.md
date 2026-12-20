# 主题 Token - 调色板 / 槽位 / 尺度 / 动效

> Closure `@closure/desktop-ui` 主题系统。源码：`shared/themes/` + `shared/styles/{tokens,scales,global}.css`。设计师向调色板/槽位手册见 [theme-palette-handbook.md](theme-palette-handbook.md)。

## Fluent 2 解析与兼容出口（F1）

`shared/themes/ClosureFluentProvider.tsx` 是 renderer 唯一 provider；settings store 的 `theme` 仍为偏好源，provider 将 light/dark/system 解析为同一 `resolved` 值交给 Fluent Theme 与 `html[data-theme]`（layout effect，绘制前同步）。`data-theme-preference` 保留原偏好；不反读 DOM 色值，不另建页面主题状态。reading / wallpaper / zoom 持久化契约不变。

`fluentTheme.ts` 直接消费既有 light/dark YAML，生成品牌阶梯及前景/背景配对；Fluent 通用尺度采用官方值。建主题前校验必需色键及格式；源码 YAML 错误输出含主题/键名的诊断并回退到 Fluent 内置 light/dark，避免 renderer 导入期白屏。语义文字色按亮暗及其承载背景推导，小字前景/背景配对至少 4.5:1；禁止在业务页另造颜色源。旧 palette/slot 生成器仍提供渐进迁移 CSS。

- **3 基准色 `color-mix(in oklch)` 自定义主题引擎（`shared/themes/customThemeEngine.ts`，W4A 新增）**：
  - 在完整保留既有素雅/樱霞/晴空深浅预设与壁纸系统不变的前提下，用户可启用 3 基准色（`accent` / `surface` / `ink`）经 `deriveCustomThemeTokens` 以 CSS `color-mix(in oklch, ...)` 动态派生表面/边框/文字/交互态变量（`applyCustomThemeToDocument` 写入 `html[data-custom-theme="on"]`）；
  - `ensureMinContrast(..., 4.5)` 自动兜底 WCAG AA `>= 4.5:1` 对比度，严禁覆写语义状态色（`--error`/`--warning`/`--success`/`--info`/diff/plot/atlas）；
  - `buildCustomFluentTheme` 补齐全部 Fluent `colorCompoundBrand*` 阶梯，并由 `ClosureFluentProvider` 按派生 `mode` 自动对齐底层 Fluent 亮暗主题；种子经 `shared/store/storage.ts` Typed Storage Registry 持久化。

新控件使用 `shared/components/fluent` 的官方薄导出与 shared `DialogSurface` / `MenuPopover` / `PopoverSurface`；具体契约见该目录 `README.md`。Fluent 对话框替换时移除旧自制 overlay 焦点/Escape trap（旧 `useDialogA11y` 已于 F10 删除，勿再引入同类自制 trap），避免父级 capture 抢走子浮层事件。页面不得重复安装 Toaster 或确认 store。

产品操作图标统一 Fluent：语义名走 `FluentIcon`（F1 barrel 白名单单源，Regular/Filled 成对）；barrel 没有的专用名按 F4 `fluentAgentIcons` 范式从 `@fluentui/react-icons` 直取（Regular 态），历史 Material 名由翻译层对照、禁止新代码渲 `<span className="material-symbols-outlined">` 字形（字体已于 F10 全仓清零卸载）。

全局 `requestConfirm` 的发起控件须展开 `useRestoreFocusTarget()`；菜单项触发时标记仍存活的菜单按钮，避免取消后回到父对话框外。共享 Toast 独占顶层 never-hide portal，卡片与 live announcer 一起挂入；此无障碍豁免不允许用于普通页面/浮层。通知关闭仅在它仍持有焦点时恢复调用前控件，不抢走新对话框焦点。

## 两层设计（调色板 × 槽位）

| 层 | 文件 | 职责 | 改动时机 |
|---|---|---|---|
| **调色板** | `light.yaml` / `dark.yaml` | 全局色值（background / surface 层级 / on-surface / accent / 语义色 / 边框 / 交互态 / 阴影） | 整体换色调时 |
| **槽位** | `slots.yaml` + `slots.light.yaml` + `slots.dark.yaml` | 把具体 UI 区域绑定到调色板 token | 单独调某区域配色时 |

| **主题预设** | `palettes/<id>.<mode>.yaml`（sakura / skyline；serene = 基础 YAML） | 只写覆盖键：强调族 + ≤3% 中性偏；语义色 / diff 色禁止出现（buildThemes 拒绝） | 加新预设时；6 组合对比度由 `themePaletteContrast.test.ts` 守护 |

槽位文件用 `{token-name}` 引用调色板 token，`buildThemes.ts` 构建时替换为对应主题色值生成 `tokens.css`——**自动生成，禁止手改**；改颜色改 YAML。

调色板要点：背景/表面层级 `background` / `surface` / `surface-container-{lowest,low,,high,highest}` / `surface-variant`（浅到深容器层次，相邻层级保持 3-5% 亮度差）；文字 `on-surface` / `on-surface-variant` / `on-accent` / `primary`；强调与语义 `accent`(-strong/-soft) / `error`(-bg) / `success` / `warning`(-bg) / `info`(-bg)；边框 `border-default` / `border-subtle` / `outline-variant`（装饰）/ `outline`（聚焦环）；交互态 `hover-overlay` / `menu-item-hover` / `file-item-hover` / `active-indicator`（亮暗半透明叠加 5-15%）；阴影 `shadow-soft` / `shadow-elevated`（完整 box-shadow 值）。

槽位分组：侧边导航栏 / 项目目录树 / Agent 对话面板（含反重力悬浮胶囊 `composer-capsule-*`、`composer-send-*`、`composer-ring-track`、`composer-ghost-*` 及 6 套工作态流光语义色板 `composer-beam-{antigravity,aurora,sunset,amber,glacier,nebula}-*`，写入 `slots.yaml` / `slots.dark.yaml` 零裸色，经 `buildThemes.ts` 自动同步至 `tokens.css`；`theme` 档直接复用 `--accent`/`--accent-2`/`--accent-strong`，`off` 档无色标） / 资产库 / 输入控件 / 底部面板 / Diff 代码对比 / 卡片 / Chip·Badge / 媒体浮层。**媒体浮层（生成图/视频卡片上的控件）有意主题无关**：永远叠在生成内容之上，固定暗底浅字不随亮/暗翻转（`overlay-on-media-*` 系列）；Diff 用 `diff-add-bg` / `diff-add-bg-strong` / `diff-remove-bg` / `diff-remove-bg-strong`（rgba 透明度）。

## 非颜色 token（scales.css，主题无关）

颜色之外的设计尺度**不走 YAML**，集中在可手改的 `shared/styles/scales.css`，亮/暗一致。字体栈是跨 Fluent/CSS 的例外：由纯配置 `shared/themes/fontFamilies.ts` 单源提供，生成器输出 `--font-ui` / `--font-display` / `--font-mono`，不能在 scales 或业务 CSS 另写一份默认字体栈。

| 组 | 前缀 |
|---|---|
| 间距 | `--space-3xs` … `--space-3xl`（`0.15rem`→`2rem`） |
| 圆角 | `--radius-2xs` … `--radius-2xl` + `--radius-pill` / `--radius-circle` |
| 字号 | `--text-3xs` … `--text-3xl`（`0.65rem`→`2rem`） |
| 层级 | `--z-base` … `--z-tooltip` |
| 焦点环 | `--focus-ring-width` / `--focus-ring-offset`（`:focus-visible` 键盘可访问性） |
| 动效 | `--duration-ultra-fast/faster/fast/normal/gentle/slow/slower/ultra-slow` + `--curve-easy-ease/decelerate-mid/decelerate-max/accelerate-mid/spring`（Fluent 同名对齐）；旧 `--duration-base` / `--ease-*` 兼容保留 |
| 材质 | `--blur-acrylic` / `--blur-glass` / `--radius-layer` / `--radius-glass` / `--elevation-2…28` |

### z-index 阶梯（低 → 高，后者永远盖前者）

```
--z-sticky(20) -> --z-panel-overlay(100) -> --z-dropdown(1000)
-> --z-image-overlay(1100) -> --z-confirm-dialog(1200) -> --z-notification(1300)
-> --z-command-palette(1400) -> --z-context-menu(1500) -> --z-tooltip(1600)
```

toast 在模态遮罩之上（异步反馈不得被对话框盖死——对话框打开期的校验/保存 toast 须可见可点）；Fluent Toaster 容器 pass-through（`pointer-events:none`）子 Toast auto，层级序由 `toastLayerLock.test.ts` 对实际适配器的源码面锁定。原 toast/confirm/tooltip/context-menu 孤立 CSS 已删除，cmd-palette 等未迁消费者保留。

**不在样式里写裸 z-index 数字或新魔法数**；层级一律用 `--z-*` 阶梯。

### 动效

`--duration-fast/base/slow` 使用与 Fluent `durationFaster/Normal/Gentle` 对齐的静态值（100/200/250ms）；`--ease-standard` 与兼容 `--ease-spring` 对齐 `curveEasyEase`，enter/exit 对齐 `curveDecelerateMid/AccelerateMid`。这些兼容变量定义在 `:root`，不能反向引用后代 FluentProvider 范围内的 CSS 变量。`@keyframes` 中 `animation-duration` ≥0.8s（spinner/pulse）不属于 motion token 范畴，不替换。

- 新关键帧一律 `closure-*` 前缀，写在 `motion.css` 或挂在 `closure-*` 类上：`html[data-motion="reduced"]` 总闸覆盖 `[class*="closure-"]` 并把新名动效 token 置零；循环动画终帧取静止态。非 `closure-*` 关键帧只减不增（`designSystemGuards.baseline.json` 棘轮）。工作态输入框流光关键帧 `closure-composer-beam-orbit` 挂于 `.closure-composer-beam` 三层光弧（`bloom`/`glow`/`arc`），在 `@media (prefers-reduced-motion: reduce)` 与 `html[data-motion="reduced"]` 下停转并切换为 `.closure-composer-beam-static` 静态柔光边（`opacity: 0.78`）。
- 需随透明 / 动效 / 材质 / 壁纸 / 预设变化的样式，只用 `<html>` 数据属性做选择器（`data-material` / `data-transparency` / `data-motion` / `data-wallpaper` / `data-palette`，写入方 = `ClosureFluentProvider`），不读 store、不判平台。取值表见 [design-system](design-system.md) §2。

## 材质与表面（`materials.css`）

`.closure-layer`（内容层）/ `.closure-card` / `.closure-acrylic` / `.closure-glass` 是唯一的表面类；`backdrop-filter` 只许出现在这里。原生窗口材质（Mica / Acrylic / vibrancy）下 Chromium 不模糊透明窗口背后的内容，亚克力 / 玻璃退为不透明 `--acrylic-fallback`；壁纸态 `--surface-container-*` 半透明，钉驻面改用 Fluent `--colorNeutralBackground1/2`。内容层与框架间隙用 `--layer-on-chrome` 补偿填充。细则见 [design-system](design-system.md) §1、§4、§10。

### 阅读与密度

新阅读面 `.closure-reading-surface` 使用 Fluent 不透明背景，保留用户 reading 字体/权重/缩放/行距变量；`--ui-reading-size` 默认17px × reading scale，`--ui-message-size` 默认15px × reading scale。壁纸继续单环境层，不把透明旧 surface 变量用于新正文面。`controlSize.standard/compact` 对应 Fluent medium/small；不通过缩小正文实现紧凑密度，不批量替换旧几何尺度。

### 内置字体合同（2026-10）

- `fontFamilies.ts` 的 `uiFontFamily(platform)` 始终以 Google Sans、Noto Sans SC 开头；平台分支只选择末尾回退。`--font-display: var(--font-ui)`，默认 `--reading-font-family` 继承 display；设置空串/配置缺席代表跟随默认，不把具体家族写进每个用户的持久化偏好。
- `fluentTheme.ts` 的正常、坏 YAML 回退及各预设同时指定 Base/Numeric/Monospace。renderer 挂载前初始化 `--font-ui`，不要挪入 Provider effect；主题切换不得重写 reading 内联偏好。
- `shared/styles/base/fonts.css` 通过唯一 `global.css` 入口注册本地 WOFF2，不使用 CDN 或 `local()` 优先。正文保持完整上游 SC 字库，不按界面文案裁剪；emoji/缺字仍允许系统回退。
- 原有代码/日志区域使用 `--font-mono`；普通工具结果、小说正文不可被一并改成等宽。原生系统弹窗与独立导出管线不受 renderer `@font-face` 控制。
- 等宽栈使用 `Closure CJK Code` CSS 别名引用同一完整 Noto 文件，只限定 CJK Unicode 范围；不得让比例宽度 Noto 拉丁字形抢占系统等宽回退。该别名不增加资产、不修改字库。用真实 glyph 与 `iii`/`WWW` 等宽测量验证 Code 缺席时的退路。
- `writeTokensCss` 先生成并验证内容，再写同目录临时文件并替换目标，避免 Windows 文件占用导致直接覆盖失败；生成失败保留最后一份可用输出。
- 字体版本、来源和转换记录跟随资产 manifest；完整 OFL/版权材料在根 `LICENSES/fonts/`，NOTICE 记录分发，“关于”页直接读取同份声明。格式转换保留许可及字体元数据，不静默重写作者。
- 检查：`themePresets.behavior` 保证生成器与 Fluent 字体角色一致，`fluentTheme.behavior` 覆盖坏主题和偏好保留；实际 Electron 离线冷启动和 glyph 来源检查补足 jsdom 无真实字形的限制。

## 焦点环 + a11y

- Fluent 控件使用其内置键盘焦点环；`global.css` 的旧 `:focus-visible` 基线排除 `fui-*`，避免双环。旧控件继续使用全局基线；主编辑面 `.tiptap` 已排除（光标已表达焦点）。
- `global.css` 含 `@media (prefers-reduced-motion: reduce)`：跟随系统「减少动态效果」把动画/过渡收敛到近瞬时，motion token 自动继承降级。

## 迁移约定

字面量迁 token 时**只换精确命中** scale stop 的值（无对应 stop 的如 `0.3rem`/`0.8rem` 保留，保证零视觉位移）；同一字面量**按属性区分** token：`0.5rem` 作间距=`--space-md`、作圆角=`--radius-lg`。

## Closure 嫁接含义

- Closure 新 UI 面板（CognitionGraph / 涟漪标记 / 情绪轨道等可视化）复用 token 系统（`--accent-*` / `--z-*` / `--duration-*`），不硬编码色值/层级/动效；新 UI 区域配色走槽位 YAML 条目，不直接写 CSS 色值。
- 落点：Epic 5 情绪 VAD 热力 / Epic 1 叙事时间线边色 / Epic 7 diff 绿红。

## 验证

```bash
pnpm --filter @closure/desktop-ui typecheck
# 改 theme YAML 后跑 buildThemes 或等 dev server 热更新，切亮/暗/跟随系统确认
```

## 反模式

- ❌ 业务 CSS 写 `backdrop-filter` / 非 `closure-*` 关键帧 / 在 Fluent 菜单、Popover、Tooltip 上做 CSS transform 动画（Fluent 定位写在同一 transform 上，浮层瞬移到左上角）。违反项由 `designSystemGuards.test.ts` 拦截。
- ❌ 手改 `tokens.css`（自动生成会覆盖；改 YAML）/ 样式写裸 z-index 数字 / 裸色值硬编码 / 颜色 token 进 `scales.css`（颜色走 YAML，scales 主题无关）/ 迁移一次性全量替换字面量（只换精确命中 stop，按属性区分）。

## 樱花缺省偏好契约（2026-10 Oil UI）

1. **范围/触发**：默认外观改为樱花，涉及 shared-contracts → shell 配置 → renderer，显式旧选择必须保留。
2. **签名**：`THEME_PALETTE_DEFAULT: ThemePalette = 'sakura'`；`normalizeThemePalette(value: unknown): ThemePalette`，允许集合仍是 serene/sakura/skyline。
3. **读写契约**：DEFAULT_USER_PREFERENCES、UI初值、shell读回与renderer防御归一共享同一常量；只有用户确实保存 themePalette 时才写键。YAML加载失败的基础serene技术兜底不代表用户默认。
4. **校验矩阵**：缺失/undefined/null/未知字符串/非字符串 → sakura；合法三值 → 原值；稀疏保存没有该键 → 不补写。
5. **示例**：新用户无文件为sakura；旧文件明确serene仍为serene；坏值归一为sakura，不在读取时强行重写磁盘。
6. **测试**：appearancePreferences 与 windowMaterialIpc 验证缺省、非法、显式旧值及其他设置保存后的保留；themePaletteContrast 保持六组合对比度；原生外观设置检查明暗和减少动态。
7. **错误/正确**：错误是在挂载时 setThemePalette('sakura') 覆盖偏好；正确是在共享缺省常量归一，所有合法选择原样保留。
