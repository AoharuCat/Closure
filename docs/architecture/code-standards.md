# 代码极简、架构纯度与文档常新契约（7-Pillar Engineering Standard）

> **单源权威工程规范（Closure 0.5.0+ · 永久生效）**：本文件是全仓防“屎山”与防退化的**唯一权威规范**，适用于全部研发、重构、清理、文档维护与独立审查。所有 7 大支柱均由机械门禁自动守护；无明确批准豁免而违背者，独立审查直接打回，不得入检查点提交。

## 七大工程支柱与机械门禁映射

| 支柱 | 硬性工程标准 | 机械强制门禁 |
|---|---|---|
| **1. 极简代码 · 一次提炼全量删旧**<br>*(Minimal Code / Lift-Once-and-Delete)* | 同类规则/守卫/归一化/UI 原语全仓**唯一真源**；提炼公共实现同波次删净旧副本；**单一锁与单源抽象（严禁叠锁/各自为战）**——同一资源/流程唯一权威锁，动前查既有锁与公共抽象，禁私造第二套锁；零推测性空壳包装与死代码；新建生产文件严守 **`<= 500L`**（`501..800L` 旧文件零增长棘轮，`> 800L` 归 Rule 6）。 | `scripts/check-architecture.mjs`（Rule 6 `>800L`、**Rule 10** `<= 500L` 新文件、**Rule 11** 零 Fluent/图标 `import *`、**Rule 12** `callDesktop` 桥接棘轮、**Rule 15** 新 IPC 必用 `defineDomainAction`）+ `scripts/quality/check-lock-guards.mjs`（**Rule 3** `no-new-parallel-lock-mechanism` + `lock-guards-baseline.json` 棘轮）+ `pnpm deadcode`（`knip`）+ `scripts/i18n-sync.mjs --report-dead --fail-on-dead` |
| **2. 一次性数据演进**<br>*(Convert-Once Data Evolution)* | Schema / 存储格式升级在迁移边界执行**备份安全、幂等、可校验的一次性转换**；迁移完成后运行时仅读写最新 Schema，严禁无限期叠加 `if (legacy)` 双轨税（短期保留须在对应契约登记退役条件）。 | `scripts/check-architecture.mjs`（持久化/契约单源守卫）+ `scripts/check-i18n-parity.mjs --require-all-10`（含 `orison_` 前缀归零、G1a Raw Emoji 禁令与 G3a 15 组作者可见禁词守卫） |
| **3. 零跨包越界与严格无环分层**<br>*(Zero Cross-Package Escapes)* | 严禁 `../../../packages/...` 或 `../../../apps/...` 相对越界；跨包类型/Schema/IPC 一律经 `@closure/shared-contracts`（渲染层严禁引 `{server,agent-tools}`）；严守 L0–L6 无环分层（含 `@closure/native-core` 与已落地的 5+1 物理子包）并守住包体预算；**写新必接 · 接新必删旧**，严禁留功能等效新旧双套或零调用空壳。 | `scripts/check-architecture.mjs`（22 条 AST 规则，含 Rules 17–22）+ `node scripts/codegen-ipc.mjs --check` + `pnpm lint`（ESLint + `depcruise`）+ `scripts/check-bundle-size.mjs` |
| **4. 主路径仅留现行真理 · 定期归档**<br>*(Active-Only Design Truth)* | 旧设计/过时交接**严禁直接删除**，须 `git mv` 归档至对应 `archive/` 目录；主检索路径（`docs/architecture/`、`docs/guides/`、`README.md` 等公开活跃文档）只保留现行真理并维持活动文档 **0 断链**与精简篇幅；新功能/UI 接线或退役须同波次同步 `capability-inventory.md` 对应 1 行。 | `scripts/check-docs-hygiene.mjs`（活动文档 0 断链 + 篇幅硬上限：`docs/architecture/architecture-map.md <= 180L`、`docs/architecture/capability-inventory.md <= 260L`、`docs/architecture/modules/*.md <= 130L`、`docs/architecture/code-standards.md <= 110L`、`docs/architecture/README.md <= 16 KiB`） |
| **5. 严禁低效递归、盲目轮询与多趟重扫**<br>*(No Wasteful Loops)* | 图/树遍历须带深度/节点上限与成环检测；异步状态等待优先事件驱动或条件唤醒，严禁新增裸 `setInterval` 盲轮询（确有正当理由须标 `// interval-guard-allow: <reason>`）；避免同文本/目录重复多趟扫描。 | `scripts/check-architecture.mjs`（**Rule 13** `no-bare-set-interval` 棘轮） |
| **6. 收束缺降级的过度刚性硬中止**<br>*(Relax Over-Strict Hard-Aborts)* | **真红线恒定 Fail-Closed**：凭据加密、SSRF、`00000` 沙盒、全龄/R18 双轨、防丢数据写盘绝不放宽。**非安全路径优雅降级**：禁裸调 `projectDocumentSchema.parse` 粗暴崩溃，改用 `parseProjectDocumentLenient` / `safeParse` 并保留可恢复诊断。**零静默跳过与真生效闭环**：禁新增空 `catch` 或让核心派生/检索静默跳过假绿；持久化、状态机与权限改动必验**冷重启**与**二次重试**。 | `scripts/check-architecture.mjs`（**Rule 14** `no-unwrapped-project-parse` 棘轮）+ `securitySurface.test.ts`（安全面不降级） |
| **7. 注释卫生**<br>*(Comment Hygiene)* | 严禁新增 `Wave N` / `Round N` / `CR-#N` 过程考古注释、逐行复述代码的旁白注释及注释掉的死代码块（历史交 Git log）；仅保留解释非显而易见不变量、协议怪癖、并发时序或安全红线的简短 `why` 注释。 | `scripts/clean-stale-comments.mjs --check-diff`（`--staged` 接入 pre-commit，实时阻断新增考古注释） |

