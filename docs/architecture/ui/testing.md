# 测试模式 — Vitest 5 + 注入 seam mock + i18n mock 规范（跨包约定）

> Closure 跨包测试约定（`@closure/desktop-agent` / `@closure/desktop-shell` / `@closure/desktop-ui` / `@closure/shared-contracts`）；放 ui 目录因涵盖 UI/跨包测试核心纪律。Vitest 4/5 行为差异与 Node 钉版见 [core/testing-discipline](../core/testing-discipline.md)。

## 布局与配置

- **Vitest 5（`vitest@^5.1.1`）**：每包独立 `test/` 目录，根 `pnpm test` 经 turbo 跑全部；日常定向排查优先跑目标包或单文件（配置/纯文档改动禁止跑重型全量测试套件）。
- `@closure/desktop-ui` 配置 `apps/desktop/client/ui/vitest.config.ts`：`environment: 'jsdom'` + `setupFiles: ['./test/setup.ts']`。
- 测试文件命名 `feature.behavior.test.ts(x)`（行为/回归驱动，非源文件名镜像，如 `loop.abort` / `agentProjectSwitchReset` / `markdownRoundtrip` / `sourceUpdatesWorkspace.behavior`）。改 `@closure/shared-contracts` 须全仓 4 包 `tsc --noEmit`（`@closure/shared-contracts` / `@closure/desktop-agent` / `@closure/desktop-shell` / `@closure/desktop-ui`）。

## 🔑 mock 策略：注入 seam，非环境变量

**不用** `CLOSURE_LLM_MOCK` 类环境变量 mock LLM；利用架构的**注入 seam** 直接注入 mock（见 [agent/agent-tools](../agent/agent-tools.md) + [agent/agent-runtime](../agent/agent-runtime.md)）：

| 测试目标 | 注入 seam | mock 方式 |
|---|---|---|
| agent `runLoop` | `generate` / `executeTool` 参数 | 测试直接传 mock fn，返回 canned content + toolCalls |
| agent 工具执行 | `setExecuteToolFn` / `skillExecutor` | 注入 mock，不走 shell IPC |
| ui slice / 组件 | `window.closureDesktop` | `vi.fn()` mock preload 桥 |

全注入架构红利：无真实 LLM / FS / db 依赖，测试纯逻辑可确定。**回归测试都带文件头注释解释 bug**（便于未来 agent 理解）。

## ui 测试模式（最小组合 store + mock 桥 + 竞态）

`ui/test/backgroundTasksSlice.test.ts` 范例——**只组合被测 slice** + mock `window.closureDesktop`：

```ts
const useTestStore = create<TestState>()((...args) => ({
  currentProject: null,
  ...createBackgroundTasksSlice(...args),   // 只组合被测 slice，隔离失败原因
}));
beforeEach(() => { (window as any).closureDesktop = { listTasks: vi.fn(async () => []), ... }; });
// deferred() 手动控制异步 resolve，测竞态（stale 项目加载晚 resolve 被丢弃）
```

mock 桥可 `.mockImplementationOnce` 控序列；`runProjectResets()` 直接调验证重置（见 [state-management](state-management.md)）。**项目隔离是一等测试关注**：新模块持项目级状态必须加隔离测试（切换后旧项目数据不泄漏 + stale 异步 resolve 被丢弃——deferred 测丢弃）。

## 🔑 `useI18n` mock 完整导出契约（0.5.0 多语言防漂移硬规范）

0.5.0 全面接入全球 10 语后，组件普遍从 `shared/i18n/useI18n` 同时消费 Hook 与工具导出（尤其是 `isChineseLocale`、`isEnglishLocale`、`getLocaleMeta`、`LOCALE_REGISTRY`、`translate`、`translateOr`、`tOr`、`hasKey`、`tArray`、`ready`）。**局部手写残缺 `vi.mock('../src/shared/i18n/useI18n', () => ({ useI18n: ... }))` 会把模块级辅助函数抹成 `undefined`，直接导致业务组件抛 `TypeError: isChineseLocale is not a function`**（历史真坑：`test/writingPage.test.tsx`）。

