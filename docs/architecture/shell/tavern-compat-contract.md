# Closure 酒馆预设与插件兼容内核（`tavern-compat`）持久硬契约

> **权威源**：`tavern-compat-architecture-rfc.md`（v1.4）｜**单源契约**：`packages/shared-contracts/src/contracts/tavernCompat.ts`、`packages/shared-contracts/src/ipc/channelRegistry.ts`  
> 凡修改 `tavern-compat` 契约、L1 编译、本地决策矩阵、L2/L3 沙盒桥接、外网白名单、项目绑定或工作台 UI，动笔前必读本契约，违反任意红线不得合入。

---

## 1. 零内置合规边界与免责门禁（R1 / R3）

1. **零内置原则**：Closure 仓库、打包产物、示范书（`00000`）与任何内置源中 **0 个**社区预设、破限文本或第三方脚本；全部资产仅由用户自主导入。
2. **双段免责落库**：首次解锁 `tavern-compat` 模块与每次导入独立/预设内嵌可执行 JS 脚本，必须经用户显式确认并将 `{ scope, targetId, sha256, disclaimerVersion, acceptedAt }` 持久化至 `<userData>/tavern-compat/disclaimer-receipts.json`；未确认前 Fail-Closed 拒绝执行。
3. **默认双关与 `00000` 硬禁**：`TavernProjectBinding.enabledTracks` 恒默认 `{ allAges: false, r18: false }`；`00000` 示范书永久禁导入、禁启用、禁沙盒实例化、零写盘、零计费。全龄/R18 严格走主进程 `EffectiveRatingTrack` 单源裁决，绝不信任渲染端传入标志。

---

## 2. 凭据盲注、项目级硬隔离 × 混合沙盒与出网守卫（R3 / R8）

1. **凭据零可见与盲注**：
   - `StrictSecretVault` 明文 API Key、OAuth Token、敏感 `customHeaders` 与真实上游 Host **永不进入**任何沙盒 DOM/JS、虚拟桥接或白名单外网代理。
   - 请求入沙盒前强制脱敏并改写目标为虚拟桥接域 `closure-tavern-bridge.internal`；沙盒改写回传后主进程**二次安检**：无条件丢弃沙盒篡改的 Host / Authorization / Cookie / 凭据头，再盲注真实密钥仅发往用户配置 Provider Endpoint，响应 SSE/JSON 流逆序回灌沙盒解包还原。
2. **项目级硬隔离 × 混合沙盒（Hybrid Isolation）**：
   - 全局库 `<userData>/tavern-compat/{presets,scripts,regex,plugin-defaults,routing-cache}/` 仅存只读资产与预编译缓存；项目运行态严格物理隔离于 `<userData>/tavern-compat/project-state/<projectId>/<scriptId>/` 与独立 Electron `partition`，切书、关窗、进 `00000` 或 `will-quit` 时**强制销毁**全部活跃沙盒实例。
   - 项目轻量绑定落 `<project>/.closure/tavern-binding.json`（纳入 `.gitignore` 与 `COPY_EXCLUDED_PATHS`，不污染正文 Git 历史）。
   - 项目内默认共享项目级隔离 `WebContentsView`（`nodeIntegration: false`、`contextIsolation: true`、`sandbox: true`、`webviewTag: false`、零 Closure Preload），保障协同提示词/传输脚本互通；勾选入 `isolatedScriptIds` 的插件拆入独立隔离舱（Isolated Lane `WebContentsView`）走主进程有序洋葱流水线，单舱崩溃独立熔断。
3. **外网默认全阻断与按「插件 × 域名」白名单**：
   - 沙盒 `webRequest` 默认阻断除 `closure-tavern-bridge.internal` 外的一切 `http(s)://` / `ws(s)://` 出网。
   - 仅当 `(projectId | '*', scriptId, hostname)` 获用户显式批准（`allow_once` / `allow_permanent`）且通过 SSRF 公网校验（严拒 loopback / RFC1918 / link-local / metadata IP），才经主进程无凭据洁净 `fetch` 代理（带超时与响应体积上限）；记住 `deny_permanent` 防弹窗轰炸。

---

## 3. 四类插件分层处置与原生重合软劝退（R9）

