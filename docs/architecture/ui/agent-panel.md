# Agent Panel - 结构 / 五态权限 / Diff / 写章链卡 / 会话健壮性

> Closure `@closure/desktop-ui` Agent 协作面板与写作链呈现契约（0.5.0 已全量落地：2026-11-24）。源码：`features/agent-panel/*.tsx` + `features/writing/{WritingPausedRun,ChainTimeline,ChainOutcome,WritingPage}.tsx` + `shared/store/agent*Slice.ts` + `shared/api/agent.ts`。创作主循环后端契约见 [agent/creation-loop-and-tools-contract](../agent/creation-loop-and-tools-contract.md)。

## 视图与结构

```
agent-panel
├── agent-panel-header (一级动作 ≤ 3 + 溢出菜单：压缩上下文/创作模式/方法论库；Wave 17 已移除面板设置 AgentSettings)
├── InterruptedWorkBanner (项目中断工作续跑横幅)
├── DeepInquiryFocusStrip (Wave 18D 常态静默实时指挥聚焦条：无运行/待拍板 run 时返回 null，活跃时单行展示进度与单分支摘要、不抢切 Tab)
├── [view='history'] -> AgentHistory overlay (含非当前/非派生行「引用到当前会话」动作；展开态右侧历史细栏传 keepOpenOnQuote)
├── [view='methodologies'] -> MethodologyPicker (分组列表 + 三态来源徽章 + 判定推荐位置顶 + Wave 18D 2 层 ExpertProfile 目录 & `/learn` 徽标，安全态常态静默：`clean` 零徽标、`warn`/`blocked` 显式提示)
├── [view='research' | 'deep-creative'] -> ResearchPicker / DeepCreative 子视图
└── [view='chat']
    ├── AgentMessages (pin/unpin 贴底机)
    │   ├── AgentMessageItem × N (user references 卡含 SessionAttachment / assistant / tool / BatchGroup / ChildExecutionGroup)
    │   │   ├── AgentToolCard / ReviewFindingsCard / InsightCard / ChainRunCard
    │   │   ├── AuthorProfilePatchCard / SettingMdPatchCard / SafeDeleteProposalCard / DeepInquiryProposalCard
    │   │   ├── AuthorOpinionReceiptPill (Wave 19C 常态静默作者反馈回执胶囊：仅本轮实际留存意见时渲染，否则返回 null)
    │   │   └── DiffCard (写入类 tool: chapter/passage)
    │   └── AgentAttentionRail (单槽态势区：顶栏合并入 WorkbenchTaskCapsule，底栏单槽承接增强卡/RuntimeIncidentCard/读取报错，至多 1 主卡 + `+N` 折叠条)
    └── AgentInput (.closure-glass Composer，含 GlidingTextareaOverlay + SessionAttachment 芯片)
        ├── [pendingToolConfirm / WorkbenchExecutionQuestion] -> 授权确认卡
        ├── [pendingQuestionsBySession] -> CandidateQuestionCard
        └── [pendingPassageResolve] -> AgentPassageResolveCard
```

Agent Panel 是工作区右侧独立面板（全高，不受 BottomPanel 截断），经侧边导航「工作台」toggle，收起时退为 48px `WorkbenchRail` 并保活实例（不卸载）。Wave 17 已移除冗余的 `AgentSettings`（`view === 'settings'` 与溢出菜单「设置」入口均已删除），外部 MCP 发现区 `ExternalMcpDiscoverySection` 已迁至 `shared/components/settings/ExternalMcpDiscoverySection.tsx` 并挂入全局设置 `ResearchSettingsPage.tsx` `<SettingsExpander>`。

**视觉契约（细则见 [design-system](design-system.md) §11、§19）**：头部一级动作 ≤ 3（新会话 / 历史 / 展开），其余（压缩上下文、创作模式、方法论库等）进「更多操作」溢出菜单——持续态开关用 `MenuItemCheckbox`（`aria-checked` 承接旧 `aria-pressed`），视图入口用 `MenuItem`，测试按菜单项可访问名找入口。头像状态 `deriveAgentAvatarStatus` 纯函数（等待你 > 思考中 > 出错 > 空闲），头像 `aria-hidden`、语义由旁边文字承载。新卡片根元素加 `agent-card`，自身规则只设 `--agent-card-accent`。Composer 为 `.agent-input-area.closure-glass`，IME / 键盘 / 草稿 / 附件逻辑与 DOM 顺序不因外观改动。

