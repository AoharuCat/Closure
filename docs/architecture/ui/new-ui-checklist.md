# 新增 UI 自查清单

> 配合 [design-system](design-system.md) 使用。做完新界面 / 新面板 / 新功能 UI 后逐项打勾；独立代码审查以本清单为 UI 检查基线。（初稿 2026-09-30，2026-10-01 W8 定稿）

## 结构与组件
- [ ] 设计前已盘点项目已有组件、Fluent官方模式及按缺口查阅React Bits等库，任务设计有复用/最小适配/不采用清单与来源；没有跳过现成实现重新造同类组件。
- [ ] 面板用了 `PanelShell` 系列（头部 / 工具条 / 主体 / 底栏），没有自造一套头部和滚动区。
- [ ] 加载、空、错误三态分别用 `PanelLoading` / `PanelEmpty`（`EmptyState`）/ `PanelError`。
- [ ] 列表行用 `PanelRow`（或共享行样式），选中态是左侧指示条，不是自造高亮。
- [ ] 头部动作不超过 3 个直接可见，其余进溢出菜单。
- [ ] 行内 hover 操作静止时不占宽度（收宽或浮层），窄侧栏里标题不会被预留的空位截短。
- [ ] 同一面板只有一处空态说明：列表区的「无匹配」只在有搜索词或有数据时出现，不与整区空态叠加。
- [ ] 对话框用共享 `DialogSurface`（不透明）+ `closure-global-dialog` 宽度档，并接 `useDialogMotion(open)`；菜单 / 弹出层用共享 `MenuPopover` / `PopoverSurface`（自带亚克力）。
- [ ] 下拉框统一使用 `shared/components/fluent` 的 `Select` / `Dropdown` / `Combobox`（禁止手写原生 `<select>` 或从 `@fluentui/react-components` 直引），业务 CSS 只约束宽度/布局，不叠加自定义 `border` / `padding` / `background` / 圆角。
- [ ] 浮层里的列表行静止透明，hover / 焦点才填充（不要在亚克力上铺不透明行底色）。

## 颜色与材质
- [ ] 没有裸色值：颜色来自 token（新颜色先加进 YAML slot，并补对比度测试配对）。
- [ ] 没有裸 z-index：用 `--z-*` 阶梯。
- [ ] 没有自写 `backdrop-filter`：需要模糊就套 `.closure-acrylic` / `.closure-glass`。
- [ ] 阅读面（正文、消息、表单）不透明或 ≥ 0.9，材质生效时依然清晰。
- [ ] 用了亚克力 / 玻璃的浮层在 Mica 下（应用内模糊不可用，退为不透明）与材质「无」下（真模糊）都看过。
- [ ] 数据语义色（线索、情绪、diff）没有跟着主题预设变含义。
- [ ] 三套预设 × 亮暗都看过一眼（至少素雅浅色、樱霞深色）；新共享件先放进开发态样板页 `#/dev/fluent`「设计系统」分组对照。

## 动效
- [ ] 进出场用 `FadeRise` / `ScaleFade` / `SlideIn` / `CollapseMotion` / `StaggerGroup`，没有手写 JS 动画。
- [ ] 新关键帧以 `closure-` 命名；时长与曲线用 `--duration-*` / `--curve-*` 新名。
- [ ] 打开「动画效果」关闭与系统「减少动态效果」各试一次：功能完整、状态信息不丢。
- [ ] 没有长时间循环动画与其它循环动画同屏。

## 二次元点缀
- [ ] 装饰只在允许位置（欢迎、空态、助手、发送 / 完成反馈、选中态），数量在预算内；提示 / 无匹配 / 侧栏安静表面的空态 `decorated={false}`。
- [ ] 正文编辑区、主画布、Diff 区没有装饰。

## 平台与可访问性
- [ ] 没有写平台分支；确需微调用 `html[data-platform]`。
- [ ] 窄窗（1100px，可用界面缩放 1.3 近似）下布局不塌、导航不出常驻滚动条。
- [ ] 所有可操作元素有可访问名称；图标按钮有 tooltip 与 aria-label。
- [ ] 键盘可达，焦点环可见（Fluent 控件自带，旧控件走全局 `:focus-visible`）。
- [ ] 用户可见文案走 i18n，同步全部 10 语 YAML 并保留 `{var}`（见 [i18n/multilingual-contract](../i18n/multilingual-contract.md)）；功能图标统一 `<FluentIcon>`，无彩绘 Emoji 混用；模态浮层接入 `modalStackStore`。

## 验证
- [ ] `pnpm --filter @closure/desktop-ui typecheck`、`test`（含 `designSystemGuards`、对比度测试）与 `node scripts/check-i18n-parity.mjs --require-all-10` 通过。
- [ ] 真机截图：在隔离合成环境分区域、hover 态、动效术中与结束成对帧复核。动效术中帧用「冻结动画」取（`document.getAnimations()` 暂停在 40% 时长再截图），CDP 截图本身约 250ms，直接抓抓不到术中。
- [ ] 有壁纸、透明效果关、动画效果关各看一次。