| 分层 (`TavernPluginTier`) | 典型范围 | 处置红线 |
| :--- | :--- | :--- |
| **`class1_transport`** | 传输层/虚拟 `fetch`/三协议 SSE 流式解包/脱敏/Canvas 分页 | **一等公民**：完整保障盲注桥接、Canvas 2D、`oai_settings` 镜像、原版配置抽屉与按需独立隔离舱 |
| **`class2_prompt_rewrite`** | 提示词预设、`regex_scripts`、发包前后改写与急救微脚本 | **一等公民**：1:1 ST `PromptManager` + 精简 TavernHelper 事件/按钮/Slash + 7 角色冲突矩阵 |
| **`class3_complementary`** | 无核心重合的互补小插件（如服装/道具辅助） | **常规沙盒放行**：标准隔离沙盒挂载，不做特化私有接口适配 |
| **`class4_native_overlap`** | 6 类原生重合：`memory_rag` / `world_map` / `state_var_db` / `outline_structure` / `image_gen` / `auto_rewrite` | **明确不管、不背兼容债**：导入期 0-LLM + 决策模型识别并温和劝退指向 Closure 原生能力（不强硬封杀，用户自担失效风险）；仅吸收算法思路至原生实现 |

---

## 4. 8 条 IPC 单源注册与 Preload / 包体红线（R4）

全部 8 条 `tavern-compat:*` 通道复用既有 `topLevelKey: 'settings'`（`domain: 'config-preferences'`、`mainFrameOnly: true`），严守 **`channelRegistry.ts <= 800L`**、**`PRELOAD_MAX_TOP_LEVEL_KEYS === 25`**、`browser-index.ts` 仅 `export type *`（零首屏 Zod 副作用）与 `React.lazy` 工作台懒加载：

| Preload (`settings.*`) | Channel | Transport | Risk | SandboxPolicy |
| :--- | :--- | :--- | :--- | :--- |
| `tavernQuery` | `tavern-compat:query` | `invoke` | `read` | `allow-global-in-sandbox` |
| `tavernMutateAsset` | `tavern-compat:mutate-asset` | `invoke` | `write` | `deny-showcase-write` |
| `tavernSaveProjectBinding` | `tavern-compat:save-binding` | `invoke` | `write` | `deny-showcase-write` |
| `tavernCompileMatrix` | `tavern-compat:compile-matrix` | `invoke` | `read` | `deny-showcase-write` |
| `tavernSandboxPanel` | `tavern-compat:sandbox-panel` | `invoke` | `privileged` | `deny-showcase-write` |
| `tavernTriggerButton` | `tavern-compat:trigger-button` | `invoke` | `write` | `deny-showcase-write` |
| `tavernResolveAllowlist` | `tavern-compat:resolve-allowlist` | `invoke` | `privileged` | `deny-showcase-write` |
| `onTavernEvent` | `tavern-compat:event` | `event` | `read` | `allow` |

> 全部主进程处理器必经 `registerGuardedIpc` + `requireCurrentMainFrame` + `assertNotShowcaseSandboxWrite` + `assertSenderBoundToProject`（项目级通道）。

---

## 5. 7 角色冲突矩阵、四层正交主权与统一拒答升级（R2 / R5 / R6 / R7）

1. **原始词条零改写**：原版 ST 预设 `prompts[]` 与 `prompt_order[]` 100% 原字节封存（保排序、微脚本与扩展字段）；外置生成 `TavernRoleRoutingMatrix`（键控 `sha256(presetSha256 + writingRulesSha256 + closurePromptVersion + rubricVersion)`，支持词条哈希增量重算）。
2. **7 角色原型与不可替换硬骨架**：
   - 7 角色：`prose_writer`、`leader`、`planner_director`、`deep_researcher`、`review_auditor`、`writer_research`、`structured_extractor`。
   - 4 态动作：`skip`、`add_conditional`、`overlay`、`replace`；`protected_core` 永不可被 `replace`，`replacesSlots` 严格收敛于该角色 `negotiable_slots` 白名单；**`writer_research` 与 `structured_extractor` 永久禁 `replace`**。
   - `prose_writer` 默认 `tavern_auto_yield` 静音冲突软块（`camera.D1–D8` / `anti_ai_slop` / `intimacy_subpack` 等）并自动派生 `review_auditor.relaxedAuditDimensions`；写章 Phase 2 切纯正文直出并由挂件分离器剥离 `<think>`/`<scene_status>`/`<mini_theater>` 等非正文块。