**方法论选择面（9.1 / Wave 18D 扩展）**：`'methodologies'` 第四视图，数据链 = `agent:list-skills` IPC（typed `AgentSkillInfo[]` 契约单源）→ store `agentSkills` → `groupAgentSkills().methodologies`。选定条目 → 组装 `@skill <name>` 普通消息走既有 `sendMessage`。run 中/检视态 `startDisabled`（显式禁用防点击假死）。打开视图时 `loadAgentSkills()` 刷新一次；Wave 18D 同步接入 `deepInquiry.listExpertProfiles` 展示 2 层专家画像与 `/learn` 结晶技能徽标，安全徽标严格遵循常态静默（`clean` 零徽标，`warn` 展示克制警告，`blocked` 置灰不可选并明示拦截原因）。

**实时指挥聚焦条与跨页 Handoff 接收（Wave 18D）**：`DeepInquiryFocusStrip.tsx` 挂于 `AgentPanel.tsx` 主视图，无运行中/待拍板深度推演时返回 `null`（严守常态静默），活跃时单行呈现深度/节点进度、单分支待拍板摘要与「去全景看树 / 在对话中回应」入口（绝不自动强切 Tab）；`AgentPanel.tsx` + `AgentInput.tsx` 消费公共跨页桥 `closure:deep-inquiry-handoff`（`window.__CLOSURE_DEEP_CREATIVE_HANDOFF__` 兜底冷挂载），命中 `target === 'leader_chat'` 时仅预填并聚焦 `.agent-input-textarea`（绝不静默自动发送）。

**作者意见回执胶囊常态静默契约（Wave 19C · `AuthorOpinionReceiptPill.tsx`）**：
- **挂载与监听**：`features/agent-panel/AuthorOpinionReceiptPill.tsx` 挂载于 `AgentMessageItem.tsx`（仅当 `!isStreaming && !childTag && effectiveOpinionReceipt` 时渲染）；`useSessionOpinionReceipts` 监听 `window.closureDesktop?.agent?.onAgentStreamEvent` 的 `type === 'opinion_receipt'` 事件，按 `sessionId` + `sameProjectPath` 严格隔离绑定至对应助手消息 ID（不污染全局 Zustand store），`extractMessageOpinionReceipt` 同步兼容消息内联 `opinionReceiptPill`。
- **常态静默（Silent-by-Default）**：无本轮真实留存回执（`!receipt`）时直接返回 `null`（零占位、零徽标噪声），绝不在普通对话回合展示额外提示。
- **展开交互与安全边界**：点击胶囊经 `<SpringCollapse>` 展开摘要与三类轻量操作——一键撤回（调 `craft.hindsightRetract` 且强制 `recordAntiRelearnTombstone: true` 写入反重学墓碑）、作用域切换（`chapter` / `global` 调 `craft.hindsightPromoteScope`，前端同步拦截 `adult_only -> global` 与 `00000` 沙盒只读态），以及跳转至写作规则页 Hindsight 记忆视图（经 `WRITING_RULES_TAB_INTENT_EVENT`〔`closure:writing-rules-tab`〕+ `WRITING_RULES_TAB_WINDOW_KEY`〔`__CLOSURE_WRITING_RULES_TAB__`〕冷/热双通道直达 `wr-tab-hindsight`）。

