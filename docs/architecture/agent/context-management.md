# 上下文窗管理 — 1M LCM 真窗 / 压缩 / Pinned / Stale 注入与分车道窗

> Closure `@closure/desktop-agent` 上下文窗与状态注入规范（0.5.0 已落地：2026-11-24）。源码：`apps/desktop/agent/src/context/`、`packages/shared-contracts/src/contracts/setting-prefix.ts`。
> 关联基准：[creation-loop-and-tools-contract.md](creation-loop-and-tools-contract.md)、[agent-runtime.md](agent-runtime.md)、[orchestration-pattern.md](orchestration-pattern.md)。

---

## 1. 核心入口 `prepareContext` 与 1M LCM 真上下文窗

`runLoop` 每轮调用 `prepareContext`（`context/contextManager.ts`）：

1. **Token 估算与 EMA 校准**（`tokenEstimator.ts`）：
   - 字符启发式 `estimateTokens(text) = ceil(length / 3.5)`（混合 CJK/Latin），叠加 toolCalls/toolResults 与每条 4 token framing。
   - **1M LCM 真上下文窗（U2-A 对齐）**：`CONTEXT_WINDOW = 1_000_000` 为缺省回落上限，实际窗口由 shell 按当前档模型 registry limits 实时注入 `LoopOptions.contextWindowTokens`（会话中途换模型窗口自动跟随，如 1M LCM 长窗模型如实按 1M 窗口运行，不再被旧假上限提前截断）。
   - **EMA 校准**：每次收到 API 实测 `usage.promptTokens` 后按 `0.8 旧 + 0.2 观测` 更新 `ContextState.tokenCalibrationRatio`；**不用 per-model 静态 token 查表**。
2. **三触发压缩判定**（`shouldTriggerCompaction`）：
   - ① 手动压缩：`workflow.manualCompactSession`（fresh maintenance operation）；
   - ② 红线触发：校准后估算 ≥ `contextWindowTokens × redlinePercent`（默认 95%，clamp 50–100，压缩目标 `50%`）；
   - ③ 顶满触发：`isProjectionOverflow`（估算 + 32K 回复预留 > 窗口）强制压缩。
   - 压后仍溢出 → `compactConversationHardCut`（保尾 2 + 配对守卫）→ 仍溢出抛 `ContextWindowOverflowError`（明确报错不静默）。
3. **空转防御与失败兜底**：`compactedCount === 0 && !projectionOverflow` 时原样返回零压缩调用；普通摘要非 abort 抛错时记 error 并用完整上下文继续，不阻塞 run；abort 原样上抛。

---

## 2. 压缩路径与 Retention 豁免

1. **LLM 压缩 `compactWithSummarization`**（`summarizer.ts`）：保留最近 `preserveRecent = 6` 条；**绝不在 `assistant(toolCalls)` 与其 `tool` 结果之间切分**（`splitIndex` 回退至非 tool 消息）；待摘要 tool 输出截断 500 字符；三级兜底：主 LLM → `segmentedFallbackSummary`（head 15% / middle 轻量摘要 / tail 25%）→ 硬截断（head+tail）。
2. **确定性压缩 `compactConversation`**（`compaction.ts`）：纯代码 slice + join，供 continuation / workflow 使用。
3. **Retention 豁免机制**：`classifyRetention`（`agent/session.ts`）将 `methodology` skill 预载 tool 消息标为 `critical`（优先于 `>2000` 字符的 `compressible`）；`extractExemptMessages`（`context/exemption.ts`）在两条压缩路径 split 后按对象引用摘回 `critical` tool 消息及其配对 `assistant(toolCalls)`（避免同 ID 误删），持久化于 JSONL 跨重启不丢失。
4. **手动压缩 Fresh Maintenance 契约**：`agent:compact-session` 创建独立 `manual-compaction` operation，不继承旧 cancelled/failed turn 权威；native authority / admission / source / budget / capability / cancel 拒绝原样返回失败，绝不降级成 hard truncation 假报成功；回写前复查 idle 与 source，拒绝不改 JSONL/meta。

---

## 3. Pinned Context、设定稳定前缀与 `stale` 章节主动注入

### 3.1 Pinned Context 与 `compileSettingPrefix`

- **`renderPinnedContext`**（`pinnedContext.ts`）：按 `priority` 降序在 **`PINNED_CONTEXT_TOKEN_BUDGET = 128_000`** 预算内渲染为稳定前缀（无 40K 旧硬帽），随 `<sessionId>.meta.json` 跨会话持久化。
- **设定汇编 `compileSettingPrefix`**（`packages/shared-contracts/src/contracts/setting-prefix.ts`）：
  - **对话车道**：每 turn 开头 `syncDialogueSettingPrefix` 重算并以固定 ID `'setting-prefix:core'` 幂等 upsert 进 `session.pinnedContext`（禁调 `createPinnedItem` 产生随机 UUID）。
  - **写章链车道**：经 `compileSettingContext.stablePrefix` 输出 `settings_context` artifact 供 `draft-writer` 消费（`loadChainProjectInput` 须同时传入 `relationship_graph`）。
  - **核心原则**：core 卡进 prefix 仅放静态起始核心与「可查详情指针」（只指不抄，动态演变由工具按需拉取，保缓存命中）。

### 3.2 三车道前缀稳定化 + 2A `stale` 章节清单注入