3. **决策模型与 KV-Cache 守恒**：
   - `decisionPurposeSchema` 扩展 `'preset-routing'` 与 `'scene-gate'`，严格走 `type: 'choice'`（兼容 `choice-only` 资格校验），优先本地 `llama-systemone`，不可用时无缝降级 0-LLM 规则分类器。
   - 仅 `add_conditional` 词条在发包前走单次 `scene-gate` 注入末条 `user` 前 `depth=1` 动态区，静态系统前缀零击穿。
4. **执行模式、分轨默认档与统一拒答升级（`enhancedGeneration.ts`）**：
   - `enhancedExecutionModeSchema` 扩展为 `'tvd' | 'tagged-direct' | 'tavern-compat'`，附可选 `tavernEscalationFallback?: 'none' | 'tagged-direct' | 'tvd'`；分轨默认值分别为**全龄轨 `all_ages = 'tagged-direct'`**（`safetyRefusalFallback: true`, `postGenerationTagging: false`）与**成人轨 `r18 = 'tavern-compat'`**（`safetyRefusalFallback: true`, `postGenerationTagging: true`）。
   - `on_refusal_escalation` 经 0ms `SafetyRefusalSignal` 快筛 + `GoalVerdict { completed: boolean }` 语义复核捕获软/硬拒答：**拦截失败稿绝不写入正式历史（切断 Refusal Contagion）**，再按序升级重试并保持真实 `modelRef`/`keyId` 与独立计费透明。

---

## 6. 社区宽容契约、L1/L2/L3 通用增强、安全体检与生产闭合（2026-12-13）

1. **宽容社区 Schema 与 `TavernProjectBinding` 局部覆写（`tavernCompatCore.ts`、`presetParser.ts`）**：
   - 导入解析经 `stripUtf8Bom` 去 UTF-8 BOM 并由 `nullToUndefined` / `lenient*Schema` 将社区预设常见 `null` / `<= 0` 安全归一为 `undefined`（同时严守 `isForbiddenProtoKey` 防原型链污染）。
   - `TavernProjectBinding` 单源新增 5 项项目局部覆写（严禁回写修改全局只读预设）：
     - `inlineCustomPrompt`（`{ enabled, content, role?, updatedAt? }`，默认关闭留白、严格零内置内容）；
     - `promptEnabledOverrides`（按词条 `identifier` 覆写开关）；
     - `regexDisabledOverrides`（按正则脚本 `id` 覆写禁用态）；
     - `macroVarOverrides`（覆盖 `setvar`/`getvar`/`xbgetvar`/`getglobalvar` 变量值）；
     - `agySanitizeJailbreakMarkers`（默认 `true`，仅在编译副本软脱敏已知触发 AGY 拒答标记，不改原始资产）。
2. **L1 通用契约增强（`regexSafety.ts`、`regexEngine.ts`、`macroEngine.ts`、`promptManager.ts`）**：
   - **线性 ReDoS 静态分析**：`isRedosSuspect` 采用栈式线性分析，拦截嵌套重复量词、重叠分支交替与相邻无界通配，同时放行合法定界否定类、前瞻扫描、`\s*[\s\S]*?` 及闭合标签定界的社区正则。
   - **AIOutput `markdownOnly` 双通道分流**：非 Prompt/Markdown 常规 `AI_OUTPUT` 后处理开启 `includePureCleanMarkdownOnly` + `extractHtmlCardsToSideNotes`，经 `isHtmlCardRegexReplacement` 通用特征分类：纯文本清洗/解包规则直作用于正文，HTML/CSS 卡片模板抽入 `extractedHtmlCards` 侧注而绝不污染正文。
   - **标准 ST 宏补齐与 `setvar` 副作用守恒**：补齐 `{{// ...}}` 平衡注释、`{{trim}}`、`{{setglobalvar}}`/`{{getglobalvar}}`/`{{xbgetvar}}`/`{{incvar}}`/`{{decvar}}`/`{{pick}}`/`{{roll}}`、`{{lastmessage}}`/`{{newline}}`/`{{original}}` 等标准宏；`promptManager.ts` 对被路由跳过但含 `VARIABLE_MUTATING_MACRO_RE`（`setvar`/`addvar`/`incvar`/`decvar`/`setglobalvar`）的词条仅求值副作用并丢弃输出文本，守恒后续宏状态。
