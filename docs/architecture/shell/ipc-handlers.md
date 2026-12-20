# IPC 层 — Electron 单源注册、安全守卫与 Agent→Shell 工具通道（Closure 0.5.0+）

> Closure `@closure/desktop-shell` 的 renderer↔main IPC 与 Agent→Shell 工具执行契约，**0.5.0 已全量落地（含原方案 B `WS-1`～`WS-4`，2026-11-24）**。凡涉及 IPC 安全面、凭据、沙盒或双轨裁决，必先同读 [security-vault-sandbox-contract.md](security-vault-sandbox-contract.md)；凡涉及 Agent 六大统一只读门面、五态权限与写章主循环闭环，必先同读 [../agent/creation-loop-and-tools-contract.md](../agent/creation-loop-and-tools-contract.md)。
>
> **冲突裁决原则**：本契约全部条目均已于 0.5.0 全量落地，遇到任何历史遗留路径时一律以本契约为准，不得回退到旧实现。

---

## 1. 四处同步契约（`channelRegistry.ts` 单源注册）

新增或变更任何 renderer↔main 通道必须四处严格同步：

| # | 层 | 文件 | 职责 |
|---|---|---|---|
| 1 | **单源注册表** | `packages/shared-contracts/src/ipc/channelRegistry.ts` | 零依赖叶模块（严禁引 `zod`/`node:*`/barrel）；声明 `preloadPath`（`<namespace>.<method>`）、`topLevelKey`（严格 `<= 25` 个领域命名空间，`PRELOAD_MAX_TOP_LEVEL_KEYS = 25`）、`channels`、`transport`、`domain`、`risk`（`read`\|`write`\|`billing`\|`privileged`）、`mainFrameOnly`、`sandboxPolicy`（`allow`\|`deny-showcase-write`\|`deny-showcase-billing`\|`allow-global-in-sandbox`——`00000` 示范窗下允许改全局配置/登录/下载本地工具，仍严禁写项目文件或触发付费写章/生图） |
| 2 | **契约类型** | `packages/shared-contracts/src/ipc.ts` & `contracts/*.ts` | `desktopIpcSchema` + Preload API TS 接口 + Zod 请求/响应 DTO |
| 3 | **表驱动 Preload 桥** | `apps/desktop/client/shell/preload/index.ts` | 由 `channelRegistry.ts` 单源表驱动构建 `window.closureDesktop`（`buildDesktopApiFromRegistry` + Fail-Closed `assertExposedSurfaceMatchesRegistry`，放弃旧 345 平铺兼容键）；push 订阅返回精准 `removeListener(listener)`（严禁 `removeAllListeners`） |
| 4 | **Main Handler + 安全面门禁** | `apps/desktop/client/shell/main/ipc/*Ipc.ts` + `test/securitySurface.test.ts` | **W2/W3B/W4/Batch 2 生效状态**：全仓 `no-bare-ipc-handle = 0` 硬锁，统一走 `main/security/guardedIpc.ts` 的 `registerGuardedIpc` / `defineGuardedIpcDomain`（自动绑定 `requireCurrentMainFrame(event)`）且 `securitySurface.test.ts` + `cocreationKernelIpc.test.ts` 100% 绿灯；`defineGuardedIpcDomain(...).handleScoped()` 接入的 `SecurityAndScopeMiddleware` 四门洋葱管线已通过 **`cocreationKernelIpc.ts`（26 条 `cocreation:*` 通道，在既有 25 顶级命名空间内）生产挂载**，前端 UI 通过 `shared/api/cocreationKernel.ts` 与 `features/cocreation/**` 接入消费，其余既有业务 handler 继续按域分阶段替换 |

- **历史兼容键护栏**：内部老用户兼容字段（如配置/环境变量级遗留键）遵循 [../i18n/multilingual-contract.md](../i18n/multilingual-contract.md) 与 [data-model.md](data-model.md) 的兼容约定；新通道与新类型统一使用 `@closure/*` / `closure:*` / `agent:*` 命名，不再新增 `orison` 命名。

---

## 2. 通道分类、注册聚合与安全基线

