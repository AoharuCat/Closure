# 编排模式 — 两层编排、23 步写章链与三段闭环不变量

> Closure 0.5.0 创作编排架构核心 Spec（0.5.0 已落地：2026-11-24，决策权威：ADR-17）。源码：`apps/desktop/agent/src/{runtime/chainRunner.ts,nodes/,tool/write-chapter.ts}`。
> 关联基准：[creation-loop-and-tools-contract.md](creation-loop-and-tools-contract.md)、[workflow-engine.md](workflow-engine.md)、[agent-runtime.md](agent-runtime.md)、[agent-tools.md](agent-tools.md)、[prompt-yaml-contracts.md](prompt-yaml-contracts.md)。

---

## 1. 两层编排架构（ADR-17）

```
战略层 · Leader Agent（WorkflowRuntime runLoop，工作台默认可露希尔人设）
  自然对话 / direction-first / 人在环 / 持编排权 → 查全资产、定方向、触发链段、收摘要决策
        │ 经单源 prepareChapterChainSession + SubagentRuntime.dispatch 派发
        ▼
战术层 · 23 步写章链（AgentNode DAG = 15 LLM 位 + 8 纯代码位，context isolation 只回摘要）
  [A 规划环 cap 2]  brief-compiler(纯代码) ↔ brief-reviewer(LLM 六维)
  [B/C 起草与自审环 cap 3]  revision-optimizer → draft-writer(两阶段/段级) → revision-guard
                            → lint → multi-review(14维) → completeness-verify → route(LLM判)
  [终稿人审点]       checkpoint(stage='final', 可 editedDraft / accept / redo / abort)
  [落盘与 E 段一次]  F1a 持锁落正文 → E1–E10(5轴世界/暗流/情绪/伏笔/弧/摘要/时漂/出场/StorySync/反馈) → F1b 收尾
```

- **不从 `intake` 重跑**：大纲、设定、分场图由战略层对话产出并作为 `initialArtifacts` 注入，写章链从 `brief-compiler` 起跑。
- **上下文隔离（Context Isolation）**：链内过程 trace 不灌入 Leader 上下文，仅经 `summarizeRunSnapshot` 回传结构化摘要（正文草稿、`planEscalate`、`storySync`、`chapter_accept` 为交付物豁免透传）。
- **范式红线（ADR-3）**：L1 纯代码只做查询、汇编、幅度/统计计数（`lengthRatio`、n-gram Jaccard、VAD 数学等），**绝不下语义 verdict 或机械选代表**；漂移、泄露、OOC、路由、弧闭合等语义裁判一律归 LLM。

---

## 2. 写前装配与 A 段规划环（1A 门禁 + 早退 + 零工具裁决）

### 2.1 单源写前装配（`prepareChapterChainSession`）

Leader `write_chapter` 与 UI `closureChainIpc` 必须共用单源 `prepareChapterChainSession`，装配顺序为 **`loadProject + 组装资产` → `PreWriteReadinessValve` → `Director` + 重要章会诊（`researcher`/`council`）→ 注入 `initialArtifacts`**（严禁在阀门前派子代理白烧算力）：

1. **人物关系图三段打通**：`loadChainProjectInput` 读取 `project.yaml` 的 `relationship_graph`，经 `compileSettingContext` 注入写手上下文并投影为 `initialArtifacts['character_graph_edges']` 喂给 `brief-compiler` 与 `mention-ledger`。
2. **伏笔/承诺单源合流**：`compilePromiseTasks` 与 `assessChapterImportance` 合并消费 `promise_registry.beats` 与 UI 伏笔台 `arrangements`（按 `(promiseId, episodeId/sceneRef)` 去重并保留计划态）。
3. **世界推演与成长弧完整注入**：`worldSimV2Ipc.ts` 补注 `world_sim_story_time_days`；`growth_curve`、`cognition_snapshot`（截至前章防循环自证）、`info_release_map`、`feedback-ledger`（含上章非空 `arcFeedback` / `emotionVerifyFeedback` / `completenessFeedback` / `auditFindings`）统一透传。
4. **Director 模式对等**：Director 产前向信息释放/情绪/重规划指令，**`execution`（工作台已授权）与 `auto` 对落盘完全对等**；`suggest`/`readonly` 物理剥离写工具，产 `infoReleasePatch` 走 PatchReview。`brief #3` 合并遵循 `nonEmpty(leaderBrief.X) ?? directorInfoControl.X`（作者意图优先），并过滤幻觉 `sceneRef`。