**纯本地零模型结构化故障卡（`RuntimeIncidentCard.tsx`）与单槽态势架构（`AgentAttentionRail.tsx` + `enhancedGoalVisibility.ts`）**：
- **单源可见性与顶/底双槽收口**：`shared/components/enhanced/enhancedGoalVisibility.ts` 为 `AgentMessages`、`StatusBar`、`WorkbenchTaskCapsule`、`WritingPage` 与 `DeepInquiryWorkbench` 提供唯一状态选择器——行内 `EnhancedGoalStatusStrip` 与 `StatusBar` 仅渲染活跃/可操作目标（`isRunning || isPaused || canContinueOriginalWorkflow`），严禁将已结束的 `isTerminalFailed` / `isCancelled` 永久堆叠于聊天流或底栏；原独立顶栏 `agent-enhanced-status-capsule` 已合并入 `WorkbenchTaskCapsule`（空闲态常态静默返 `null`，终态失败收敛入弹层「最近异常」折叠区支持持久化关闭）；`AgentMessages` 底部由 `AgentAttentionRail` 统一承接态势卡，同屏最多展示 `1` 张主阻塞/异常卡 + `+N` 折叠计数条，并消除 `EnhancedRuntimeErrorBanner` 三处同屏重复挂载；面向作者的失败卡必有关闭按钮，非预算触发失败严禁渲染预算/Token/冻结明细（预算触发时中性展示「本次观测用量」）。
- **底栏与模型选择器自适应**：`StatusBar` 增强胶囊迁移至 Fluent `<Button>`（补全 `.status-bar-enhanced-pill--error`，`setting-summary` 点击改为展开 `AgentPanel` 与 `WorkbenchTaskCapsule`）；`ComposerModelMenu` 触发钮迁为 Fluent `<Button>` 且移除窄宽僵硬 `max-width` 上限（`.agent-input-toolbar-left` 设 `flex: 1 1 auto; min-width: 0`）。
- **常态静默与视觉克制（`RuntimeIncidentCard`）**：挂载于 `AgentAttentionRail` 内，当前会话无匹配卡片时直接返回 `null`（零占位、零噪音）；复用 `.agent-card`、`<FluentIcon>`、`<Badge>`（每卡 `<= 2` 枚）、`<Button>` 与 `<InlineNotice>`，兼容亮/暗双主题语义 token，零直接 `@fluentui/*` 导入与零 Emoji。
- **状态隔离、幂等覆盖与上限**：`agentEvents.ts` 监听既有 `agent:stream-event` 的 `type === 'runtime_incident_card'`（`RuntimeIncidentCardPayload`），按 `sessionId + projectOpenEpoch + sameProjectPath` 严格隔离、按 `incidentId` 或非空 `runId` 幂等覆盖、列表截断上限 `RUNTIME_INCIDENT_CARD_CAP = 5`；`resetAgentForProjectSwitch`、`switchAgentSession`、`newAgentSession` 与会话删除同步清理防跨项目/跨会话串台。
- **零新增 IPC 直连既有能力**：支持 `open_model_settings`（`openSettingsSection('model')`）、`open_network_settings`（`openSettingsSection('research')`）、`resume_deep_inquiry`（`deepInquiryApi.controlRun({ action: 'resume' })` + loading/inline 报错回显）、`resume_chapter_chain`（`resumeChapterChain` 或定位写章入口）、`resume_decon`（`startDecon` 或切拆书页）、`retry_manual` 与 `dismiss`（`dismissRuntimeIncidentCard`）；全部标题/子系统/自动续跑态/按钮与反馈文案 100% 走 10 语 `agent.runtimeIncident.*`。

**判定推荐位（E9.5）**：选择面顶部置顶区。挂载拉取 `'agent:get-methodology-recommendation'`（组件本地 state + 竞态守卫 + `projectPath` 变更重拉，**不入 zustand**；仅成功态——降级/未判定 → null；api 层 + memo 双层元素形状过滤）→ 滤 `name ∈ 当前方法论组` → 渲染 name + 理由 + 启动钮。无推荐零占位；**推荐只增行——不重排列表、不禁选、不阻断启动**。

**创作模式 toggle（9.8 / 生命周期修订）**：开启 = 会话级 `creationMode`（运行中拒改 + ui 乐观/回滚）；开启后 leader 议会协议段生效。议会成员生命周期由 `useCouncilMemberStates` / `findCouncilMemberState` 从父会话完整消息与选中通知单源派生（`queued | running | completed | partial | failed | aborted | unknown` + `reason`）：`ChildExecutionGroup`、`CouncilStatusBanner` 与 `ModelSelectionNoticeStrip` 共用该终态事实——`ModelSelectionNoticeStrip` 仅在 `queued` 态显示将来时「将以…发言」，终态/未知后展示对应完成/部分/失败/中止或中性已选模型文案及原因；`ChildExecutionGroup` 议会成员非 `completed` 终态或 `unknown` 结束态不标「已完成发言」、不触发 `.agent-child-group-dot--done` 完成绿闪。

## 五态 `SessionPermissionMode` 与极简两档工作台直切模型

0.5.0 底层统一保持五态 `SessionPermissionMode`（`AgentMode = WorkbenchState | 'auto' | 'suggest' | 'readonly'`），日常对话交互回归**极简两档直切**：

| 权限态 | 说明与前端/后端分工 |
|---|---|
| `execution`（执行态，**普通项目新会话默认持久态**） | 新会话默认以 `termination: { kind: 'manual' }` 进入持久执行态（**轮末不自动回收**），配 `backupScheduler.ts` `flushProjectBackupNow` + `preWriteCheckpoint.ts` 首次写工具前瞬时 Git 检查点兜底；对 Director 规划落盘与 E9 `applyStorySyncFeedback` 与 `auto` 态对等放行，避免模式互斥死锁；6A 已下线前端 `AgentSteeringBar` 与 `ProposalOverlayCard`（全走主输入框持久插话与后端 Git/回合撤销） |
| `discussion`（讨论态，纯只读刹车 / `00000` 示范书锁定态） | 作者点击输入框右下角无框幽灵盾牌按钮（经受守卫 IPC `workbench:set-mode` → `workbench.setNativeWorkbenchMode`）一键切入，立即吊销执行权并进入纯只读刹车（移除全部写/改工具，仅保留 6 大统一只读门面）；随时可再点盾牌切回持久 `execution`；`00000` 示范书沙盒三层硬拒切执行并在前端禁用执行项 |
| `readonly`（只读兼容档） | 后端不向模型暴露写入/diff/危险工具；执行前拒绝 |
| `suggest`（建议兼容档） | 后端允许 read/diff，写入结果由前端 DiffCard / PatchReview 人审流处理 |
| `auto`（自动兼容档） | 后端允许完整工具集（仍受 active skill `allowed-tools`、双轨评级与沙盒限制） |