## `scripts/check-architecture.mjs` 22 条 AST 规则速查

- **Rules 1–9（既有硬门禁）**：IPC 通道注册表与受守卫注册完整度、零裸 `localStorage`、跨包相对越界禁令、单文件 `> 800L` 神文件棘轮（Rule 6）、`no-db-layer-inversion`（Rule 7，已归零）、`no-main-process-import-cycle`（Rule 8，已归零）、渲染层禁引服务端/工具契约子入口（Rule 9）。
- **Rules 10–16（防退化与单源增补）**：
  - **Rule 10 (`no-new-file-over-500-lines`)**：新建/未入基线的生产 TS/TSX 必须 `<= 500L`；既有 `501..800L` 文件零行数增长棘轮。
  - **Rule 11 (`no-fluent-namespace-import`)**：零债务硬错，严禁 `import * as X from '@fluentui/*' | 'lucide-react' | '@heroicons/*'`。
  - **Rule 12 (`no-direct-desktop-bridge`)**：渲染层 `window.closureDesktop` 裸调用零新增，统一走 `apps/desktop/client/ui/src/shared/api/callDesktop.ts`。
  - **Rule 13 (`no-bare-set-interval`)**：生产 TS/TSX 裸 `setInterval(` 零新增（正当定时须标注 `// interval-guard-allow: <reason>`）。
  - **Rule 14 (`no-unwrapped-project-parse`)**：生产 TS/TSX 裸 `projectDocumentSchema.parse(` 零新增，改用 `parseProjectDocumentLenient` / `safeParse`。
  - **Rule 15 (`no-raw-guarded-ipc-in-new-domain`)**：零债务硬错（已覆盖全 `shell/main/`，`rawGuardedIpcCount === 0`），严禁在 `security/{domainAction,guardedIpc}.ts` 外裸调 `registerGuardedIpc(`。
  - **Rule 16 (`no-bare-app-get-version`)**：零债务硬错，禁止 `shell/main/**`（仅豁免 `appVersion.ts`）裸调 `app.getVersion()`。
- **Rules 17–22（异步化、切片隔离、懒启动、孤儿清零、跨平台单源与无头包纯度）**：
  - **Rule 17 (`no-new-sync-fs-in-main`)**：棘轮锁 `shell/main/**` 同步 `fs.*Sync`（含别名/解构/下标调用），启动/初始化正当点须标 `// sync-fs-allow: <reason>`。
  - **Rule 18 (`no-new-non-core-appstore-slice`)**：零债务硬错，禁止向 `appStore.ts` 新增非核心领域 Slice（须建独立域 Store）。
  - **Rule 19 (`no-new-eager-import-in-main-index`)**：棘轮锁 `shell/main/index.ts` 顶层急切导入（含副作用导入），业务域走 16 个 `MainFeatureModule` 懒注册。
  - **Rule 20 (`no-unwired-orphan-module`)**：零债务硬错，静态可达性检测标记 0 生产业务引用方的 `shell/main/**` 孤儿模块（barrel `export *` 与仅 `dispose*` 钩子不计入引用）。
  - **Rule 21 (`no-raw-os-shell-command`)**：零债务硬错，禁止在 `platform/adapter/**`、`shared-contracts/src/platform/posixProcess.ts` 与 `scripts/**` 外直调 OS Shell/CLI 命令（`powershell`/`taskkill`/`reg.exe`/`osascript`/`scutil`/`xattr`/`xdg-open`/`gsettings` 等）。
  - **Rule 22 (`no-electron-in-headless-packages`)**：零债务硬错，禁止 L1–L5 无头包（`packages/{shell-core,storage-engine,pi-runtime-host,media-research,creative-domains}/src/**`）导入 `electron`、引用 `BrowserWindow` 或向上层反向依赖。
- **IPC Manifest Codegen 校验**：改 `packages/shared-contracts/src/ipc/manifests/*.manifest.ts`（10 份域级源）须跑 `node scripts/codegen-ipc.mjs` 同步产物，门禁执行 `node scripts/codegen-ipc.mjs --check` 防漂移。

## 统一校验入口、格式化与轻量 Pre-Commit