**正确范式（二选一）**：

1. **推荐：基于 `importOriginal` 透传全部辅助函数**，仅覆写 `useI18n`（需要裸键探针时）：
   ```ts
   vi.mock('../src/shared/i18n/useI18n', async (importOriginal) => {
     const actual = await importOriginal<typeof import('../src/shared/i18n/useI18n')>();
     return {
       ...actual,
       useI18n: () => ({
         t: (key: string) => key,
         tOr: (key: string, fallback: string) => fallback ?? key,
         hasKey: () => true,
         tArray: () => [],
         ready: true,
       }),
     };
   });
   ```
2. **真实译文测试**：不 mock `useI18n`，直接使用导出的 `_seedI18nMessagesForTest(locale, messages)` / `_resetI18nCacheForTest()` 注入内存语言包并测真实插值与冷懒加载。
3. **10 语全量对称守卫**：每次新增或修改 UI 键 / `craft-kb` 手艺指南必须跑：
   ```bash
   node scripts/check-i18n-parity.mjs --require-all-10
   ```
   （校验 10 语文件清单、叶键、类型、`{var}` 占位符、非空、无冲突及 `craft-kb` frontmatter 技术字段，详 [i18n/multilingual-contract](../i18n/multilingual-contract.md)）。

## 交互状态机测试纪律

- **跨阶段移交（事件记录→effect 消费）必须有非合并序列红测**：jsdom 的 `act()` 会把 capture 记录与 bubble 选中合并进同一次提交，真实浏览器分属两次提交时 `!node` 清理分支会把挂起状态提前销毁。用非冒泡原生事件解耦记录/消费两半，再单独落第二次状态（`test/SceneEditPopover.test.tsx` 谱）。
- **长命交互态（手势/拖拽单例）必须有中断序列红测**：真实中断（dragend 未达 / 窗外抬手 / blur / pointercancel）让态悬空，后续同类手势全拒。每个写入态入口配对全路径收尾断言且收尾幂等。
- **禁「元素/类名在场」断言交互可供性**：hover 才显形、不占布局、绘制序压过谁三者 DOM 在场断言全测不出。可供性验收必须 cssLock 锁**性质**或后台隔离实拍视觉复核。
- **两遍实测自愈机制（render 估算→`useLayoutEffect` 实测→`setState` 重排）须防自引用写面**：三件套：① 测量面与写面结构性隔离 + ε 等值守卫 + 轮次熔断；② 敌意测量红测（常量 / ±ε 震荡 / 每读 +N 增长），断言停机不抛、读数封顶、高度有界。

## 🔑 zustand store action spy 纪律（Vitest 4/5：文件级单 spy）

**机制**（为什么旧写法跨测污染）：Vitest 4/5 的 `vi.spyOn` 对**已挂 mock 的属性直接复用同一 mock（含历史）**；而 zustand 的 `setState` 以 `Object.assign({}, state, partial)` 派生新快照，把 spy 作 own-prop **拷进后续快照血缘**；`mockRestore` 只恢复原挂靠对象、清不掉派生快照上的引用。

**正确范式：文件级单 spy + `beforeEach` `mockClear`**——每被 spy 的 action 全文件恰一处：

```ts
// 文件顶层（import 后、任何 describe 前）
const updateFieldSpy = vi.spyOn(useAppStore.getState(), 'updateField');
beforeEach(() => { updateFieldSpy.mockClear(); });   // 计数按测清——血缘上恒为同一引用
```