**权限边界严格在后端**（`filterToolsForPolicy` / `assertToolAllowed` / `toolExecution.ts`）；前端 `agentDiffSlice.ts` 导出的 `WRITE_TOOLS` 白名单仅用于 DiffCard / patch review 展示。

## 写章链卡、中断横幅、暂停检查点与写作页联动（0.5.0 U4/U5 & 闭环契约）

### 1. `ChainRunCard`（对话栏写章链卡）
- **项目级虚拟锚**：挂载门 own 会话优先 → `chainRunAnchorByProject` 项目锚兜底（一链一归属一张卡）。paused 且视图会话无 `pausedReview` 时带 Resume 钮（leader 路径 `pausedReview` 在时不叠钮）。
- **`expectedRunId` 透传 + 异步切会话守卫（U4 已落地）**：点击续跑 / 重试必须携带 `expectedRunId`（杜绝 `expected-run-required`），并在异步调用前后守卫当前 `sessionId` / `projectPath` 未切换，避免跨会话误落回执。
- **讨论态续跑回落（U4 已落地）**：当用户在讨论态（`discussion`）触发链续跑时，优雅回落到合法讨论态续跑指令流，不静默吞点击。
- **冷重启检查点进度复水**：
  - 冷重启后 `agent:get-session` 从 `pi-durable.sqlite` 附带检查点进度（`completedNodes` / `completedNodeCount` / `failedNodeId` / `resumable` / `runId` / `status`），由 `hydrateChainModelProjection` 完整复水；
  - 卡片必须还原已完成步数与出错节点名，并呈现 **「继续写章（从第 N 步续跑）」** 入口（`N = completedStepCount + 1`），**严禁丢失进度退化为 `0/23 失败 / 准备中 / 重试`**。

### 2. `InterruptedWorkBanner`（中断续跑横幅）
- 展示项目级待恢复的写章链 / 批量 / 长任务进度（如 `已完成 1/23 个节点 · 出错节点：brief-reviewer-node`）。
- **`chapter-chain` 讨论态续跑契约**：
  - 后端 `agent:recover-interrupted-work` 在入队前同步校验 `execution` 权限；校验未通过时不提前写入 `resumedIds`，返回结构化拒因；
  - 前端在 `discussion` 态点击「继续」时**严禁静默关闭横幅**：必须保留横幅可见，对齐 U4 切会话回落发送讨论态续跑指令，或明示切入执行态的操作引导与错误反馈。

### 3. `WritingPausedRun`（写作页 & 对话栏暂停检查点卡）
- 消费 `pausedReviewBySession` / `escalateFindingsBySession` 与 `session.currentChapterReview` 检查点数据。
- **区分合法暂停态与父会话已中止态**：
  - 对处于 `brief` / `planEscalate` 阶段（`review === null`、按 `episodeId` 承载、`unanswered` + `domain-wait` 的合法 paused director 根）的检查点，必须匹配 `parent_session_id` 并渲染可操作的**续跑 / 修改规划**或 **`EscalateAdjudicationCard`** 裁决交互，告别假性不可用；
  - 当父会话已处于 `cancelled=1` / `aborted` 终态时，展示明确的 **「该会话已中止」** 语义状态与重开指引，不再统一兜底输出模糊的 `workbench.continuation.unavailable`。

### 4. `WritingPage` 模型芯片、`ChainTimeline` 与检索可观测提示
- **非已完成链真实模型芯片（U4 已落地）**：`WritingPage` 通过 `modelChipView` + `activeModelBySession[observedChainId]` + `modelConfig` 解析并展示运行中/暂停/失败写章链的真实模型名（零「模型未知」占位）。
- **`ChainTimeline` 节点折叠标签（U4 已落地）**：所有可展开节点详情块必须渲染明确可访问文本标签（如 `t('enhancedRuntime.actions.openDetails')` / `aria-expanded`），**严禁出现孤立无标签的 `▶` 符号**。
- **SDK-NWM / 检索通道可观测提示**：工作台消息回执与检索工具卡在 `query_story` / 知识召回诊断摘要中显式标出命中的真实检索通道（`FTS` / `sqlite-vec` / `NWM` / `ONNX Rerank`）及降级说明，消除检索黑盒。
- **2A 写后改稿三层防遗忘 UI 联动**：写作页显式「同步本章状态」一键按钮 + 离页前确认（10 分钟同章冷却防打扰）+ 冷重启右下角 Toast 通知（一键同步 / 定位章节），状态机细节见 [state-management](state-management.md)。

