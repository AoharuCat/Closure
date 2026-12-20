# workflow 引擎 — WorkflowRuntime / 单源装配 / 23 步写章链与检查点

> Closure `@closure/desktop-agent` 工作流运行时与创作管线规范（最后升级：2026-11-23）。源码：`apps/desktop/agent/src/runtime/` + `apps/desktop/agent/src/nodes/` + `apps/desktop/agent/src/tool/write-chapter.ts`。
> 关联基准：[creation-loop-and-tools-contract.md](creation-loop-and-tools-contract.md)、[agent-runtime.md](agent-runtime.md)、[orchestration-pattern.md](orchestration-pattern.md)、[agent-tools.md](agent-tools.md)。

---

## 1. 两个分层入口（严禁混淆）

1. **交互式会话运行时（`WorkflowRuntime`，`runtime/workflow.ts`）**：工作台主 Agent（默认可露希尔人设）与作者自然对话的运行时门面，经 `sendMessage` / `streamMessage` 进入 `runLoop`，统一组合 session、runState、permission、subagent、skill、artifact 与后台任务注册表。
2. **23 步结构化写章管线（`nodes/chapter-chain.ts` + `runtime/chainRunner.ts`）**：由 Leader `write_chapter` 或 UI `closure:run-chapter-chain` 触发的战术编排 DAG（规划环 A1–A2 → 起草与自审环 B/C1–C7 → 终稿人审点 → E 段沉淀 E1–E10），节点间经 `RunSnapshot.artifacts` 流转。

---

## 2. `WorkflowRuntime` 门面与核心子系统

`createWorkflowRuntime(options)` 装配统一门面，注入 LLM `generate`、`DEFAULT_CLOSURE_PROMPT`、skill registry 与运行态组件：

| 子系统 | 源文件 | 核心职责与不变量 |
|---|---|---|
| **Session / SessionTree** | `agent/session.ts`、`runtime/sessionTree.ts` | `primary`/`child`/`fork` 三角色；`forkSession` 必须先校验 `branchFromMessageId` 存在并透传 `SessionMessage.kind` |
| **RunStateStore** | `runtime/runState.ts` | per-session 单 run 约束（并发抛 `SessionRunAlreadyActiveError`）；`AbortController` 链式取消；**`beginRun` 必须保留跨 turn `chainSnapshot`** |
| **PermissionService** | `runtime/permission.ts` | 与 `toolPolicy.ts` 互补，规则驱动逐工具 `allow`/`ask`/`deny`；未匹配工具保守默认 `ask`，新增工具须显式配置规则 |
| **SubagentRuntime** | `runtime/subagent.ts` + `workflow/childAndBgRuntime.ts` | 创建子会话 → `narrowPermission`（子权限 ≤ 父）→ 执行 → 同步子会话用后立即 `evictSession` 防 LRU 泄漏；只读子代理统一挂载收敛三件套（`N-2`/`N-1` 提示 + 末轮禁工具总结 + 超限实证兜底，上限 12 轮） |
| **Skill / Artifact** | `skill/`、`artifact/store.ts` | 见 [skill-compiler-vm.md](skill-compiler-vm.md) 与 [agent-tools.md](agent-tools.md) |

### 议会与写手的预算与结果合同

- 议会 `round`（讨论轮次）不与子成员的模型/工具交互次数混用；host 按计划 `draftRefs` 冻结草案原文注入，成员工具面取 `plan.readTools ∩ callerAllowedTools`。
- `dispatch_council_member` 仅在 Native 完成且产出有效意见时返回 `ok: true`；部分/取消/拒绝/异常在正文显露具体原因，未知身份不补造，模型选中不等于已响应。
- 写手相位、单次 parse 修复及真实 output-limit 续写保留真实累计轮数，不因历史 `roundsUsed >= roundLimit` 拒绝合法续文；来源/上下文变更及取消继续拒绝。

---

## 3. 单源写前装配与 1A 缺分场诚实门禁

### 3.1 `prepareChapterChainSession` 单源装配（消除双入口分裂）

历史上 Leader `write_chapter` 与 UI `closureChainIpc` 各自拼装写前上下文，导致 UI 入口跳过 Director、写前会诊与 `growth_curve`。新契约强制：
- **双入口共用单源 `prepareChapterChainSession`**，确保以下写前资产在两条入口 **100% 一致**：
  1. `loadChainProjectInput` 完整读取 `relationship_graph`，传入 `compileSettingContext` 并投影为 `initialArtifacts['character_graph_edges']`；
  2. `promise_registry` 合并消费 `beats` 与 UI 伏笔台 `arrangements`（按 `(promiseId, episodeId/sceneRef)` 去重保留计划态）；
  3. `worldSimV2Ipc.ts` 显式补注 `world_sim_story_time_days`；
  4. `growth_curve`、上章 `feedback-ledger`（含修正后的非空 `arcFeedback`）、Director 前向导演指令及重要章写前会诊（`researcher` + `council`）统一按权限与重要度策略触发；
  5. `execution`（已获工作台授权）与 `auto` 对 Director 落盘完全对等。

### 3.2 1A 缺分场诚实门禁（禁止 `auto-ep-scene-*` 绕阀）

- **严禁静默合成瞬态伪场 `auto-ep-scene-*` 绕过 `PreWriteReadinessValve`**。未建真实持久化 `scene_graph` 分场时，就绪阀门必须如实阻断并输出结构化缺口清单，交回 Leader 先调 `scene_graph_update` 补齐分场再开写。
- **唯一显式降级通道**：仅当调用方显式传 `outlineDepth === 'skeleton'` 或 `skipReadinessValve === true` 时允许无分场降级开写，且必须在工具返回与 UI 明示降级提示（含信息释放/伏笔/Atlas 绑定精度受限说明）。