- **通道形态**：`invoke`（查询与受控变更）、`send`（窗口控制/shell 打开/关闭确认）、`push`（`agent:stream-event`、`tool:event`、`update:event`、`app:before-close`、`file:changed`、`window:material-changed` 等）。
- **注册聚合**：`main/index.ts` `registerAllIpc()` 以 `ipcRegistered` 守卫保证每个 `register*Ipc()` **恰好执行一次**；需窗口句柄的注册器统一注入 `getMainWindow` 懒解析器。0.5.0+W3B 已注册全量模块覆盖：`project` / `showcaseSandbox` / `manuscriptExport` / `sourceLifecycle` / `credits` / `scenePlan` / `promiseWorkspace` / `characterGraph` / `atlasWorkspace` / `atlasSyncConflictInbox` / `atlasEcosystem` / `window` / `config` / `embeddingSettings` / `rerankerResources` / `localLlamaResources` / `modelProvider` / `sdkNwm` / `chatGPT` / `openRouter` / `modelCliDiscovery` / `modelCliProbe` / `modelGateway` / `agyBridge` / `agyTextAgent` / `usage` / `enhancedGenerationRuntime` / `storySync` / `fieldSync` / `task` / `asset` / `imageStudio` / `visualDirector` / `log` / `update` / `git` / `safeDelete` / `agent` / `workbench` / `sourceUpdates` / `mcpEntry` / `research*` / `closureCraft` / `craftKbAndPresetHub` / `cocreationKernel` / `closureIndex` / `closureChain` / `settingMd` / `cardSchema` / `authorProfile` / `researchConfig` / `lint` / `world` / `worldSimV2` / `inboxAttachment` / `material` / `craft` / `decon` / `deepInquiry`。
- **窗口与文件系统安全基线**：主窗口由 `createHardenedBrowserWindow` 创建；磁盘读写/删除/导入统一受 `pathGuard`（`assertSafePath` / `assertStrictlyInside` / `assertWritableSafePath` / `TransientFileGrant`）、`safeDeleteCoordinator` 与 `showcaseExecutionPolicy` 约束（详 [security-vault-sandbox-contract.md](security-vault-sandbox-contract.md)）。
- **只读批量文件遍历规则**：`list_files` / `search` 遇符号链接（含 Windows junction，`lstatSync().isSymbolicLink()`）一律不列不钻；界内判定单源 `isSafePath(projectDir, target)`；遍历不可读项跳过并记 `metadata.skipped`。

---

## 3. 错误返回契约与租约双车道

### 3.1 两类错误返回
- **模式 A（预期内用户失败）**：返回判别联合 `{ ok: true; ... } | { ok: false; error/reason: ... }`，不裸抛至渲染端；内部统一 `logger.warn`。
- **模式 B（不变量违反）**：路径逃逸、`ShowcaseSandboxReadonlyError`、指纹/源漂移不变量等直接抛出。
- **结构化 `reason` 二分**：下游做 `===` 匹配的维持稳定英文机读码；纯展示文案注明不可作等值判断。

### 3.2 per-project 双车道租约闸（`agentIpc.ts`）
- **Leader 互斥车道**：`acquireProjectRun(projectKey, sessionId)` 返回幂等 release 句柄（`refCount` 重入），覆盖 `agent:stream-message`、`closure:run-chapter-chain`、`closure:resume-chapter-chain`、`closure:re-extract-chapter`、`agent:execute-skill`、`agent:compact-session`。链入口租约 ID 唯一化 `${CHAIN_RUN_LEASE_ID}:${randomUUID()}`，resume 用真实 `sessionId` 重入；`streamAbortControllers` 用 `Map<sessionId, Set<AbortController>>`。
- **BG 并存车道**：`MAX_BG_PER_PROJECT = 3`，不计入 `isProjectRunActive` 口径，不阻塞 UI 生成按钮；与链租约并存。
- **结构化拒绝族**：`project_run_active|heldBy=...`、`session_run_active`（不发 error 事件防清流占位）、`chain_run_active|heldBy=...`、`bg_capacity|heldBy=`。
- **`delete-session` 级联与链 stub 守卫**：双分支校验 `isChainStubSessionUnderActiveRun`（租约 `stubSessionId` 回填 + `lease.sessionId === id && agentName ∈ STUB_CHAIN_AGENT_NAMES`）；`collectChildDescendantIds` 仅级联 `sessionRole === 'child'`，**绝不级联 `fork`**。