## DiffCard / child 事件 / session 持久化 / 双向联动

- **`PendingDiff` 是 union**：`{kind:'chapter'}`（整章改写）| `{kind:'passage', originalText, replacement, anchor: SelectionAnchor}`（选段改写）。suggest 模式：整章走 `DiffCard`，选段走 `DiffCard` + `SideBySideDiff`。
- 选段原文漂移 / 多处命中 → `AgentPassageResolveCard` 列候选定位（`pendingPassageResolve`）。DiffCard 优先按 `toolCallId` 匹配（回退 `fileName`）——多个未命名并发改写靠它防串卡。
- **child 事件**（`spawn_agent` / skill 内 runLoop 的消息回流）：`{source:'skill'|'subagent', role, sessionId, depth(父=0起), event:{type:'assistant'|'tool', data}}`；渲染带 `[subagent:role:dN]` 角标（`N>1` 时），父会话最终只收一条 done。
- **session 持久化**：`{projectPath}/.closure/sessions/`（`index.db` 索引 + `{id}.jsonl` 完整消息 + `{id}.meta.json`；SQLite 只做列表/搜索/排序索引，大文本留 JSONL；per-project 隔离，见 [agent/agent-runtime](../agent/agent-runtime.md)）。
- **发送附上下文与跨会话引用（Wave 17 `SessionAttachment`）**：`sendAgentMessage` 自动附当前编辑章节（`activeChapterId` + content 前 1500 字）+ `pendingAttachments` 结构化透传，存 `userMsg.references` 渲染引用卡。Wave 17 新增 `SessionAttachment`（`type: 'session'`）：`AgentHistory` 为非当前、非派生历史行提供 Fluent `<Button>` + `<Tooltip>` + `<FluentIcon name="quote"|"check">` 引用入口（全屏历史视图点击后切回 `chat` 并聚焦 `.agent-input-textarea`，展开态右侧历史细栏传 `keepOpenOnQuote` 保持展开支持连点多会话）；`agentSessionSlice.addAttachment` 拦截自引用当前 `agentSessionId` 并按 `(type, id)` 去重；`ComposerAttachmentChips` 与 `AgentMessageItem` 渲染 `data-attachment-type="session"`（`history` 图标 + 会话标题 + 可移除 `×`）；后端 `agentIpc.ts:streamMessage` 经 `resolveSessionAttachmentsForMessage` 剥离渲染端伪造正文并同项目校验后注入有界 digest，同时 `recall_story(mode="sessions")` 与 `sessionStateNote` 动态会话雷达构成跨会话接续闭环。tool 结果按权限态落地。

## 会话生命周期健壮性

- 切项目必须 `resetAgentForProjectSwitch`（`projectSubscription` 触发）：清 session / messages / `pendingDiffs` / `pendingToolConfirm` / `agentModelRef` / passage 并 abort 在跑 run——否则旧项目 pending diff 被 Accept 写进新项目。
- `streamAgentMessage` promise 必须 `.catch` 复位 `agentLoading`（reject 未发 error 事件时防 spinner 卡死；带 `sessionId` 守卫不误伤新 run）。
- `setAgentModelRef` 用代次令牌：过期失败回滚不覆盖用户当前选择；运行中切换排队到下一轮。
- `cancelAgent` 同时清 `pendingToolConfirm` / `pendingDiffs` / `pendingPassageResolve` 并立即清空该会话的 `agentRunPhaseTracker` 状态，且记录 `abortingSessionIds` / 在途 `abortAgentRun` 收敛 promise——用户停跑后百毫秒内立刻重发时，`sendAgentMessage` 短等待（上限 1.5s）后端租约释放再发起新轮，避免撞上 `conversation-busy` / `session_run_active`。
- `agentError` 用 i18n key（`key: detail` 形态由 `AgentMessages.renderError` 翻译），不向用户暴露内部函数名。

## IPC 流式协议

```
agent:stream-message  -> 发送消息（返回 StreamAgentMessageResult：含 rejected 结构化拒绝形态）
agent:stream-event    <- 推送事件（payload 恒带 projectPath）
  assistant { id, content, toolCalls, reasoning?, kind? }
  tool       { id, results }
  child      { source, role, sessionId, depth, event }
  delta      { messageId, channel:'text'|'reasoning', delta }    # 真流式；messageId=预分配 assistantId
  chain-delta { nodeId, seq, phase, delta }                       # 链节点流（仅 writer 阶段二 text）
  chain-node-done { nodeId, status }                              # 哨兵 nodeId='__chain_run__' 为链终态
  confirm_required { callId, name, input }
  compaction { compactedCount }                                   # 前端 toast 提示历史已压缩
  run_phase  { phase, detailKey?, startedAtMs, queuePosition?, activeHolders?, slotLimit?, toolName? } # 全周期阶段可观测（preflight/queued_slot/connecting/waiting_first_token/retrying/tool_running）
  runtime_incident_card { card }                                  # 纯本地零模型结构化故障卡（CAP=5，按 session+epoch 隔离）
  done { status } / error { message }
```