### 2.2 1A 缺分场诚实门禁与规划环早退

- **禁伪场绕阀**：严禁合成瞬态内存伪场 `auto-ep-scene-*` 绕过 `PreWriteReadinessValve`。缺真实持久化 `scene_graph` 时由阀门阻断并输出缺口清单，交回 Leader 先补分场。仅当显式传入 `outlineDepth === 'skeleton'` 或 `skipReadinessValve === true` 时允许无分场降级并亮出降级提示。
- **确定性编译器补齐与早退停损**：`brief-compiler`（纯代码）按段汇编剧情点、合流 `promiseTasks`、未决决策警告、建议读取，并机械回填 `pov`（`readContext.pov` / `povCharacterIds` / 主角卡）。若 `brief-reviewer`（六维软硬划界，软维不触发 revise）在 Pass 1 检出确定性编译器无法自愈的结构硬伤（缺分场、大纲红线冲突等），且 Pass 2 结构指纹无变化，**立即停损早退**，直出结构化缺口交回 Leader，禁止空转耗尽 `cap 2`。
- **`adjudicator-agent` 零工具单轮契约**：`adjudicator-agent` 移出 `M2_SPECIALIST_LOOP_ROLES`，强制 **`allowedTools: []`、`maxRounds: 1`** 纯文本裁决；`planEscalate` 直接基于 `brief-reviewer` findings 输出升级卡，根除 35 工具 57 步长空转。

---

## 3. B/C 段起草与自审环（7 节点环 + 保义门 + `chainRunner` 两语义）

### 3.1 环体 7 节点与 `revision-guard` 保义门

自审环（`cap 3`）：`C1 revision-optimizer`（审读 findings → 段落锚点 `revision_intent`；失败发 `optimizer_failed` 强制 escalate）→ `B/C2 draft-writer`（首写两阶段「自查→写作」；段级改稿只输出 `{ text: previousText, passageText }` 不自行 splice）→ `C3 revision-guard`（L1 幅度提示 + L2 6 类漂移裁判：clean 才 splice；soft-violation 动态 pause 支持 `redo + guardOverride:'force-accept'` 强行放行；hard-violation 或 splice 定位失败必须返 error artifact 并拼入 findings 明细，绝不静默保留旧稿）→ `C4 lint`（去 AI 味出环门禁）→ `C5 multi-review`（14 维 Reader-Audit）→ `C6 completeness-verify` → `C7 route`（LLM 判 `route_decision`）。

- **Reader-Audit 维度扩展三步模式**：① `assembleChapterChainArtifacts` direct 抽取 + per-element safeParse（optional 不进 `requiredArtifactKeys`）；② `createReaderAuditNode` 注入模板变量（需查工具由节点代码侧直调后注入，禁教无工具 YAML 调工具）；③ 同步 `multi-review-agent.yaml` 与 `agentContracts.ts`。维度名保持开放字符串（禁加 enum），findings 逐条 `safeParse`（单条畸形不丢全表），`hasNarrativeFeatureBlock` 仅对 discourse 叙事特征类 block 强制 escalate（`source:'lint'` 豁免须经 `isLintSourceMechanicallyConfirmed` 机械核验；题材契约 `Contract.*` 走精确白名单豁免）。
- **环空转断路器**：环入口记录 `(draft.initial.text, revision_guard.verdict)` 指纹；连续两圈指纹一致立即短路，按 `cap` 超限矩阵处理（去味已过采信标 `loopUnconverged`，未过终弃）。

### 3.2 `chainRunner` 两条核心执行语义（加节点/改环必读）

1. **`through` 只终环不终链**：`loops[].through`（`route`）仅终结自审环。`auto_revise` 回环重跑环体 7 节点（E 段零重跑）；`accept_as_truth` 触发终稿 checkpoint 后**继续向后跑 E 段**。凡依赖环内每圈刷新的节点必须在 `through` 之前；E 段仅依赖终稿 + 链前资产（`feedback-ledger` 在 E10 收齐三输入）。
2. **`redo` 重跑从移除节点到链尾的全部**：resume 仅跳过 `completedNodes` 的连续前缀，之后顺序跑至链尾，**严禁在主循环加 `completedSet` 跳过守卫**。`redoFrom` 按停点分派（规划环 → `brief-compiler-node`；自审环 → `draft-writer-agent`），并同步清空 `review.latest` + `revision_intent` + `optimizer_failed` 三件防旧信号死环。

---

