# 模块边界 — 跨包所有权与依赖方向（Closure 0.5.0+）

> Closure monorepo 跨包职责边界。包内模式见各层 spec（[shell](../shell/index.md) / [agent](../agent/index.md) / [ui](../ui/index.md) / [i18n](../i18n/index.md)）；跨包契约类型与 IPC 单源注册表住 `packages/shared-contracts/src/`。

```
packages/shared-contracts   ← 最底层（channelRegistry + IPC enum + Zod schema + utils/text + fs/atomicWrite）
        ▲ 被所有包共享
   ┌────┴─────┬──────────┐
 shell    agent(库)   ui(renderer)
   │  model-protocols ←─┘
   │  story-sync
   │  claude-cli-sdk (CLI 桥子包)
   ▼
Electron main（受守卫 IPC / SecurityAndScopeMiddleware / StrictSecretVault / SQLite+project.sqlite+sqlite-vec / DerivedIndexBus / main/{sync,atlas} / logger / 模型网关）
```

## Monorepo 包清单与依赖方向

| 包名（路径） | 职责 | 依赖边界 |
|---|---|---|
| `@closure/shared-contracts`（`packages/shared-contracts/`） | 跨包唯一契约源：`ipc/manifests/*.manifest.ts`（10 份零依赖域级源）+ `codegen-ipc.mjs` 生成装配的 `ipc/channelRegistry.ts`（`83L`，`<= 25` 顶级命名空间）+ 根导出 `.` + 三大子入口（`./renderer` 零 Zod/零 Node/零 Electron、`./story-domain`、`./utils/text`）+ `workspace-paths.ts` + `fs/atomicWrite.ts` + `platform/{posixProcess,pathNormalization,macosJunkFilter}.ts` | 最底层；`channelRegistry.ts`、10 份 Manifest 与 `./renderer` 纯度由 `check-engineering.mjs` + `securitySurface.test.ts` 强制检验 |
| `@closure/native-core`（`packages/native-core/`） | Rust `napi-rs` v3 原生加速内核（Fail-Loud，零 JS 回退）：R1 `charThreeWayMerge`、R2 `repetitionRadar` + `deconPlagiarismGuard`、R3 单遍融合文风标尺/Slop6/ScreenwritingScales、R4 并行扫描/搜索/SHA-256/语义分块、R5 SIMD float32 余弦 Top-K + Cauchy 去重 + RRF；经 `.github/workflows/build-native-core.yml` 4(+2 ARM64) 平台预编译分发 | **纯原生叶包**，零运行时 JS 依赖；仅被 `desktop-agent`、`shell-core`/`storage-engine` 及 `desktop-shell` 调用；**严禁 `shared-contracts` 与 `desktop-ui`（Renderer）引入** |
| `@closure/novelai-core`（`packages/novelai-core/`） | 纯 TS/JS NovelAI 提示词、参数、inpaint/outpaint 与工作台会话纯逻辑包（`GPL-3.0-only`，替代已删除的 `studio/vendor/NovelAIPromptStudio` 与 `studio-document` 死 iframe 构建） | 零 React / 零 UI 依赖；纳入 `electron.vite.config.ts` `bundledWorkspaceDeps`，由 `desktop-shell` 与 `desktop-ui` 消费 |
| `@closure/shell-core`（`packages/shell-core/`） | **L1 无头核心基座**：`core/*` 跨宿主端口注册表（`frameGuardPort`/`hostPathsPort`/`notifyUiPort`/`mediaHostPort`/`l3RuntimePorts`/`l4MediaPorts`/`l5CreativePorts`）、`config/*`、`platform/adapter/*`（含 `headless.ts`）、`logging`/`net`/`observability`/`security/strictSecretVault`/`tools` | 仅依赖 L0；**0 `electron` 导入、0 `BrowserWindow` 引用**（Rule 22 硬锁），禁反向依赖 L2–L6 |
| `@closure/storage-engine`（`packages/storage-engine/`） | **L2 存储与索引引擎**：`fs/*`（含 `projectWatcher`）、`sync/*`（`projectCanonShards`/`projectShardMigration`/`projectShardedReader`/`localProjectRepository`）、`db/*`（`projectDatabase`/`projectScopedTables`/`workspaceSqliteConsolidation`/`researchV1ToInquiryMigration`）、`graphRag/*`、`runtime/hindsight/*` | 仅依赖 L0–L1；**0 `electron` 导入、0 `BrowserWindow` 引用**（Rule 22 硬锁），禁反向依赖 L3–L6 |
| `@closure/pi-runtime-host`（`packages/pi-runtime-host/`） | **L3 运行时宿主**：`runtime/piDurable/*`（`piTextCarrier`/`googleNative` 等）、`runtime/modelGateway/*`、`runtime/cliBridge/*`、`auth/*`、`mcp/*`、`model/*`、`ipc/*` 纯路由逻辑 | 仅依赖 L0–L2；**0 `electron` 导入、0 `BrowserWindow` 引用**（Rule 22 硬锁），经 `l3RuntimePorts` 端口反转调用 L6，禁反向依赖 L4–L6 |
| `@closure/media-research`（`packages/media-research/`） | **L4 媒体与研究引擎**：`research/*`（含 `renderCapture` 端口抽象）、`imageStudio/*`、`fs/*` 导出与媒体管线 | 仅依赖 L0–L3；**0 `electron` 导入、0 `BrowserWindow` 引用**（Rule 22 硬锁），经 `l4MediaPorts` 与 `MediaHostPort` 注入宿主能力 |
| `@closure/creative-domains`（`packages/creative-domains/`） | **L5 创作域与生态纯核**：`runtime/tavernCompat/*`、`runtime/deepInquiry/*`、`cloudSync/*`（19 个纯核心编解码/守卫/调度/镜像管理模块）、`atlas/*`、`characterGraph/*`、`decon/*` | 仅依赖 L0–L4；**0 `electron` 导入、0 `BrowserWindow` 引用**（Rule 22 硬锁），经 `l5CreativePorts` 端口反转调用 L6 窗口与沙盒能力 |
| `@closure/desktop-shell`（`apps/desktop/client/shell/`） | **L6 薄 Electron 装配壳** + 表驱动 preload（`window.closureDesktop`，严格 `<= 25` 领域命名空间）：`bootstrap/{registerHostPlatform,registerDomainPorts,domainPortAdapters,mainFeatureModules,lazyFeatureRegistry}.ts`（16 懒模块）、`lifecycle/*`、`ipc/*`（100% `defineDomainAction`，`rawGuardedIpcCount === 0`）、`platform/electronUiBindings.ts`、`cloudSync/*`（11 个 Electron 宿主装配模块）、`db/derivedIndexBus.ts` | L0–L5 全部工作区包 + `claude-cli-sdk`；唯一允许导入 `electron` 与 `BrowserWindow` 的宿主层（BS Mode 2 可平行替换） |
| `@closure/desktop-ui`（`apps/desktop/client/ui/`） | React 渲染层：编辑器 / 分场与时间线 / 关系图 / 图册 / 审校 / Agent 工作台 / Zustand store / 10 语 i18n（零僵尸 UI 包） | `shared-contracts`（优先 `./renderer` 轻量入口）+ `novelai-core`；仅经 preload `window.closureDesktop`（`ClosureDesktopApi`）调 shell |
| `@closure/desktop-agent`（`apps/desktop/agent/`） | Agent 引擎库：runLoop / 五态权限策略 / 六大统一只读门面 / 23 步写章链 / skill VM / workflow / 契约 | `shared-contracts`；经注入 seam 调 shell，零密钥/零裸 DB |
| `@closure/model-protocols`（`packages/model-protocols/`） | `UnifiedModelTransport` 统一协议底座（`unifiedTransport`/`withPolicyRetry` 编译期非幂等 `maxAttempts: 1` 与 0-chunk 流式重试/`streamErrorClassifier`/`reasoningStripper`/`portableToolSchema`/`handoffGate`）+ OpenAI / Anthropic / Gemini / NovelAI / CLI 适配 | **纯 Node**：不依赖 Electron/Fastify/dotenv，无 FS 副作用；只被 shell 调用 |
| `@closure/story-sync`（`packages/story-sync/`） | 正文→设定反哺共享逻辑（prompt 构建 / 响应解析 / patch 安全校验） | shell 执行 LLM 调用；agent 仅做校验与路由 |
| `@closure/claude-cli-sdk`（`apps/desktop/client/shell/main/runtime/cliBridge/claudeCode/sdk-runtime/`） | Claude Code CLI 桥运行子包 | 仅被 `desktop-shell` CLI 桥加载，不对外暴露 |
| `@closure/desktop-e2e`（`apps/desktop/e2e/`） | Electron 端到端与藏窗视觉验证套件 | 仅测试期消费构建/打包产物，不进生产依赖 |
| `@closure/diagnostics-worker`（`apps/diagnostics-worker/`） | 独立诊断上传边缘 Worker（与桌面端解耦） | 独立部署面，不与桌面运行时共享状态 |