确认 tool：`agent:resolve-confirmation { sessionId, callId, approved }`。

## 流式呈现与多会话可见性

- **delta 缓冲不进 zustand**：`agentStreamBuffer.ts`（leader+child 双缓冲）与 `chainStreamBuffer.ts`（`(nodeId,seq)`）用模块级 Map，250ms flush。flush 时**缓冲非空但占位缺失 → 重建占位**；终帧/哨兵 delete 前**同步 force flush**（防丢 ≤500ms 尾巴）；降频门按 entry（文本长度级）非全局扫描。
- **出字分片与 Wave 17 真 L→R 零重建**：`useStreamChunks(tailText, tailStart, { effect, active, revealed, track })` 片段 key = 绝对偏移，50ms 窗内归并，单条 fresh ≤ 12，暴露 `freshTimings`（保留 `StreamChunk` 既有契约）；挂载时既有文字全部 settled；非活跃 / 直出 / 特效「无」/ 减少动态时退化为单个 settled 片段；全局同时播放 > 3 路时后开始的消息整段降为 `fade`。偏好 `streamTextEffect`：`glow`（默认）/ `ink` / `stardust` / `none`。Wave 17 起 `AgentMessageItem.tsx` 的 `ActiveStreamingBlock` 配合 `markdown.ts`（`extractPureTrailingTextAppend` / `appendActiveStreamTextInPlace` / `pruneSettledStreamSpans` / `snapshotLiveFreshSpans` / `syncCaretAnchorInPlace`）消除每帧 `dangerouslySetInnerHTML` 重建，纯尾追加原位 append `<span class="stream-chunk closure-stream-reveal is-fresh">`（`closure-stream-wipe-ltr` 250% 羽化 L→R 擦出，`stardust` 附独立未裁切 `.closure-stream-spark`），结构变更以负 `animation-delay` 无缝续播；同时挂载期锁存 `initialTypewriterEligibleRef` 修复旧渲染期 500ms 截断，且 `agentSessionSlice.ts` 在 `switchAgentSession` 与 `cancelAgent` 从 `fetchAgentSession` 水合出的历史消息一律盖章 `settledHistory: true`，彻底根除手动切换会话触发 500ms 打字机卡顿（真实流式仍走 `agentEvents` → `agentStreamBuffer`，不受影响）。
- **typewriter 真禁**：streaming 时 hook `enabled:false` 完全静止；快照轨启动条件独立 `snapshotActive = isStreaming || isAnimating` + `everStreamedRef` latch 防 settle 时 index 归零全量重放。
- **全周期阶段与 Pre-TTFT 60s stall 看门狗（`agentRunPhaseTracker.ts` + `AgentRunPhaseIndicator.tsx`）**：
  - `agentRunPhaseTracker.ts` 为零循环叶模块，按 `sessionId` 严格隔离追踪活跃轮次的 `runStartedAtMs` / `lastActivityAtMs` / `phase` / `hasReceivedFirstDelta` / `stalled`，使用单一递归 `setTimeout`（1s tick，零裸 `setInterval`，无订阅者或轮次结束立即停表）。
  - 覆盖完整 `activeSessionRunning` 周期（无论 `streamBuffers` 是否为空，含 Pre-TTFT 预检、槽位排队、连接握手、重试与工具间隙）；收到 `run_phase` / `delta` / `assistant` / `tool` / `model_retry` 立即刷新活性并摘除 `stalled`，`done` / `error` / `question_pending` / `cancelAgent` / 会话删除 / 切项目彻底清空。
  - `AgentRunPhaseIndicator.tsx` 仅原位升级现有 `.agent-turn-thinking-row` 单行 inline 状态槽（不叠新卡、守住 `agent-panel-status-mount-whitelist`）：按 `run_phase` 精准显示 10 语阶段文案与排队位次，达 `>= 5s` 起轻量显示 `tabular-nums` 耗时（`18s` / `1m 12s`），静默 `>= 60s`（`STREAM_STALL_MS`）原地升级为柔和警告提示；`TurnTrace`（Stage 2 工具间隙）经 `useSessionRunPhaseSummary` 同步承接阶段与卡顿提示而不触发每秒重渲。