| 工具 / 命令 | 职责与执行范围 |
|---|---|
| **`pnpm check:standards`** | **全仓统一规范总门禁**（CI 同步执行）：`check-engineering.mjs --strict-ratchet`（含 22 条架构规则零反弹）+ `check-test-standards.mjs --strict-ratchet`（T1–T6 测试卫生棘轮）+ `check-i18n-parity.mjs --require-all-10`（含 G1a Raw Emoji 与 G3a 黑话硬错）+ `i18n-sync.mjs --report-dead --fail-on-dead` + `check-docs-hygiene.mjs` + `scripts/quality/{check-architecture,check-i18n-guards,check-test-standards}.test.mjs`。 |
| **`pnpm check:ui-probe`** | 隔离只读隐藏窗 CDP 视觉与 8 项不变量回归探针（`scripts/quality/ui-visual-probe.mjs`，固化 `1280×800@1x` / `1100×760@1x` DPI 归一化）。 |
| **`pnpm verify`** | 本地/发版快速综合校验：`typecheck:fast` + `pnpm check:standards` + `pnpm check:bundle-size`。 |
| **`pnpm format` / `pnpm format:check`** | **Biome 格式化器（`biome.json`，仅 formatter，关闭 linter/assist）**：2 空格、LF、100 列宽、单引号、分号与尾逗号。 |
| **`.githooks/pre-commit`** | 经 `pnpm hooks:install` 启用；仅扫暂存区（`< 3s`）：`clean-stale-comments.mjs --check-diff --staged`、Biome、`check-docs-hygiene.mjs --public-only`、`check-test-standards.mjs --files`。 |

## 测试按风险精简与快慢分层契约（Test Hygiene · T1–T6）

1. **聚焦高风险边界与真接线全流程**：仅对数据防丢/持久化、安全/IPC/沙盒/双轨/权限、并发/状态机不变量与真实 bug 回归编写测试，优先采用真落盘/真库/真进程/真入口的全流程集成与边界测试而非碎片化重 mock 单测；抓不到真实 bug 的高维护脆弱 mock 胶水测试应果断删除瘦身而非无限修补，严禁机械堆砌重复测试或保留新旧等效双套实现。
2. **六条测试卫生棘轮（`scripts/quality/check-test-standards.mjs --strict-ratchet`）**：
   - **T1 (`no-non-guardrail-source-regex-lock`)**：禁非白名单测试对仓内 `.css`/`.tsx`/`.ts`/`.mjs`/`.cjs`/`.json`/`prompts/*.yaml`/`SKILL.md`/`shared/i18n/*.yaml` 做 `readFileSync` 源码正则锁。
   - **T2 (`no-per-page-i18n-test`)**：零债务硬错，禁新增非白名单逐页 `*i18n*.test.ts(x)`。
   - **T3 (`no-wave-fragment-test-name`)**：禁新增 `wave*`/`round*`/`polish*`/`p[0-3]*`/`w[0-9]+[a-z]?*`/`cr[0-9]+*` 过程碎片命名测试。
   - **T4 (`max-vi-mock-per-test-file`)**：单测试文件 `vi.mock(...) <= 3`（存量按基线棘轮只减不增）。
   - **T5 (`no-mock-call-mirror-test`)**：禁新增 `vi.mock >= 3 && toHaveBeenCalled* >= 15` 镜像 mock 接线测试。
   - **T6 (`max-test-file-lines`)**：新建测试文件 `<= 600` 行（存量按基线棘轮只减不增）。
3. **快慢分层（`test` vs `test:heavy`）**：默认 `pnpm test` 仅跑确定性单测与集成测试；百万字压测、多进程崩溃恢复与真实 Chromium 运行时归入 `pnpm test:heavy`（`ci-heavy.yml`）。**严禁将任何快速安全/双轨/持久化回归移出常规 CI**。

## 研发与独立审查执行闭环

1. **动笔前（Step 0）**：先读 [architecture-map.md](architecture-map.md)（L1）与命中 L2 档案，核查既有锁真源与公共抽象，复用既有单源资产，绝不照搬过时历史稿。
2. **提交前**：按改动面跑 `pnpm check:standards`（含 `check-lock-guards.mjs` Rule 3；代码改动再补 `pnpm format:check` / `pnpm verify` / 定向测试）；纯文档/配置改动只跑 `< 3s` 轻验（`pnpm check:docs` 等）。
3. **独立审查五项硬否决门禁**（与 Spec-Sync 同等放行条件，任一违背即打回）：
   - **无叠锁**：同一资源/流程唯一权威锁，未绕开既有锁私建平行锁/互斥/信号量/租约；
   - **单源不重复**：复用既有契约与公共抽象，接新即删旧，零功能等效双套或死代码；
   - **端到端真生效且零静默**：无空 `catch` 或静默跳过核心派生/检索制造假绿；
   - **旧功能未断**：公共调用方与既有回归面完整受验，无回归断链；
   - **扛冷重启与重试**：持久化、状态机、权限与并发路径经冷重启与二次重试核验。