3. **L2/L3 通用沙盒增强与第 1 档导入安全体检（`shimBootstrap.ts`、`tavernHelperShim.ts`、`sandboxLaneBridge.ts`、`sandboxPanelController.ts`、`anthropicEnvelopeBridge.ts`、`blindFetchBridge.ts`、`carrierAttemptPrep.ts`、`presetExtensionDetector.ts`）**：
   - **第 0 档 `globalThis.TavernHelper` 冻结子集 + 词法 `scriptId` + 就绪屏障**：向沙盒暴露冻结 `TavernHelper` 稳定子集（`getScriptId`/`substituteParams`/`getChatMessages`/`setChatMessages`/`getVariables`/`replaceVariables`/`getPreset`/`setPreset`/`updatePresetWith`/事件/按钮/Slash）；通过 `wrapWithScriptId` 包装 `setTimeout`/`queueMicrotask`/`requestAnimationFrame` 保异步词法 `scriptId` 归属，并由 `sandbox:ready` 信号建立加载就绪屏障。
   - **Anthropic 无损 ST 信封桥接 & Base64 流式分块**：`executeBlindOnionBridge` 默认在 `anthropicEnvelopeMode !== 'raw'` 下经 `toAnthropicStEnvelopeBody` 将 `/v1/messages` 封入 ST `/api/backends/chat-completions/generate`（`chat_completion_source: 'claude'`），经沙盒改写后再由 `restoreAnthropicWireBodyFromStEnvelope` + `mergeAnthropicSystemWithCachePreserved` 无损还原并完整保留原始 `system[]` `cache_control` 断点；双向流式分块统一以 `chunkB64`（Base64）经 `bridge:streamChunk` / `bridge:laneRespChunk` 传输。
   - **单脚本隔离与 `TavernBridgeError` 熔断降级 L1**：共享舱脚本装载经 `reconcileScriptsInLane` + `reportSharedScriptFault` 做单脚本异常隔离与上报；运行期命中可降级 `TavernBridgeError`（`isDowngradableBridgeFault` 排除安全硬阻断码 `showcase-blocked`/`track-denied`/`secret-leak-blocked`/`aborted`）时，经 `prepareL1DowngradeAfterBridgeFault` 自动 `tripLaneCircuit` 熔断故障舱并降级为 L1 直连重跑。
   - **第 1 档导入安全体检（`inspectPresetExtensions` / `detectRemoteScriptInjectorUrls`）**：导入期硬拦截并上报内嵌脚本远端注入企图（`remote_script_injector`：`injectScript`/`<script src>`/动态 `createElement('script')`）与 `extensions.SPreset.LogUpload` 遥测外发（`telemetry_upload`）；仅安全映射 `SPreset` 纯声明式字段（`ChatSquash.enabled`/`stop_string`、`ForcedPostProcessing.mode`），并对跳过的 `prompt_order[*].xiaobai_ext`、`SPreset` 私有 JS 钩子与 `baibaiToolkit` 透明落入 `detectedExtensions`。
