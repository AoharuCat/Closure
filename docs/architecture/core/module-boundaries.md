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
| `@closure/shared-contracts`（`packages/shared-contracts/`） | 跨包唯一契约源：`ipc/channelRegistry.ts`（零依赖叶模块，`<= 25` 顶级领域命名空间）+ 根导出 `.` + 三大子入口（`./renderer` 零 Zod/零 Node/零 Electron、`./story-domain` 创作领域纯算法、`./utils/text` 文本/章节规范化与模型族 Token/UTF-8 安全切块单源锚点）+ `workspace-paths.ts` + `fs/atomicWrite.ts` | 最底层；`channelRegistry.ts` 与 `./renderer` 纯度由 `scripts/quality/check-engineering.mjs` 强制检验 |
| `@closure/novelai-core`（`packages/novelai-core/`） | 纯 TS/JS NovelAI 提示词、参数、inpaint/outpaint 与工作台会话纯逻辑包（`GPL-3.0-only`，替代已删除的 `studio/vendor/NovelAIPromptStudio` 与 `studio-document` 死 iframe 构建） | 零 React / 零 UI 依赖；纳入 `electron.vite.config.ts` `bundledWorkspaceDeps`，由 `desktop-shell` 与 `desktop-ui` 消费 |
| `@closure/desktop-shell`（`apps/desktop/client/shell/`） | Electron 主进程 + 表驱动 preload（`window.closureDesktop`，严格 `<= 25` 领域命名空间）：`registerGuardedIpc`/`defineGuardedIpcDomain`（`no-bare-ipc-handle=0`）/ `SecurityAndScopeMiddleware` / `StrictSecretVault` / `ssrfPinnedTransport`（纯协议+跨源剥凭据重定向传输） / `projects.db` + 单项目 `project.sqlite` + `DerivedIndexBus` + `SharedEmbeddingCache` + `sqlite-vec` / 原 `local-bff` 已解散并入 `main/{sync,atlas}/`（`project.yaml`/章节 `.md`/`story-memory.yaml`/图册与字段同步桥）/ `pathGuard` / logger / 模型网关 / PiDurable 1.6.0 v18 宿主 | `shared-contracts` + `model-protocols` + `novelai-core` + `story-sync` + `desktop-agent` + `claude-cli-sdk` |
| `@closure/desktop-ui`（`apps/desktop/client/ui/`） | React 渲染层：编辑器 / 分场与时间线 / 关系图 / 图册 / 审校 / Agent 工作台 / Zustand store / 10 语 i18n（零僵尸 UI 包） | `shared-contracts`（优先 `./renderer` 轻量入口）+ `novelai-core`；仅经 preload `window.closureDesktop`（`ClosureDesktopApi`）调 shell |
| `@closure/desktop-agent`（`apps/desktop/agent/`） | Agent 引擎库：runLoop / 五态权限策略 / 六大统一只读门面 / 23 步写章链 / skill VM / workflow / 契约 | `shared-contracts`；经注入 seam 调 shell，零密钥/零裸 DB |
| `@closure/model-protocols`（`packages/model-protocols/`） | `UnifiedModelTransport` 统一协议底座（`unifiedTransport`/`withPolicyRetry` 编译期非幂等 `maxAttempts: 1` 与 0-chunk 流式重试/`streamErrorClassifier`/`reasoningStripper`/`portableToolSchema`/`handoffGate`）+ OpenAI / Anthropic / Gemini / NovelAI / CLI 适配 | **纯 Node**：不依赖 Electron/Fastify/dotenv，无 FS 副作用；只被 shell 调用 |
| `@closure/story-sync`（`packages/story-sync/`） | 正文→设定反哺共享逻辑（prompt 构建 / 响应解析 / patch 安全校验） | shell 执行 LLM 调用；agent 仅做校验与路由 |
| `@closure/claude-cli-sdk`（`apps/desktop/client/shell/main/runtime/cliBridge/claudeCode/sdk-runtime/`） | Claude Code CLI 桥运行子包 | 仅被 `desktop-shell` CLI 桥加载，不对外暴露 |
| `@closure/desktop-e2e`（`apps/desktop/e2e/`） | Electron 端到端与藏窗视觉验证套件 | 仅测试期消费构建/打包产物，不进生产依赖 |
| `@closure/diagnostics-worker`（`apps/diagnostics-worker/`） | 独立诊断上传边缘 Worker（与桌面端解耦） | 独立部署面，不与桌面运行时共享状态 |

## 0.5.0 核心边界红线

- **渲染端零直连底层（CI AST 归零硬锁）**：`desktop-ui` 严禁直接 `import` `electron`、`node:*`、`better-sqlite3` 或 `@earendil-works/pi-*`（由 `scripts/check-architecture.mjs` 的 `no-renderer-forbidden-import` 归零硬锁 + `no-cross-package-relative-escape` 精确指纹棘轮在 `pnpm verify` 强制阻断），全部经 `channelRegistry.ts` 声明的表驱动 Preload 桥 `window.closureDesktop`（严格 `<= 25` 顶级领域命名空间）通信，全仓 `no-bare-ipc-handle = 0`（统一走 `registerGuardedIpc` / `defineGuardedIpcDomain` 与 `SecurityAndScopeMiddleware`，详 [security-vault-sandbox-contract.md](../shell/security-vault-sandbox-contract.md)）。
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