- no-op stub（toast 类）：模块级挂 spy 时直接 `.mockImplementation(() => {})` 一次设定（全文件皆 stub 才允许）。
- 混合场景（要 passthrough 计数 + 个别测失效 action）：**不在共享 spy 上 `mockImplementation`**——走 store 注入缝 `useAppStore.setState({ updateField: () => {} })` + `describe` `afterEach` 回位；多子场计数归零在子场边界显式 `spy.mockClear()`。
- 禁忌：❌ 测试体内 / `describe` 内局部 `vi.spyOn(<store>.getState(), ...)`；❌ 对共享 spy 调 `mockRestore()`；❌ `vi.restoreAllMocks()` / config `restoreMocks: true`。
- **遗留豁免清单**（豁免非许可，动到时顺手迁移）：`SceneEditPopover` / `workbenchExpanded` / `NarrativeTimelinePanel` / `agentEventsDispatch` / `agentConfirmResolve` / `authorProfilePatchCard` / `settingMdPatchCard`。

## Fluent 组件全树测试：Keyborg × user-event 描述符纪律

Fluent/Tabster 运行时（keyborg）在新建 core 时**赋值** `HTMLElement.prototype.focus`；user-event 首次使用后留下 getter-only 描述符——RTL cleanup 后下一测试撞 `Cannot set property focus of [object HTMLElement] which has only a getter`。**根治在 setup 级**：`test/setup.ts` 的 `beforeEach` 用 `Object.defineProperty(HTMLElement.prototype, 'focus', {...nativeFocusDescriptor, configurable: true})` 每测恢复可写原生描述符。

## Electron 主进程 bundle 的 `node:` 内置模块提升坑

bundler（electron-vite / rollup）会把依赖里 lazy-loader 的 `require("node:xxx")` **提升为顶层 require**——undici 的 `SqliteCacheStore` 探测 `node:sqlite` 被提升后会导致 Electron 主进程原生段错误（0xC0000005）。修法：`electron.vite.config.ts` `main.resolve.alias` 把 `node:sqlite` 指到 `main/stubs/nodeSqlite.ts` **空模块**（stub 必须加载成功不抛错）。引入新主进程依赖时审计其 `node:` 内置模块面。

## Fluent 宿主上的布局 CSS 必须 ≥ 双类特异性

Griffel 给 Fluent 组件注入的样式类是**单类选择器 + 运行时后注入**——挂在同一元素上的单类选择器（如 `.settings-dialog { display:flex }`）会被覆盖导致布局链断裂。**纪律**：凡直接坐于 Fluent 组件（`DialogSurface`、`Button` 等）的自定义类写布局关键声明（`display`/`flex-direction`/`overflow`/`height`/`min-width`），一律用双类形态（`.closure-xxx.settings-dialog { ... }`）；浮层默认尺寸规则则按 [design-system](design-system.md) §19 使用 `:where()` 零特异性以便调用方覆盖。

诊断利器：隔离后台实拍或 CDP 几何诊断使用 `CLOSURE_PRIVATE_PROFILE` + `CLOSURE_BACKGROUND_WINDOW=1` + `CLOSURE_CDP_PORT=<非排除端口>`（注意 Windows 排除区间 9161–9860 含默认 9222），通过 `Runtime.evaluate` 读 computed 样式与 `getBoundingClientRect` 链。

## CU 合成输入的伪影族与「CDP 复核后才立缺陷」纪律

Computer Use 合成输入在本机形态（DPI 150% + 遮挡窗口 + 双层模态）下存在系统性伪影（DPI 坐标错位 / 遮挡窗口首击吞事件 / 双层模态穿层 hit-test）。**纪律：任何视觉/合成点击报出的缺陷，修复前须经 CDP 可信路径（`Runtime.evaluate` 程序化点击 / DOM 断言）复核**。

## 反模式

- ❌ 环境变量 mock LLM / agent 测试依赖真实 LLM/FS / ui 测试装全部 slice / 不 mock `window.closureDesktop` 触碰真实 IPC/FS / 新项目级状态不加隔离测试。
- ❌ `vi.mock('../src/shared/i18n/useI18n', ...)` 漏掉 `isChineseLocale` / `tOr` 等导出，破坏组件调用。
- ❌ 仅手工检查 zh-CN / en-US 而不跑 `node scripts/check-i18n-parity.mjs --require-all-10`。