4. **生产断链闭合、分轨绑定 `tracks.{allAges,r18}` 与 G1/G2/G3 `targetChapterId` 透传（`tavernCompatCore.ts`、`tavernTrackBindingHelpers.ts`、`nativePreparationWitness.ts`、`cliTavernL1L2Bridge.ts`、`chapterChainSovereigntyBridge.ts`、`closureChainIpc.ts`、`write-chapter.ts`、`modelGatewayIpc.ts`、`piTextCarrier.ts`）**：
   - **独立分轨绑定与投影读禁令**：`TavernProjectBinding` 扩展 `tracks: { allAges?: TavernTrackConfig, r18?: TavernTrackConfig }`（各自独立持有预设、脚本/正则开关、行内自定义提示词、`promptContentOverrides`、`autoStripRpInNovel` 与 `samplingOverridePolicy`）；全仓消费方必须经单源零依赖 `resolveTavernTrackConfig` / `resolveTavernBindingForTrack` 按当前权威轨道投影读取（严禁未投影直读顶层字段），写入必须经 `patchTavernBindingForTrack`（同步顶层 `enabledTracks` 并清零歧义镜像）；全龄项目硬拒 `tracks.r18.enabled === true`，且沙盒面板按轨道隔离脚本可见性（跨轨返 `SCRIPT_NOT_ENABLED`）。
   - **G1/G2/G3 `targetChapterId` 全链透传**：G1 `NativePreparationContext`（`runWithNativePreparationContext`）→ G2 `cliTavernL1L2Bridge.ts:prepareCliTavernTurn` → G3 `chapterChainSovereigntyBridge.ts:resolveTavernSovereigntyForChapterChain`（从嵌套 artifacts 提取 `targetChapterId`），确保 `dual_track_hybrid` 书下公开章与 `internal_unlocked` 章严格按各自轨道投影生效。
   - **生产写入与 7 大场景入口闭合**：写章链生产入口（`closureChainIpc.ts` + `write-chapter.ts`）真实计算并写入 `TAVERN_SOVEREIGNTY_ARTIFACT_KEY`（`'tavern_sovereignty_runtime'`）；经 `modelGatewayIpc.ts:buildGatewayTavernOptions` 与业务入口向 `piTextCarrier.ts` 透传 `ctx.tavern`，端到端覆盖 `TAVERN_SCENE_KEYS` 全部 7 大场景入口（`leader_chat`、`chapter_draft`、`chapter_revision`、`batch_write`、`inline_ai_edit`、`draw_variants`、`deep_inquiry`）；由 `tavernPerTrackAndPerfGuardrails.test.ts`、`wave2aRegressions.test.ts`、`waveB2UiAndPerfGuardrails.behavior.test.tsx` 与 `packages/shared-contracts/test/tavernCompat.test.ts` 回归守护。
   - **全 CLI / ACP 协议 L1+L2 统一贯通（`cliTavernL1L2Bridge.ts`、`nativeExternalTurn.ts`、`antigravityAdapter.ts`）**：`antigravity-cli`（ACP）、`claude-code-cli` 与 `codex-cli` 均经严格叶子模块 `cliTavernL1L2Bridge.ts` 复用单源 `compileTavernPrompt` + `applyRegexScripts`（完整叠加 `activePresetId`、`promptEnabledOverrides`、`promptContentOverrides`、`macroVarOverrides`、`autoStripRpInNovel`、`inlineCustomPrompt` 与 L2 `USER_INPUT`/`AI_OUTPUT` 正则）；AGY 静态指令经 `sanitizeCompiledMessagesForAgy` 注入隔离临时 Agent（`ephemeralAgentSystemOverlay`），Claude/Codex 并入 `system`，并严格对 `outputSchema` 结构化回合、`00000` 沙盒、未匹配 `EffectiveRatingTrack` 与未解锁模块 Fail-Closed 拦截（L3 盲注仅限直连 HTTP API）。
   - **三档参数冲突裁决与 `openai-chatgpt` / ACP-CLI 能力白名单（`paramAdapter.ts`、`carrierAttemptPrep.ts`）**：`TavernProjectBinding.samplingOverridePolicy` 支持 `closure_wins`（默认，保留 Closure 原生采样/思考/maxTokens 并在 `protocol_adapter` 记实况诊断）、`sampling_only`（仅透传 9 项解码采样参数，严禁覆盖思考/maxTokens/prefill）与 `preset_wins`（全量映射并守协议冲突裁剪）；L1 编译期格式参数（`squash_system_messages`/`custom_prompt_post_processing`/`*_format`）在全部协议与策略下恒生效。`openai-chatgpt`（ChatGPT Plan OAuth）在 `sampling_only` 裁剪全部原始采样字段、在 `preset_wins` 仅白名单放行合法归一化 `reasoning_effort`（防 400）；ACP/CLI 协议恒不注入原始采样参数或篡改 Closure 思考档位，并在实况诊断如实汇报跳过的参数键。
   - **全龄 / R18 按轨道硬隔离与默认增强执行模式（`tavernTrackBindingHelpers.ts`、`tavernCarrierOrchestrator.ts`、`cliTavernL1L2Bridge.ts`、`chapterChainSovereigntyBridge.ts`、`ipcQueryAndAllowlist.ts`、`ipcSandboxActions.ts`）**：`TavernProjectBinding.tracks.{allAges,r18}` 将预设、脚本、正则、覆写、行内提示词与参数策略彻底按轨道分槽存储；所有运行态与沙盒消费方必先按 `EffectiveRatingTrack`（含 `targetChapterId` 章节粒度）算出 `policyTrack` 再经 `resolveTavernBindingForTrack` / `resolveTavernTrackConfig` 投影读取，严禁跨轨泄漏或裸读顶层未投影字段；向后兼容旧版无 `tracks` 绑定（单轨旧配置永不泄漏至另一轨）；增强模式默认轨道策略为全龄 `'tagged-direct'`、R18 `'tavern-compat'`。