---

## 4. 会话复水、暂停检查点与中断恢复（0.5.0 P2-2/P2-3 已落地）

### 4.1 `agent:get-session` 契约
- **当前暂停审阅只读投影（`currentChapterReview` / `currentChapterReviewUnavailable`）**：只读 SQLite 快照（不打开 native host、不 reconcile/claim/写盘），仅由当前 primary session 的 native checkpoint 指针及同 run/revision/hash 版本投影；缺失/损坏且已证原生归属时返回 `currentChapterReviewUnavailable`，UI 不得从旧工具消息复活审阅。
- **规划暂停与中止语义（P2-2）**：
  - `currentChapterReview.ts` 放宽 `brief` / `planEscalate` 阶段对 `chapterId` 的强依赖，按 `episodeId` 承载（未定稿/未分章前亦可投影可操作升级/修改规划卡）；
  - 认可合法的 `unanswered + domain-wait` paused director 根（与 U4 `allowUnansweredChapterLocalRoot` 对齐）；
  - 父会话 `cancelled = 1` / `aborted` 时返回明确的「该会话已中止」结构化原因，不再折叠为泛化 `unavailable`。
- **附带持久化检查点进度（P2-3）**：
  - `agent:get-session` 直接从 `pi-durable.sqlite` 的 `closure_pi_chapter_checkpoints` 读取并附带当前 run 的检查点进度字段（如 `completedNodes`、`currentNodeId`、`status`、`runId`、`revision`），喂给渲染端 `hydrateChainModelProjection`，确保冷重启后 `ChainRunCard` 准确恢复已完成节点数与「继续写章（从第 N 步续跑）」入口（不再退化为 `0/23 重试`）。

### 4.2 `agent:recover-interrupted-work` 权限前置校验（0.5.0 P2-3）
- 入口先经 `registerGuardedIpc` 主帧 + `assertNotShowcaseSandboxBilling` 沙盒门禁，按 `bg-task` → `decon`/`craft-distill`/`deep-inquiry`/`deep-read` → `chapter-chain` → `dialogue-turn` 优先级恢复。
- **同步前置权限校验**：对需写盘/链执行的 `chapter-chain` 等条目，入队前必须**同步校验**目标会话当前 `execution` / `auto` 权限；权限不足时**禁止提前 `resumedIds.push`**，应返回结构化权限不足原因（供 UI 在 `discussion` 态对齐 U4 回落发送合法讨论态续跑指令，或保留横幅并给出切执行态提示，杜绝点击「继续」静默消失）。

---

## 5. Agent→Shell 工具执行通道（`toolExecution.ts`）与 0.5.0 闭环

Agent 工具调用统一走 `toolExecution.ts`（`handleToolExecute`：`assertSafePath` → 查表 → 权限与 `readContext` 门禁 → `throwIfAborted` 前后各一次 → `main/ipc/toolHandlers/*`），非 `ipcMain.handle`。

### 5.1 权限、`readContext` 门禁与反静默返空
- **五态权限守卫**：遵循 `SessionPermissionMode`（`discussion` / `execution` / `readonly` / `suggest` / `auto`）；执行态严格核验 `scope.targets` + `scope.tools`（`workbenchExecutionSuccessor` 单源 `normalizeWorkbenchScopeForRequest`）；`execution` 与 `auto` 对 Director 落盘及 E9 `applyStorySyncFeedback` 授权对等，严禁互斥死锁；`write_file` 禁止直写 `chapters/**`、`settings/**`、`project.yaml`。
- **过滤显式报原因（禁静默返空）**：
  - `list_files` / `search`（`toolHandlers/fileHandlers.ts`）遇到 `readContext` 作用域过滤时，**严禁静默返回空数组**；必须返回结构化过滤原因与受限说明，避免模型误判资产不存在。
  - 在合格作者态下放行作者自建的 `research/`、`materials/`、`references/` 考据参考文件读取与列举（防剧透隔离仅锁未来未写章节正文）。