## Wave 5 已落地：6 层物理子包边界（严格无环 DAG · 端口反转与 Rule 22 硬锁）

依赖方向严格遵循 **`L0 → L1 → L2 → L3 → L4 / L5 → L6`** 单向无环 DAG（`no-db-layer-inversion` 与 `no-main-process-import-cycle` 双归零）：
- **L0 基座**：`@closure/shared-contracts`、`@closure/native-core`、`@closure/novelai-core`、`@closure/model-protocols`、`@closure/story-sync`、`@closure/desktop-agent`。
- **L1 `@closure/shell-core`**（`packages/shell-core/`）：`core/*`（含 `l3RuntimePorts`/`l4MediaPorts`/`l5CreativePorts`）、`config/*`、`platform/adapter/*`（含 `headless.ts`）、`logging`/`net`/`observability`/`security/strictSecretVault`/`tools`。
- **L2 `@closure/storage-engine`**（`packages/storage-engine/`）：`fs/*`、`sync/*`（含 `projectShardedReader`）、`db/*`（`projectDatabase` + `workspaceSqliteConsolidation`）、`graphRag/*`、`runtime/hindsight/*`。
- **L3 `@closure/pi-runtime-host`**（`packages/pi-runtime-host/`）：`runtime/piDurable/*`、`runtime/modelGateway/*`、`runtime/cliBridge/*`、`auth/*`、`mcp/*`、`model/*`。
- **L4 `@closure/media-research`**（`packages/media-research/`）：`research/*`、`imageStudio/*`、`fs/*` 媒体与导出管线。
- **L5 `@closure/creative-domains`**（`packages/creative-domains/`）：`runtime/tavernCompat/*`、`runtime/deepInquiry/*`、`cloudSync/*`、`atlas/*`、`characterGraph/*`、`decon/*`。
- **L6 `@closure/desktop-shell`**（`apps/desktop/client/shell/`）：薄 Electron 装配壳（`bootstrap/{registerHostPlatform,registerDomainPorts,domainPortAdapters}.ts`、`lifecycle/`、`ipc/*`、`electronUiBindings.ts`、`preload`/`renderer`）；BS Mode 2 可用无头服务端平行替换 L6 并注入 `HeadlessPlatformAdapter`。
- **端口反转与机械护栏**：L3/L4/L5 对 Electron API 与 L6 单例的依赖全部经 `@closure/shell-core` 端口注册表（`registerL3RuntimePorts`/`registerL4MediaPorts`/`registerL5CreativePorts`）在 L6 `registerDomainPorts.ts` 集中注入；`scripts/check-architecture.mjs` **Rule 22 (`no-electron-in-headless-packages`)** 在全部 L1–L5 包零债务硬锁禁 `electron` 导入、禁 `BrowserWindow` 引用与禁向上层反向导入。
- **TS Project References**：子包已采用 `composite: true` + `emitDeclarationOnly: true`（供 `tsc -b` 与 Turbo 增量缓存），打包期由 `electron-vite` 直接内联源码并在 `electron-builder*.yml` 排除源码目录。