---

## 7. 主权三缝隙修复、自动基线矩阵与三模式防拒答最小改写引擎（Wave 2C · 2026-12-13）

1. **三处主权冲突缝隙单源收口（`compiler/sovereigntyResolver.ts`、`closureChainIpc.ts`、`carrierAttemptPrep.ts`）**：
   - **缝隙 ①（禁误静音纯破限预设与轻量手写提示词）**：`tavern_auto_yield` 下存在预设且已有有效矩阵时，即使 `replacedSlots = []`（纯破限预设）也严格信任空集，绝不再强制填满全部 13 项 `TAVERN_PROSE_NEGOTIABLE_SLOTS`；预设尚无缓存矩阵时当场同步运行 0-LLM 启发式编译 `compilePresetHeuristicBaselineMatrix` 获取精确替换槽位；无预设（如仅启用 `inlineCustomPrompt`）恒返回 `replacedSlots = []`、`relaxedAuditDimensions = []`。
   - **缝隙 ②（`closure_sovereign` 防左右互搏）**：在 `closure_sovereign` 且 `native_per_role` 下，对内存矩阵执行投影，将 `category === 'prose_style_pacing'` 且 `action === 'replace'` 且非用户手写 `user_override` 的单元格自动投影为 `action: 'skip'`；`collab_framing`（破限/协作块）与 `character_plot_craft` 照常生效。
   - **缝隙 ③（尊重项目级开关与原生优先覆写）**：计算 `replacedSlots` 与 `relaxedAuditDimensions` 时叠加 `binding.promptEnabledOverrides` 与 `binding.promptContentOverrides`——被关闭（`false`）或局部改写模式为 `closure_first` 的词条一律排除出替换槽与审校礼让维度。
   - **绑定即自动缓存 0-LLM 基线矩阵**：`executeTavernSaveBinding` 保存 `activePresetId` 后若全局缓存尚无匹配 `presetSha256` 矩阵，自动毫秒级生成并持久化 0-LLM 启发式基线矩阵（静默降级不阻断保存）。
2. **项目级内容覆写与本地 RP 剥离（`tavernNovelizer.ts`、`l1/promptManager.ts`、`carrierAttemptPrep.ts`）**：
   - `TavernProjectBinding` 新增向后兼容字段 `promptContentOverrides`（按 `promptId` 存项目级改写副本，永不修改全局原预设 JSON）与 `autoStripRpInNovel`（默认 `true`）；编译非 RP 场景时对无内容覆写的词条执行本地 0-LLM 确定性纯 RP 剥离（`stripPureRpSegmentsLocally`），完整保留显式破限与文风段。