- **`source-changed` 完整透传**：
  - `toolExecution.ts` 命中 `readContext` 源变更（`project.yaml` 版本/大纲/章节/卡变更致 `factsHash` 失配）时，**完整透传 `read-context-unavailable:source-changed` 原因码**及重绑指令，指引模型停止并行盲试并调用 `ask_author(readContextChoices)` 重新绑定阅读范围。

### 5.2 六大统一只读门面委托与写后回流工具
- **六大统一只读门面扩展 `mode` 委托**：Shell 侧底层 handler 支撑 Wave 6 六大门面的扩展 `mode`（零新增顶层散只读工具，严禁恢复 `overview_read`/`character_graph_read`/`story_decisions_read` 等幽灵名）：
  - `recall_story`：`entry`/`entries`（按 ID/类型批量全文读设定卡）、`relationship_graph`（全量人物关系图）、`materials`（列/读 `research/`、`materials/`、`references/`）、`chapter_archive`（读 `.closure/chapter-archive/` 章研究档案，WS-4）；
  - `inspect_plot`：`overview`（项目总览/`creative_brief`/`genre_tags`）、`episodes`（完整 `episode_outlines`）、`decisions`（完整 `story_decisions` ADR）；
  - `inspect_world`：`writing_rules`（当前完整 `writing-rules.json` + `style.md` + 世界宪法）、`world_sim`（SQLite `closure_world_sim_*` 暗流与时钟，WS-4）；
  - `read_chapters` / `inspect_atlas` / `search_craft`（含 `catalog`/`read`）沿既有门面扩展，不拆零散顶层读工具。
- **`fieldSyncIpc` 与关系图回流**：
  - E1 关系增量写后走受控 `relationship_graph_apply` 原生命令通道安全回流至 `project.yaml` 的 `relationship_graph`，不再被 `fieldSyncIpc` 的 `native-command-required` 硬拦形成数据孤岛。
- **`closure:re-extract-chapter` 与 `sync_chapter_state`、`review_existing_chapter`**：
  - `closure:re-extract-chapter`（`closureChainIpc.ts`）：链外单章衍生状态重提取（`registerGuardedIpc` + `billing` 沙盒门禁 + per-project 租约）；必须与主链 E 段等价（接入 `publishWorldGeneration`、终稿 Lint 账、`runArcAuditPostSettle`），严禁静默降级跳过。
  - **`sync_chapter_state`**：面向 Leader 的工具入口，复用 `reExtractChapter` 单源引擎，供 Leader 在 `chapter_write` / `rewrite_passage` / `run_audit_rescue` 后一键回流五轴世界状态、伏笔、成长弧、章摘要、出场账、StorySync 与 Atlas。
  - **`review_existing_chapter`**（WS-4）：面向已落盘章节的独立重审入口，单跑 `Reader-Audit + Lint` 返回结构化改稿清单，不强迫重跑整条 23 步写章链。

### 5.3 `projectFileIpc.ts` 编辑器手改写盘回流契约
- `project:write-file` 在 `withProjectLock` 内执行 `snapshotToLocalHistory` → `registerSelfWrite` → `atomicWriteFileSync` → 章路径调用 `markImportedChapterStaleNoLlm` 降档 mention 账与标 stale。
- **补齐 `DerivedIndexBus` 增量发布、SDK-NWM 刷新与 `project.sqlite` 持久化 `stale` 标记（3A）**：
  - 编辑器常规章节/设定保存与导入（含 `projectFileIpc.ts` 与 `projectMetaIpc.ts:project:import-docx`）通过懒动态导入 **`publishDerivedSourceFileBestEffort`** 接入 **`DerivedIndexBus.publish()`**（实算双轨 `ratingScope`，排除 `00000`，内置 `embedTexts`）；
  - 编辑器手改章节正文落盘后，与 `chapter_write` / `rewrite_passage` / `AuditRescue` 四路径对齐，**统一补调 `scheduleBestEffortSdkNwmPostWriteRefresh` 与 `reportChapterFileWritten`**；
  - 章节 `derivationStale` 状态统一持久化至 **`project.sqlite:chapter_derivation_state`**（不再脏写 Git 跟踪的 `project.yaml`，读路径兼容旧字段，见 [storage-lifecycle-bundle-contract.md](storage-lifecycle-bundle-contract.md) 与 [data-model.md](data-model.md)），确保冷重启后右下角通知提示与 Leader 写前/对话提醒均能准确感知未同步章节。