---

## 4. 23 步写章管线与 2A 写后二次编辑回流

### 4.1 23 步写章链分段总览（`nodes/chapter-chain.ts`）

| 链段 | 节点组成（共 23 节点 = 15 LLM + 8 纯代码） | 关键语义 |
|---|---|---|
| **A 段 · 规划环**（`cap 2`） | `brief-compiler`（纯代码）↔ `brief-reviewer`（LLM 六维审核） | 编译器机械补齐 `pov` 与合流后 `promiseTasks`；遇确定性无法自愈的结构硬伤且 Pass 2 结构指纹无变化时**立即停损早退**交回 Leader，绝不空转；`adjudicator-agent` 零工具 `maxRounds: 1` |
| **B/C 段 · 起草与自审环**（`cap 3`） | `revision-optimizer`（C1）→ `draft-writer`（B 首写 / C2 段级）→ `revision-guard`（C3 保义）→ `lint`（C4 去 AI 味）→ `multi-review`（C5 14 维审读）→ `completeness-verify`（C6）→ `route`（C7 LLM 路由） | `route` 判 `auto_revise` 回环 / `accept_as_truth` 进终稿 checkpoint / `escalate_user` 进 `escalate-pause`；含连续两圈同指纹空转断路器 |
| **终稿人审与落盘** | `stage='final'` checkpoint → **F1a 持锁落正文** → E 段 → **F1b 收尾元数据** | `suggest` 档唯一人审点，支持 `editedDraft` 手改全文后直接进 E 段 |
| **E 段 · 写后沉淀**（环外一次） | `world-extractor×5` → `world-merge`（含 WorldSim 暗流推演）→ `emotion-verify` → `promise-emergence` → `arc-emergence` → `chapter-summary` → `storytime-drift` → `mention-ledger` → `story-sync`（+ Atlas 回流 + `relationship_graph_apply`）→ `feedback-ledger` | 仅对终稿提取一次，环重跑零重复提取；E9 `applyStorySyncFeedback` 对 `execution` 与 `auto` 对等授权 |

### 4.2 2A 写后二次编辑回流闭环

针对**编辑器手改保存 / `chapter_write` / `rewrite_passage` / `AuditRescue`** 四类写后修改：
1. **第 1 层（落盘即时无 LLM 刷新）**：统一触发 `chapterChunkWatcher` 向量切片重建 + `scheduleBestEffortSdkNwmPostWriteRefresh` + `reportChapterFileWritten`（补齐 `projectFileIpc.ts` 手改路径）+ 持久化写入该章 `derivationStale` 标记。
2. **第 2 层（等价 E 段重提取与独立重审）**：`reExtractChapter`（`buildExtractionSegment` 单源工厂）对齐主链 E 段（补接 `publishWorldGeneration`、终稿 Lint 账、`runArcAuditPostSettle`）；通过写作页显式「一键同步」按钮与 Leader `sync_chapter_state` 工具双入口触发；新增 `review_existing_chapter`（WS-4）提供独立 `Reader-Audit + Lint` 重审。
3. **第 3 层（防遗忘提醒）**：离开未同步章节/写作页前明显提醒（带短时间冷却）；冷重启后右下角 Toast 通知 + `session_state_note` / prompt 注入项目 stale 章节清单由 Leader 主动提醒。

---

## 5. 检查点可用化与冷重启复水

1. **暂停检查点匹配（P2-2）**：`currentChapterReview.ts` 放宽 `brief` / `planEscalate` 暂停态对 `chapterId` 的强依赖（允许以 `episodeId` 承载），认可 `unanswered` + `domain-wait` 合法 paused director 根并按 `parent_session_id` 正确挂接可操作续跑/修规划入口；对父会话已 `cancelled=1` / `aborted` 的记录明确呈现「该会话已中止」，不再误显 `workbench.continuation.unavailable`。
2. **冷重启复水与横幅续跑（P2-3）**：
   - `agent:get-session` 直接附带 `pi-durable.sqlite` 的 checkpoint 进度（`completedNodes` / `currentNodeId` / `status`）喂给 `hydrateChainModelProjection`，重启后准确恢复 `ChainRunCard` 节点进度与「继续写章（从第 N 步续跑）」。
   - `agent:recover-interrupted-work` 入队前同步校验 `execution` 权限（不提前 `resumedIds.push`）；`InterruptedWorkBanner` 在 `discussion` 态对齐 U4 回落走讨论态续跑指令或明示切执行态，严禁静默关闭横幅。

---

## 6. 反模式红线

- ❌ `write_chapter` 与 `closureChainIpc` 各自拼装写前上下文，绕开单源 `prepareChapterChainSession`。
- ❌ 缺分场时静默造 `auto-ep-scene-*` 伪场绕过 `PreWriteReadinessValve`。
- ❌ 同 session 并发两个 run、subagent 用完不 `evictSession`、`beginRun` 清空跨 turn `chainSnapshot`。
- ❌ 写后改稿漏刷 SDK-NWM 或 `reExtractChapter` 与主链 E 段不等价（跳 `publishWorldGeneration` / Lint 账 / `runArcAuditPostSettle`）。
- ❌ 冷重启后丢 `completedNodes` 或讨论态点恢复横幅静默无反馈。