## 0.5.0 核心边界红线

- **渲染端零直连底层（CI AST 归零硬锁）**：`desktop-ui` 严禁直接 `import` `electron`、`node:*`、`better-sqlite3`、`@closure/native-core` 或 `@earendil-works/pi-*`（由 `scripts/check-architecture.mjs` 的 `no-renderer-forbidden-import` 归零硬锁），全部经 10 份 Manifest 生成的 `channelRegistry.ts` 与表驱动 Preload 桥 `window.closureDesktop`（`<= 25` 顶级命名空间）通信，全仓 `no-bare-ipc-handle = 0` 且 **`rawGuardedIpcCount === 0`**（100% 走 `defineDomainAction`）。
- **单源切旧铁律**：新实现（如 Rust R1–R5、`projectShardedReader`、`HostPlatformAdapter`、`workspace.sqlite`）上线同波次删净旧副本，严禁留功能等效新旧双套或零调用空壳（`ClosureComputeWorker`、旧散落 macOS 平台文件已退役）。
- **Agent 零凭据、零直连第三方模型**：`desktop-agent` 不持 apiKey、不直连第三方模型，统一经 `setGenerateTextFn`/`setExecuteToolFn` 注入 seam 由 shell 网关代理。所有凭据持久化加解密统一归口主进程 **`StrictSecretVault`**（Fail-Closed，严禁明文回传渲染进程或 iframe）。
- **Agent 错误分类与计量镜像**：`desktop-agent` 保持 provider-agnostic，禁止直接 `import` `@closure/model-protocols`；`errors.ts` 判据与词表演进须与 `model-protocols` 同步镜像（零 import ≠ 零同步）。
- **文件系统与写锁边界**：碰磁盘必过 `pathGuard`（破坏性原语绑 `assertStrictlyInside`，写入口经 `assertWritableSafePath` 串联 `00000` 示范书只读拦截）；读改写 `project.yaml` 全程包在 `withProjectLock` 内；纯读 `loadProject()` 严禁产生改名/写盘/隔离副作用（详 [storage-lifecycle-bundle-contract.md](../shell/storage-lifecycle-bundle-contract.md)）。
- **项目目录与兼容路径边界**：项目私有运行目录统一使用单源常量 `WORKSPACE_DIRECTORY_NAME = '.closure'`（全局数据根 `~/.closure/`）；`LEGACY_WORKSPACE_DIRECTORY_NAME = '.orison'` 仅限启动期迁移识别，严禁新代码写入 `.orison/`。
- **全仓向量引擎与 YAML 解析单源**：向量检索统一收敛至 `sqlite-vec`（`@photostructure/sqlite-vec`），全仓 YAML 解析统一使用 `yaml@^2.9.1`，**严禁重新引入 `@lancedb`、`apache-arrow`、`onnxruntime-web`、`js-yaml`**。
- **双轨与沙盒主进程单源裁决**：全龄/R18 双轨由主进程经 `EffectiveRatingTrack`（Fail-Closed）单源裁决；`00000` 示范书由 `showcaseExecutionPolicy.ts` 统一只读/零计费总闸裁决，绝不采信渲染端自报标志。
- **创作主循环双入口单源装配**：Leader `write_chapter` 与 UI `closureChainIpc` 必须共享单源写前装配函数 `prepareChapterChainSession`（详 [creation-loop-and-tools-contract.md](../agent/creation-loop-and-tools-contract.md)），禁止各自拼装导致 Director / 会诊 / `growth_curve` 漂移。
- **已退役架构禁回流**：历史 Auto Mode 执行引擎、`apps/server`、`apps/desktop/local-bff/`（已于 W2B 并入 `shell/main/{sync,atlas}/`）与旧独立 `runs.sqlite` 均已彻底退役移除，严禁回流；重构一律基于现行 TS `WorkflowRuntime` 与 PiDurable 1.6.0（v18）单轨运行时。

## Closure 扩展原则（不破坏边界）

- 新能力以新 agent（[prompt-yaml-contracts](../agent/prompt-yaml-contracts.md) 三处同步）、纯代码 `AgentNode` utility、六大统一只读门面扩展 `mode`/参数（严禁新增零散顶层只读工具）、新 UI slice 或派生表（经 `openManagedSqliteDatabase` / `projectDatabase.ts` 接入并登记进 `projectScopedTables.ts` 的 `PROJECT_SCOPED_SQLITE_TABLES`）扩展。
- **耐久运行库独立边界（PiDurable 1.6.0 v18 单轨）**：shell 持有项目级 `.closure/runtime/pi-durable.sqlite`（v18 含 `closure_pi_gateway_*`，旧独立 `runs.sqlite` 已于 W2A 退役），记录无法从正文重建的 intent / receipt / checkpoint / lease / outbox；经 `openManagedSqliteDatabase` 与 `MainShutdownCoordinator`（`disposeDerivedIndexBus` + `closeAllDbs`）统一关闭，**严禁 `desktop-agent` 裸持 SQLite 句柄或跨库宣称原子提交**（详 [durable-runtime](../shell/durable-runtime.md) 与 [pi-durable-runtime](../shell/pi-durable-runtime.md)）。