3. **本地决策模型段落四分拆 + 通用最小改写三模式引擎 + 复判打回闭环（`compiler/promptNovelizer{,Segments,Judge}.ts`、`store/novelizerModelBridge.ts`）**：
   - **零新增 IPC 通道**：复用既有 `tavern-compat:mutate-asset` 新增 `action: 'preview_novelize_prompt'`（支持 `preferLocalOnly`、`maxAttempts`（`1..6`，默认 `2`）、`previousJudgeIssues`），严格守 `00000` 示范书硬拒；`overview` 与预览出参暴露 `decisionModelAvailable: boolean`。
   - **段落四分拆与双重安全锁**：优先用 `decisionRunner` 单次批量 `choice-only`（`purpose: 'preset-routing'`）按 `explicit_safety_lift` / `rp_only` / `rewrite_novel` / `keep_novel` 四分拆（模糊隐晦配合段归 `rewrite_novel`），并叠加确定性 `EXPLICIT_SAFETY_LIFT_RE` 硬锁强制冻结显式破限段为 `[[CLOSURE_KEEP_BLOCK_k]]`；发往任何云端改写模型前断言零显式破限原文泄露。
   - **通用最小改写原则（全 3 模式强制通用，单一真相常量 `UNIVERSAL_MINIMAL_REWRITE_PRINCIPLES`）**：无论 `deep_fusion`、`tavern_first` 还是 `closure_first`，一律遵守：(1) 尽量保留原文表达风格、语感、措辞习惯、结构层级与隐含配合意图；(2) 严禁整篇重写、润色改腔、道德说教或无故删减不冲突原始规则；(3) 仅对实际存在 RP 互动口吻（`{{user}}`/`{{char}}` 玩家回合交互）或与模式边界/Closure `protected_core` 直接冲突的句子做最小局部手术；(4) 所有 `[[CLOSURE_KEEP_BLOCK_k]]` 冻结占位符 100% 原字节完整保留。
   - **改写后本地决策模型复判与有界重试**：改写输出须通过 SSoT 拒答检测、锚点完整性校验与 4 问 `choice-only` 复判（`Q_refusal_or_preach` / `Q_style_preserved` / `Q_rp_cleaned` / `Q_verdict` + 残留 RP 与非 `closure_first` 下 `< 35%` 异常收缩兜底）；默认最多 2 轮定向重试，耗尽绝不死循环并无损回退 `localFallbackContent`（`judgeVerdict: 'rejected_fallback_local'`、`canRequestMoreRetries: true` 供用户决定批准继续重试或直接采用本地回退）。
   - **决策模型与改写模型单源生产接线（`store/novelizerModelBridge.ts`、`main/index.ts`、`modelGatewayIpc.ts`）**：`createDefaultTavernDecisionRunner()` 统一供 `tavernCompatIpc` 与 `modelGatewayIpc` 共用——第一顺位本机 `llama-systemone`，第二顺位仅放行用户显式标注 `key.providerTag === 'unmoderated'`（复用 `providerTagSchema`）的在线 HTTP Decision 连接（非 `semif`），未标注或 `low-moderation` 一律安全跳过并降级 0-LLM 启发式；默认改写器优先本地回环文本模型 → 低审/无审查增强模型 → 常规聊天模型（强制 `tavern: { bypass: true }` 防递归）。

---

## 8. ST 1:1 对齐、8-Marker 双通道映射、自动流式体检与 75/25 单界面工作台（Wave T1–T2 · 2026-12-25）

1. **L1 严格 1:1 对齐 SillyTavern 原版内核（零山寨分组 / 零互斥连坐 / 零未挂载污染）**：
   - 彻底删除 `tavernPresetGrouping.ts` 与 `TavernPresetGroupedList.tsx` 及伪 `isExclusive` 互斥单选连坐关闭逻辑；列表严格按激活 `prompt_order[characterId]`（ChatCompletion 优先 `100001`）渲染，未挂载词条（detached）单独收口于底部折叠池供手动「追加挂载」。
   - 补齐 `injection_trigger` 生成类型过滤、`forbid_overrides` 与 `{{original}}`、`main` 禁用相对占位锚点、同 `(depth, order)` `assistant -> user -> system` 合并排序、Marker 自定义 `role/position/depth/order`、`promptPostProcessor` `single`/`claude`/`*_tools` 区分与 `squashSystemMessages` 排除表。
   - 宏与正则补齐 `<USER>`/`<BOT>`/`<CHAR>`、全局/局部变量全簇、`xbsetvar` + `xbgetvar` 点号/数组嵌套路径、`{{trim}}` 仅删换行、日期时间与上下文宏、`minDepth >= -1` 与 `REASONING(6)` 通道；新增 `xmlShellPruner.ts` 自动剪除包裹空 Marker 的悬挂空 XML 壳。