## 4. 终稿 Checkpoint、Pause/Resume 与重入分派

- **mode → checkpoint 密度（`deriveCheckpointPolicy`）**：
  - `auto` / `execution`（视授权配置）：`pauseStages: []` + `escalateMode: 'auto-trust'`（`hardEscalatePolicy` 默认 `'ask'`，仅显式 `'auto'` 走真全自动 cap/强难停点矩阵）；
  - `suggest`（默认半自动）：`pauseStages: ['final']`（终稿唯一人审点）+ `'ask'`；
  - `readonly`：`pauseStages: ['brief', 'final']` + `'ask'`。
- **终稿 checkpoint 时序红线**：`stage='final'` 必须在 `route` 终态处理后、E 段之前 fire，且 **`auto_revise` 绝不 pause**。`escalate-pause` 经 `accept` resume 续跑时，`suggest`/`readonly` 必须在进 E 段前补发一次 final checkpoint（标记 `final_checkpoint_supplemented` 防死环）。支持 `editedDraft` 手改全文覆盖 `draft.initial` 后直接进 E 段。
- **落盘两步拆分（F1a / F1b）**：人审 accept → **F1a 持 `withProjectLock` 立即落盘正文**（必须 `return promise` 防 unhandled 漂浮）→ E 段幂等提取 → **F1b 收尾元数据**。E 段失败仅标 `derivationStale`，正文安全在盘。
- **pause 档终态产物须在 resume 入口消费**：`suggest` 档必在 `final` 暂停，终态 summary 仅回 `closure:resume-chapter-chain` IPC；`applyStorySyncOnResume` 与 `write_chapter` 直跑完成互斥且共用 `stageStorySyncFeedback` 单源判定。
- **检查点可用化与冷重启复水（P2-2 / P2-3）**：
  - `currentChapterReview.ts` 放宽 `brief`/`planEscalate` 对 `chapterId` 的强依赖（按 `episodeId` 承载），认可 `unanswered` + `domain-wait` 的 paused director 根并按 `parent_session_id` 关联可操作卡片；父会话已取消/中止明确提示。
  - `agent:get-session` 从 `pi-durable.sqlite` 附带 checkpoint 进度喂给 `hydrateChainModelProjection`，冷重启恢复 `ChainRunCard` 的 `completedNodes` 与「从第 N 步续跑」；`agent:recover-interrupted-work` 校验 `execution` 权限且在 `discussion` 态对齐 U4 讨论态续跑回落。
- **`write_chapter` 自家租约重入分派**：遇 `chain_run_active|heldBy=<id>` 且 `heldBy === ctx.sessionId` 时——新 `chapterBrief` 与快照 `chapter_brief_input`（`stableStringify` 对比）有差异则 `clearChainSnapshot` 走 fresh 首调；无差异则裸 `resume:{fromSnapshot:true}` 续跑；他会话持有维持 busy。

---

## 5. E 段写后沉淀（E1–E10）与 2A 二次编辑回流

### 5.1 E 段核心节点与三段闭环不变量

E 段在终稿落盘后环外执行一次，增强节点一律 **graceful**（单轴/单节点异常记 warning 不破链、不孤立草稿）：

| 阶段 | 节点与核心不变量 |
|---|---|
| **E1–E2 世界 5 轴与暗流** | `world-extractor-{physical,cognitive,emotional,relational,factional}` + `world-merge`（稳定 `slice.id = ${episodeId}:${storyTime}`，`episodeId` 缺失不写；合并后驱动 WorldSim 暗流 reconciler 与 tick 推演；E1 关系增量经 **`relationship_graph_apply`** 原生通道安全回流） |
| **E3 情绪校验** | `emotion-verify` 纯代码 VAD 形状数学（挂 `world-merge` 后、`promise-emergence` 前避循环），VAD 缺则 `degraded=true` 不推语义方向，结果反哺下章 Director |
| **E4 伏笔涌现** | `promise-emergence`（段 1 纯代码 per-axis gap + 段 2 LLM 语义跨轴 join）→ 落盘 `promise_registry`，兑现时同步关联写入 `occurrences`；`story-sync` 不触碰 `promise_registry` / `info_release_map` 防双轨混写 |
| **E5 弧声明与大审** | `arc-emergence` 写时声明弧节拍（`close` 必带正文 grounding，坐标纯代码覆写）；链后 `!isPaused` 命中卷闭合或停滞 >10 章派 `arc-audit-agent`（per-arc 收窄查询防 200 窗截断；弧审 findings 不接 auto-trust redo） |
| **E6–E8 摘要/时漂/出场** | `chapter-summary`、`storytime-drift`、`mention-ledger`（消费 `character_graph_edges`） |
| **E9 StorySync + Atlas** | `story-sync` 反哺结构性设定（遵循 track-conflation 防线，状态归 5 轴、结构归卡）与 Atlas 三步回流；**`applyStorySyncFeedback` 对 `execution` 与 `auto` 对等直落**，`suggest` 走 PatchReview，`readonly` 降级文字建议 |
| **E10 反馈台账** | `feedback-ledger` 纯代码写 SQLite `closure_feedback_ledger` 供下章 Director 消费（链外重提取 standalone 跳过） |