- **Composer 速率表防假活（`ComposerSpeedMeter.tsx`）**：当本会话 `activeSessionRunning === true && !isLive`（本轮尚未进入实时流式输出）时，严禁回落展示上一轮的 `historyCalibrated` 速率——首轮无历史时保持静默返回 `null`，已有历史速率时切为中性等待态（`-- tok/s` + `agent.composerSpeedWaitingTitle` tooltip），待本轮 `isLive` 立即切回 `~XX.X tok/s`，仅回合结束空闲态展示最新定稿校准速率。
- **贴底跟随 = pin/unpin 意图状态机**：pin 态以容器 scroll 事件为单源（离底 ≤160px → pinned；> 160px → unpinned）——pinned 时跟随落底（`scrollTop` 直赋非 smooth）；unpinned 不打扰。触发游标 = `contentRevisionCursor` 全表扫 + loading / error / 链卡挂载 / 三类通知条长度。强制滚底（真人 user 追加 / 提问卡 0→>0）与会话切换无条件落底并重置 pinned。
- **重试锚卫生**：`retryContent` 过滤合成 user 指令（`SYNTHETIC_USER_PREFIXES`）；truncate 成功清 `agentError`。
- **子 agent 组活跃 = 派发级非 turn 级**：`live 占位 ∨ (leader run 在途 ∧ 10s 迟滞窗内有事件)`；leader 终态迟滞立即失效。展开方向所有权 `userLastManualRef`；每类持续动画同屏至多一处，仅首个 live 组旋转。
- **剥信封**（draft-writer 阶段二产物是 JSON）：渲染层纯函数 `chainEnvelope.ts extractChainDraftView`——`"text"\s*:\s*"` 锚点前不渲；逐字符转义还原；增量切在转义序列中间时尾部挂起等下一增量；未转义 `"` 闭合后不渲；畸形 fallback 原样。store 的 `streamText` 保持原始累积，函数幂等。

## diff UI 不变式

- **并排 diff 必须 CSS grid 按行渲染**：每个逻辑行（`DiffLine`）的左右 cell 占同一 grid row（`display:grid; grid-template-columns:1fr 1fr`），浏览器同步行高。
- **渲染期 O(n·m) DP 必须有长度闸**：React render / useMemo 期同步执行的字符级 DP（LCS/Myers），对成对运算两串之一加长度上界（经验上限 256²×8B ≈ 524KB），超限回退粗粒度（整块换）；`diffCjkChars` 必须显式闸。
- **两层 diff（GitHub 范式）**：行级 `computeDiff`（贪心 lookahead-10）定 changed 行 → 词级 `diffLineWords`（token LCS）画红绿词块。算法在 `shared/diff/{tokenize,wordDiff}.ts`。
- **中文用码点迭代**（`[...str]` / `codePointAt`）非码元索引（`str[i]`）；CJK 切 token = 连续 `\p{Script=Han}` 整串；`refineCjkPairs` 对成对 cjk 块内部做字符级 LCS。
- accept/reject 维持整 diff 级；支持 unified / split 视图切换 + readonly 模式。

## 机器级文件工具的 suggest 档审阅

非 creative field 的写工具（机器级文件，如 `author_profile_update` 写 `~/.closure/author_profile.md`）做 suggest 档人审卡：① 工具不进 `WRITE_TOOLS`；② `AgentMessageItem` **渲染期**在 `WRITE_TOOLS` 判定**之前**按 `metadata.type === '<专用类型>'` 拦截（如 `author_profile_patch` / `setting_md_patch`）→ 专用卡组件；③ 专用 slice 存 resolved 二值（applied/rejected 不共徽标）+ busy 互斥；④ accept 走**专用 IPC 重放原始载荷**（不写 stale after 快照）。`WRITE_TOOLS` 工具的 autoApply 直落结果（非 envelope，metadata `{ok,applied}`）须同位拦截进 stepResults。

**空态邀请卡**：chat 空会话升级既有 `agent-messages-empty` 位（标题 + 邀请句 + 示例 chip），chip 点击 `sendAgentMessage(预填)` 走正常 send 链路，零合成消息特例。

## `field_patch` 来源切分（写章链产物 vs 对话指挥产物）

- **判据机械可分辨**：`field === 'chapter_candidate'`（终稿 `chapter_accept` envelope）是唯一写章链产出的 patch；其余 field 全是 leader 对话产物。挂载切分：`chapter_candidate` 审阅挂写作页产物区（`ChainOutcome` children 槽）；对话栏 `AgentPanel` 渲染过滤（`excludeChapterCandidate`——出轻量通知卡跳写作页）。
- **混合批对称保护**：被过滤隐藏的批，任何整批动作（apply / reject / clear）都不得静默携带或丢弃（apply 传 `excludeFields=['chapter_candidate']`，Reject All 先清非链选择再重 stage 排除集）。
- `chapterDerivationSlice` 重提取 staging 前查目标键：已有**异 runId** 待审批不覆写 + 警示 toast；`agentSessionId` null 时不得发「已待审」成功态 toast。