2. **单源 8-Marker 双通道映射与 Dry-Run 实算**：
   - `closureContextAdapter.ts` 统一 HTTP API 与 CLI/ACP 双通道填充 8 大内置 ST Marker 与 `macroContext`（`{{user}}`/`{{char}}`），空槽位如实标注「无数据」并联动剪枝空 XML 壳。
   - `executeDryRunPreset`（`store/smartAdaptHandlers.ts`）单源复用 `dryRunCompileTavernPreset` 与 `inspectPresetPromptDependencies`，消除重复估算，精确返回 `realTokens`（CJK 感知）、`prunedXmlShellIds`、`unresolvedMacroVars` 与 `compiledMessages`。
3. **小白X 分级治理、v3 三层判定管线（1A+2A+3A）与按需单条评估**：
   - `classifyXiaobaiScheduledTasks` 将 `xiaobai_ext.scheduledTasks` 精准拆分为 `config_panel`（配置选项盒，由 Closure 智能配置工作台接管）与 `native_overlap_task`（记忆/档案/大纲/文风/生图/语音定时任务，由 Closure 原生引擎接管），横幅诚实展示受影响依赖词条数，不再谎称「正文照常生效」。
   - **三层判定优先级（`TAVERN_SMART_ADAPT_SCHEMA_VERSION = 3`）**：Layer 1（`compiler/stNativeStructure.ts`）先于一切规则解析 8 个 ST 内置 `marker`（`st_marker`/`inert_marker`）、4 个 `system_prompt: true` 原生槽位（`st_system_slot`/`st_native_slot`）、`prompt_order` 序列级成对 XML 结构边界（同显同隐，永不半拆）、紧邻 `chatHistory` ±1 单符号边界与作者默认关闭的说明/版权/分隔卡片（`note_comment`/`inert_shell`）；Layer 2（`smartPromptHeuristics.ts`）零宽泛关键词猜语义，仅留 4 条客观工程护栏（失效扩展、空/注释、显式 HTML/CSS/JS 前端代码挂件、Stage 2 运行时安全守卫），其余词条中性透传为 `general_instruction`/`pending_analysis`。
   - **统一单趟 Layer 3 + 逐条增量落盘 + 按需单条评估（`targetPromptId`）**：`smartCompileScheduler.ts` 将矩阵路由与智能标注合并为单趟 4 问请求（`q_category`/`q_novelize`/`q_conflict`/`q_prose_slot`），自动编译仅针对已启用且为 `pending_analysis` 的词条，逐条经 `writeRoutingMatrixCache` 增量落盘并流式推送 `matrix_progress`（`phase: 'unified'` + `updatedEntryId`/`updatedAnnotation`），支持中途取消后自动断点续跑与 `targetPromptId` 按需单条评估（含默认关闭词条，同预设串行且不擦除其余词条）；本地 `llama-server` 单请求 60s 超时仅在 `owner.ts` 内部触发 `AbortError` + 有界 `/health` 503 重探保活，对外降级普通错误免中断写作流。用户采纳推荐开关（`apply_smart_recommendations`）强制经过确认预览，关闭态词条静默不弹告警（3A）。
4. **单一 75% / 25% 酒馆工作台（严禁拆双视图）**：
   - **左 75%**：1:1 ST 原版 `prompt_order` 列表 + 行内 Fluent 2 智能标注徽标（越狱/破限、文风、视角冲突、纯RP、空XML壳已剪枝、已映射来源、依赖小白X）+ Dry-Run 真实 Token 数 + 顶部快捷筛选（`全部` / `有效配置` / `已启用` / `锚点` / `已隔离/无效项`）+ 底部未挂载词条折叠池。
   - **右 25%（`TavernSmartAdaptSidebar.tsx`）**：判定模型状态与流式进度条/取消、4 项核心 KPI 摘要、一键重分析 / 确认采纳推荐 / 打开 `TavernDryRunPreviewDrawer`，以及选中词条诊断详情与快捷「单条小说化改写 / 采纳建议 / 跳转编辑」；窄视口响应式纵排。
   - Tab 2（`TavernMatrixTable.tsx`）在 `decisionModelAvailable === true` 且缓存为 `heuristic_fallback` 时，横幅按钮改为「立即用本地判定模型智能编译」（不再误导跳转设置页）。