为兼顾 prompt cache 命中率与实时项目状态感知，对话上下文严格分三车道：
1. **System 恒定区**：永不变动的角色人设（可露希尔）、能力手册与协议段，吃满前缀缓存。
2. **Pinned 低频区**：`setting-prefix:core` 等低频变更核心设定与用户钉选项。
3. **User-Role 动态状态注记（`kind: 'session_state_note'`）**：每 turn 开始做 diff + 内容在位自愈门，幂等追加在消息尾（append-only 不破坏前缀缓存），承载雷达、考据覆盖、对拍提示及 **2A 写后改稿 `stale` 章节清单**：
   - 当项目中存在任意已修改但尚未完成 E 段同步的章节（来自编辑器手改保存 / `chapter_write` / `rewrite_passage` / `AuditRescue` 写入的持久化 `derivationStale` 标记）时，**必须将该项目的 stale 章节清单（章号、标题、过期原因摘要）注入 `session_state_note` / Leader prompt**；
   - **冷重启主动提醒闭环**：应用冷重启或重新打开会话后，除 UI 右下角 Toast 通知外，Leader 凭注入的 stale 清单在合适时机主动提醒作者，并可直接引导调用 `sync_chapter_state` 完成状态回流；同步完成后立即移出清单。
   - **消费面 `kind` 感知纪律**：`SessionMessage.kind`（含 `session_state_note`、`methodology_nudge`、`chain_completed_event`、`bg_completed_event`、`intent_restate`、`aborted_partial`）为三处镜像同步面（agent `types.ts` / `SessionState.contextState` / ui `shared/api/agent.ts`）；所有取「末条真人输入」、重试（`continue`/`rerun`）、标题派生、单轮叠加技能边界（`isRealUserTurnBoundary`）与 fork restore 逻辑必须 `kind` 感知且同步排除无 `kind` 的合成系统唤醒/续写前缀。

---

## 4. 溢出重试与硬截断四条不变式

1. **`hardCut` 前后双侧配对守卫**：保尾段若以孤儿 `tool` 开头则向前收紧含其 `assistant`；尾段悬空 `assistant(toolCalls)` 并入压缩侧，绝不委托 `compactConversation` 盲切。
2. **溢出重试重建 `cacheConfig`**：`hardCut` 更新 `contextState` 后必须用新 `compactedSummary` 重建 `cacheConfig`，防止传旧值静默丢中段。
3. **窗口三级来源**：`extractContextWindowFromError(400 报文)` → 注入窗口（registry limits）→ `1M`；支持 `runLoop` 与 `makeAgentLoop` 双车道，通过 `isContextOverflowSeamError` 识别并执行一次 `hardCut` 重试。
4. **`required` 思考回传保尾下限**：当 `THINKING_PROFILES[kind].reasoningRoundTrip === 'required'` 时，硬截断保尾下限固定为 `REASONING_ROUNDTRIP_PRESERVE_FLOOR`（6），防止丢失近期 reasoning 导致供应商 400。

---

## 5. 分车道生成窗口（`GenerationLane`）与全局三档超时策略（`requestTimeoutPolicy`）

全局超时策略由零依赖契约 `packages/shared-contracts/src/contracts/modelTimeoutPolicy.ts` 单源冻结（缺省 `'standard'`，零新增 IPC，侧车文件 `request-timeout-policy.yaml`）：

| 策略档位 | 交互首事件 | 后台首事件 | 流块间空闲 / SSE 首字节 / ChatGPT 套餐空闲 | 后台总上限 / 非流式上限 | ACP CLI (`pre/post-reasoning/post-text`) |
|---|---:|---:|---:|---:|---|
| **`standard`**（默认） | **180s** | **360s** | **180s** | **1200s** | **180s / 360s / 120s** |
| **`extended`** | **300s** | **600s** | **300s** | **1800s** | **300s / 600s / 300s** |
| **`unlimited`** | **0**（不挂计时器） | **0** | **0** | **0** | **0 / 0 / 0**（保留 `terminal-park 4.5s` / `cancel-write 1s`） |

- **`unlimited` 边界**：强制覆盖单供应商 `timeoutSeconds`（保留盘面原值）；传给 OpenAI/Anthropic/pi-ai SDK 的 `timeoutMs` 固定为有限 24h（`UNLIMITED_SDK_TIMEOUT_MS = 86_400_000`），严禁传 `0` 或 `undefined`；用户手动 `AbortSignal` 仍即时中止。
- **底层无死墙**：非 LLM 短请求保留默认 `systemFetch`（60s）；LLM 载体走 `createSystemFetch({ idleTimeoutMs: 0 })` 与 `headersTimeout: 0, bodyTimeout: 0` 的 undici dispatcher，杜绝 60s / 300s 隐性断流。
- **回落错误优先级**：`ctx?.signal?.aborted`（原样抛 abort）→ `CONTEXT_OVERFLOW`（标记上抛触发 `hardCut` 重试）→ timeout。严禁 `bare catch { throw timeout }` 吞掉取消与溢出分类。
- **IPC 缝双护**：非法 lane 枚举经 `generationLaneSchema.safeParse` 归一 `undefined`（落 `interactive` + warn）；非流式 `handleGenerateText` 在 `background` 车道按 `resolveRequestTimeoutBudget` 施加后台上限（`unlimited` 跳过上限）。

---

## 6. 反模式红线

- ❌ 使用 per-model 静态 token 查表或硬截断 1M LCM 真上下文窗。
- ❌ 把高频变化的 `stale` 章节清单/雷达塞进 System 恒定区破坏前缀缓存，或冷重启后遗漏将持久化 stale 清单注入 `session_state_note`。
- ❌ 压缩或 `hardCut` 在 `assistant(toolCalls)` 与 `tool` 结果之间切断，或忘记重建 `cacheConfig`。
- ❌ 消费消息列表时忽略 `SessionMessage.kind`，把 `session_state_note` 当作者提问回传或渲染。
- ❌ `background` 回落捕获用 bare catch 扁平化为 timeout，吞掉 abort 与 `CONTEXT_OVERFLOW`。