### 5.4 工具输出与 `toolMeta` 纪律
- `result.output` 为双受众文案（模型 + 用户卡片）：保持自然中文语义，不泄露实现标识符；新增工具 ID 须同步 UI `toolMeta` 与 10 语 i18n 键（见 [../i18n/multilingual-contract.md](../i18n/multilingual-contract.md)）。

---

## 6. `generate` 缝共同拦截、网关韧性与窗口材质

- **`generate` 缝共同拦截**（`modelGatewayIpc.ts`）：流式与非流式两 handler 均在 `resolveModel` 之后第一行调用共同下沉拦截（如 `resolveImageParts`）；防环依赖统一经 `installXxxCore(deps)` 由 `agentIpc` / `main/index.ts` 装配；无相关 part 须零拷贝返回原引用；`call_id` 于回退环外生成恰一次供所有 attempt 共享。
- **模型网关与 `UnifiedModelTransport` 韧性门（0.5.0 / W2 现状）**：
  - **统一传输底座与出网守卫现状（0.5.0 诚实口径）**：`packages/model-protocols/src/` 已完成 `UnifiedModelTransport`（`createUnifiedModelTransport`）/ `withPolicyRetry`（编译期锁定非幂等 `maxAttempts: 1` 与 0-chunk 流式重试限制）/ `streamErrorClassifier` / `reasoningStripper` / `portableToolSchema` / `handoffGate` 净室底座与单测闭环（存量旧模型 Provider 迁移延后至 0.5.0 之后）；出网侧 MCP `scopedFetch.ts` 已在生产接入 `ssrfPinnedTransport` TCP 建连级 IP 钉死，外部下载与模型制品走 `VerifiedArtifactDownloader` / `artifactStore.ts`（每跳 `assertPublicHttpUrl` DNS 预检 + `systemFetch`，仅 `artifactStore.ts` 非 Electron Node 回落走 `createPinnedHttpsRequestTransport`），`systemFetchGuarded` / `openPinnedHttpsGetRequest` 存量外呼迁移同延后至 0.5.0 之后（详 [security-vault-sandbox-contract.md](security-vault-sandbox-contract.md) §3.4 & §4）。
  - **熔断门**（`circuitBreaker.ts`）：在 `resolveModel` 后按 `{ keyId, modelId }` 计账（60s 窗 5 次 eligible 失败开断，60s 冷却半开探针）；`producedDelta` 直抛不计数；网关内部异常降级放行不阻主流程。
  - **废除文本月度金额预算硬线**：按 2026-11-21 硬契约（见 [security-vault-sandbox-contract.md](security-vault-sandbox-contract.md) §4.3），**原 `budgetGate` / `budgetHardCny` / `budgetSoftCny` 文本月度金额拦截门已彻底废除**，仅保留纯查看用的本地 Token/用量统计；严禁在网关或设置页复建文本金额硬拦截。
  - **非幂等生图与 `stopAnlas`**：视觉生图已移除本地人为自动等待/冷却间隔（`DEFAULT_IMAGE_INTERVAL` 归零），但严守 `imageAttemptPolicy: 'single-dispatch'` / `maxAttempts: 1`、`reserveImageConnection` 单连接与 `unknownOutcome` 防重扣锁、以及 NovelAI `stopAnlas` 真余额 Fail-Closed 硬闸。
- **窗口材质通道**（`window:get-material-state` / `window:material-changed`）：解析单源 `main/windowMaterial.ts`，仅在有效解析结果变化时广播；读盘偏好逐键钳制回默认值，渲染端只写 `html[data-material]`。

---

## 7. 验证命令

```bash
pnpm --filter @closure/desktop-shell exec vitest run test/securitySurface.test.ts
pnpm --filter @closure/shared-contracts typecheck
pnpm --filter @closure/desktop-shell typecheck
```