## 校验议题进对话 + leader 收尾契约

- **对话即主入口**：校验/审核发现由 leader 在回复文字里提，用户在对话里说改，leader 调既有工具落地——不另建独立待办聚合台账。
- **`present_result` 收尾工具契约**：plan / discuss 软门模式下，leader 停下等回应前必须调 `present_result`（含空正文 `summary` 兜底，防止无内容空回）；`awaiting=true` → 消息标 `kind:'intent_restate'` → UI 只对最新（`isLatest`）restate 消息显确认按钮。**三条消息重同步路径（`done` / `cancelAgent` / `switchAgentSession`）都要透传 `kind`**。
- **对话解决执行闭环复用既有工具**：统一 `InsightCard` 展示组件 + action 注入模式。

## 涟漪诊断、参与档位与批量编排

- **涟漪诊断消费闭环**：`diagnose-impacts.ts` on-demand 复合诊断（L1 纯代码候选缩小 + L2 LLM 语义过滤，禁读 prose 正文，读 world-state events + scene 结构字段）；stale 驱动批量 + 用户确认触发。
- **参与档位**：智能自动档 + 手动 3 档（`steer` / `balanced` / `hands_off`），正交于 `permissionMode` 与 `behaviorMode`。auto-trust 双机械门：① `severity === 'block'` 永不自动采信必上呈；② 仅 `hands_off + trustAdjudication=true` 才自动采信。
- **批量 = leader 驱动**：`start_batch` / `batch_status` / `end_batch` + `.closure/batches.json` 磁盘状态（project 级单活跃 + 孤儿可接管）；`batchId` / `batchKind:'report'` 由运行时纯代码盖章，UI 按契约字段分组（`BatchGroup`），三条重同步路径必须透传。

## `InsightCard` 统一洞察卡

- **单一家园 + 数据驱动生死**：结构议题住 `PatchReviewIssues`、Reader-Audit findings 住对话流 `ReviewFindingsCard`、guard findings 住 `ChapterReviewPanel`；三处复用 `InsightCard`。
- **对话卡新鲜度门**：同 `chapterId` 的最新 findings 消息为唯一可操作锚点（空 items 也算已审核锚点）；旧卡组 muted + apply/ignore/预填全禁用。
- **「应用」双形态 + `agentLoading` 门**：单击直发（`sendAgentMessage`）；展开态「应用并补充」= `presetDraft` 预填输入框不直发。`applyDisabled={agentLoading || stale}`。
- **忽略 = 会话级全局 dismissed**（`insightInteractionSlice`）：键 = locale 无关的 source i18n key + title + quote + `registerProjectReset`；列表 key 严禁使用数组 index。
- **替换呈现位纪律**：替换默认呈现位前须核对原组件信息承载清单（如 `ReviewFindingsCard` 卡组尾保留 `result.output` 兜底）。

## Convention：提问卡（`CandidateQuestionCard`）、桥警示条（`BridgeNoticeStrip`）与会话列表级联删除（`AgentHistory`）

- **提问卡（`CandidateQuestionCard`）**：数组多槽 `pendingQuestionsBySession`（`questionId` 键幂等覆盖）；无预选默认；`AgentInput` 提问门接管输入面；`switchAgentSession` 快照 merge + prune 兜底丢事件。
- **桥警示条（`BridgeNoticeStrip`）**：session 级 per-run 列表 `bridgeNoticesBySession`（cap `BRIDGE_NOTICE_CAP=5`）；**相邻折叠必须落 dispatcher 层**（`agentEvents.ts` 同 `kind+toolName` 原地 `count+1`），`count > 1` 渲染 `×{n}`；新增 notice kind 须同步 5 面（agent types / UI wire / `agentEvents` / `AgentMessages` / 10 语 `agent.yaml`）。
- **会话列表派生行与级联删除（`AgentHistory`）**：`sessionListIncludeChildren` 驱动 `loadAgentSessions`；派生行（child / 链桩 `isChainStubSession`）点击进只读检视态（`viewRole` 在 slice 单点推导）；级联 N 预估打开确认框时拉 `listAgentSessions(path, {includeAllRoles:true})`；删除拒因（`chain-run-active`）走 toast 不写 `agentError`；`deleted[]` 逐 id 走 `cleanupAfterSessionDeletion`（含 tombstone）；派生行删除跳过 UI 侧预 abort。

## 验证

```bash
pnpm --filter @closure/desktop-ui typecheck
pnpm --filter @closure/desktop-ui test    # agentProjectSwitchReset / agentSessionProjectIsolation / chainRunCard 等
```