### 5.2 2A 写后二次编辑三层防遗忘闭环

手改保存 / `chapter_write` / `rewrite_passage` / `AuditRescue` 四类落盘修改全部接入：
1. **第 1 层**：即时重建向量切片 + 补齐 `scheduleBestEffortSdkNwmPostWriteRefresh` & `reportChapterFileWritten` + 持久化写 `derivationStale`；
2. **第 2 层**：等价 `reExtractChapter`（接 `publishWorldGeneration` / Lint 账 / `runArcAuditPostSettle`）同时暴露给写作页「一键同步」按钮与 Leader `sync_chapter_state` 工具；另设独立重审工具 `review_existing_chapter`（WS-4）；
3. **第 3 层**：离开未同步章/写作页前带冷却提醒；冷重启后右下角 Toast + `session_state_note` / prompt 注入 stale 章节清单交 Leader 主动提醒。

---

## 6. 节点内循环、可观测事件与后台子代理

1. **`makeAgentLoop` 三条硬接线**（写手自查 / 资料员核实）：① 生产装配传真实 `deps.signal`（禁自建永不 abort 的兜底 signal）；② 人裁「维持原案」的 `approvedDeviations` 精确项必须注入重跑防死循环；③ 重跑三入口（段落级 / 降级直写 / 两阶段重跑）全量清理上轮 `research_brief.suspended` 与 `cast_declaration` 等 stale 载荷；多阶段共享逐字节一致的 `stablePrefix`。
2. **专用 YAML 派发**：`prompts/*.yaml` 子代理经专用 local tool + `runAgentWithExplicitSystem`（禁走 `.md` 的 `spawn_agent`），caller 必须显式传 `allowedTools` 白名单。
3. **`ChainStreamEvent` additive 契约**：五变体（`chain-node-delta` / `chain-node-done` / `chain-node-artifact` / `chain-tool` / 哨兵终态），`withNodeArtifact` 单源投影零侵入节点，through verdict 覆写后必须 `onVerdictOverwritten` 重发，agent `types.ts` ↔ UI `chainStreamBuffer.ts` 保持双 fixture 对拍 gate。
4. **后台子代理（`spawn_agent_bg`）**：`BgTaskRegistry` 每项目上限 `MAX_BG_PER_PROJECT = 3`，终态 LRU 10（未 claim 永不淘汰），30min 悬挂看门狗；结果分 `toast` / `wake`（cap 5 溢出聚合，at-least-once）/ `silent`；删父会话/删项目/关闭项目级联取消，冷重启对账标 `interrupted`。

---

## 7. 防退化反模式红线

- ❌ 用 `auto-ep-scene-*` 伪场绕过 `PreWriteReadinessValve`，或规划环确定性硬伤无变化仍死磕 `cap 2`。
- ❌ 把 `adjudicator-agent` 放进 `M2_SPECIALIST_LOOP_ROLES` 或给它开工具。
- ❌ `write_chapter` 与 `closureChainIpc` 分裂装配写前上下文，或 `execution` 与 `auto` 对 Director/StorySync 互斥死锁。
- ❌ 硬编码规则替代 LLM `route_decision`，或让 L1 纯代码下语义 verdict / 机械选代表。
- ❌ 在 `chainRunner` 主循环加 `completedSet` 跳过守卫（破坏 redo 重跑尾部），或 `final` checkpoint 在 `route` 终态前 / `auto_revise` 时误触发。
- ❌ 程序化 `registry.get().execute()` 不自守 `permissionMode`，或 `suggest` 档终态产物只挂 `write_chapter` 而漏挂 `resume` 入口。
- ❌ 写后二次编辑只刷向量不刷 SDK-NWM、不持久化 stale 标记，或缺少冷重启 Toast + Leader 提醒闭环。
