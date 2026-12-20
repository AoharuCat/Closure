# agent 运行核心 — runLoop / 五态权限 / Native 合同 / 持久化 / 流式契约

> Closure `@closure/desktop-agent` 单 agent 运行核心（0.5.0 已落地：2026-11-24）。源码：`apps/desktop/agent/src/{agent,provider,engine,runtime}/`。
> 关联基准：[creation-loop-and-tools-contract.md](creation-loop-and-tools-contract.md)、[context-management.md](context-management.md)、[prompt-yaml-contracts.md](prompt-yaml-contracts.md)、[tool-gateway.md](tool-gateway.md)、[../shell/durable-runtime.md](../shell/durable-runtime.md)。

---

## 1. 这一层 owns 什么

- **run loop**（`agent/loop.ts`）：单 agent turn 循环——工具过滤 → 上下文准备 → 生成 → 参数解析 → 经 ToolGateway 并行执行 → 回写。
- **五态工具策略**（`runtime/toolPolicy.ts`）：`SessionPermissionMode` 权限裁决、工具分级、`autoApply` 档位强制与活跃 skill 收窄。
- **只读子代理收敛与单轮 `readContext` 透明化**（`runtime/workflow/childAndBgRuntime.ts` + shell `toolExecution.ts` / `readContextQuestions.ts`）。
- **session 与持久化**（`agent/session.ts` + `agent/persistence.ts`）：LRU 会话缓存、会话树（`primary`/`child`/`fork`）与 per-project 3 层混合存储。
- **agent 定义加载**（`agent/agentDefinitions.ts`）：项目级 `<role>.md` 覆盖与角色静态白名单（零幽灵工具红线）。
- **LLM provider 与流式事件**（`provider/ipc-provider.ts`）：shell 注入式生成、稳定前缀组装与全链流式中断契约。

---

## 2. `runLoop` 与当前 Native 生成合同

### 2.1 `runLoop` 核心循环（`agent/loop.ts`）

每轮执行顺序：
1. **工具过滤**：`filterToolsForPolicy` 按 `SessionPermissionMode` + 活跃 skill `allowedTools` + `creationMode` 门控收窄可见工具；`appendToolDescriptions` 拼接工具说明。
2. **上下文准备**：调用 `prepareContext`（[context-management.md](context-management.md)），超预算时触发压缩并按 message id 对齐。
3. **生成与解析**：调用注入的 `generate`；有 `toolCalls` 时解析 JSON 参数，对畸形返回（如 `"{}{...}"` 或嵌套 JSON 字符串）做末 `{` 兜底并回写修正 `call.arguments` 防污染历史；无 `toolCalls` 且 `finishReason === 'length'` 注入续写提示（连续 3 次中断）。
4. **经统一 Gateway 并行执行**：`Promise.all` 必经 [tool-gateway.md](tool-gateway.md)（权限 / 方法论 / 档位 / manifest / durable occurrence & intent），严禁绕过直调 `tool.execute`。
5. **终止与中断保护**：工具返回 `terminal: true`（如 `skill`）立即结束本轮；连续 3 轮全工具错误触发熔断；`abort` 全程贯穿，aborted-with-toolCalls 合成配对 tool 结果保持历史结构合法。
6. **入口快照不变量**：`opts.messages` 可能是 `session.messages` 活引用，**入口必须快照 `baseMessages = [...opts.messages]`**，循环内不重读。

### 2.2 Native 生成合同（2026-11-08 生效）

- 生产执行由 Native host 持有；旧 `runLoop` 的内部轮数硬停止策略不再适用于普通模型生成。`maxRounds` / phase `budget` / checkpoint `roundLimit`/`roundsUsed` 仅作估计与观测，不得拒绝合法的工具后续生成、格式修复（仍限 1 次）、方法论轻推或同计划续文；真实连续工具错、主动取消、权限/源漂移拒绝与服务商输出上限各自保留。
- 显式子成员结果以 Native terminal 的 `content` / `status` / `committedRounds` 为准，严禁从被逐出的 `SessionState.messages` 拼接。`onTerminal(terminal, execution?)` 携带 `childSessionId` / `childRequestId` / `resolvedModelRef` / `perspective`；claim 前失败不补造执行身份。

### 2.3 只读子代理统一收敛护栏

将 U2-A 在 `search-boost-searcher-agent` 验证通过的三件套下沉至 `runtime/workflow/childAndBgRuntime.ts`，统一覆盖全部只读子代理（上限合理放宽至 **`12` 轮**，替代旧 8–10 轮易爆上限）：
1. **`N-2` / `N-1` 收敛提示注入**：临近步数上限前主动提醒停止发散检索、整理已得证据；
2. **末轮禁工具强制总结**：最后一轮剥离工具面，强制基于已有工具返回输出结构化结论；
3. **超限实证兜底**：若仍触发上限或中断，仅从已落袋真实工具返回组装实证兜底摘要，根除 `cli-native-visible-round-limit-exceeded` 报错刷屏且绝不编造未查证事实。

---

## 3. 五态权限策略与单轮 `readContext` 透明化

### 3.1 `SessionPermissionMode` 五态与工具分级（`runtime/toolPolicy.ts`）

- **五态枚举**：`'discussion' | 'execution' | 'readonly' | 'suggest' | 'auto'`（完整语义见 [creation-loop-and-tools-contract.md](creation-loop-and-tools-contract.md#2-五态权限不变量sessionpermissionmodews-2)）。
  - `discussion`：讨论态，移除全部写/改工具，保留只读工具与 `workbench_request_execution`。
  - `execution`：执行态，已获本轮工作台授权，shell `toolExecution.ts` 校验授权 `scope.targets` + `scope.tools`（`write_file` 禁直写 `chapters/**`、`settings/**`、`project.yaml`），且对 **Director 落盘与 E9 `applyStorySyncFeedback` 与 `auto` 完全对等**。
  - `readonly`：纯读，禁 `write` / `diff` / `dangerous`。
  - `suggest`：变更产 patch/diff 呈作者审阅，禁绕审直落盘。
  - `auto`：全权态，经自审闸门后可直落盘。
- **工具分级 `classifyTool`**：`read` / `write` / `diff` / `dangerous`。外部工具须经可信 manifest 登记，未登记即检疫（不得借旧内部未知默认 `read` 获权）；链内无 envelope 写工具必须显式登记 `WRITE_TOOLS`。
- **skill 权限收窄**：`stricterMode(sessionMode, skillPermission)` 取更严者，skill 永不可放宽会话权限。

### 3.2 单轮 `readContext` 透明化契约

- 叙事/图册/设定读工具与文件检索受单轮 `readContext` 管控；当 `project.yaml` 的 `meta.id` / `episode_outlines` / `novel.chapters` / 角色卡变更导致 `factsHash` 失配时，触发 `read-context-unavailable:source-changed`。
- **透明透传铁律**：`toolExecution.ts` 与 `unified-retrieval.ts` 严禁隐藏或吞掉 `source-changed` 原因码，必须返回结构化原因与明确强指引——**禁止继续并行盲试其他读工具，立即调用 `ask_author(readContextChoices)` 重新绑定阅读范围**。
- **零幽灵白名单**：`agentDefinitions.ts` 及所有角色白名单中严禁存在未注册幽灵名（清除 `overview_read` / `character_graph_read` / `story_decisions_read`）。

---

## 4. Session 管理、3 层持久化与 Provider 注入

### 4.1 Session 与会话树（`agent/session.ts`）

- 内存 LRU `MAX_CACHED_SESSIONS = 20`，**`running` 状态会话不可淘汰**；LRU 不充当 transcript 或 durable run 权威。
- 会话树含 `parentId` / `children[]` / `sessionRole: 'primary' | 'child' | 'fork'` / `branchFromMessageId`；嵌套上限 `MAX_SPAWN_DEPTH = 5`（超限抛 `SpawnDepthExceededError`）。
- 运行中切模型写内存态 `pendingModelRef`，下一 turn 生效；消息 `classifyRetention` 区分 `critical`（用户消息与 `methodology` 载荷）/ `compressible`（>2000 字符普通工具输出）/ `normal`。

### 4.2 3 层混合持久化（`agent/persistence.ts`）

存储于 per-project `<projectPath>/.closure/sessions/`（由 `WORKSPACE_DIRECTORY_NAME` 单源解析，兼容读取老项目 `.orison/sessions/`；与机器级 `~/.closure/data/projects.db` 职责分离）：

| 层 | 文件 | 职责与写法 |
|---|---|---|
| **JSONL（真源）** | `<sessionId>.jsonl` | 完整消息历史；经单一权威 awaited sink 落盘并 fsync，失败必须显露 |
| **JSON meta** | `<sessionId>.meta.json` | 恢复元数据、会话树、`ContextState` 与 `pinnedContext[]`；`atomicWriteFileSync` 覆盖 |
| **SQLite 索引（可选）** | `index.db` | `WAL` 模式加速列表/检索；native 不可用或写入失败时降级 JSONL-only |

- `<sessionId>.continuations.json` 保留最近 20 个分支快照；MR-1 outbox、`.jsonl.deleted` tombstone 与 occurrence FIFO 配对见 [../shell/durable-runtime.md](../shell/durable-runtime.md)。
- 项目级覆盖定义 `loadAgentDefinition` 按 `<projectPath>/.closure/agents/<role>.md`（兼旧 `.orison/agents/`）→ `.claude/agents/<role>.md` → `extraRoots` 查找。

### 4.3 Provider 注入与缓存键（`provider/ipc-provider.ts`）

- agent 碰 LLM 必经 `setGenerateTextFn` 注入（未初始化抛 `'generateText not initialized'`）；`messagesToPayload` 按 `system` → `[Pinned Context]` → `<history_summary>` → 消息 → 工具定义组装。
- `sessionKey` 区分 `dialogue:<sessionId>` 与 `chain:<id>` 族，不同逻辑循环分键防缓存互踢；HTTP Anthropic 断点在 dialogue 主调用置 `cacheControl: true`，压缩摘要经 `CONTEXT_SUMMARY_TASK_TYPE` 门控排除。

---

## 5. 流式生成与事件契约

1. **签名与直调**：`GenerateTextFn` 第三参 `callbacks?: { onDelta?: (d: GenerationDelta) => void }`，返回含 `reasoning?` 与 `usage?`（供 EMA 校准）；shell `agentIpc` 按 `onDelta` 有无直调流式/非流式网关，零额外 IPC 序列化。
2. **稳定锚与终态哨兵**：
   - 对话 `RuntimeEventPayload` 的 `delta` 携带 `runLoop` 预分配的 `assistantId`，终帧复用同 ID 实现 UI 无缝替换。
   - 写章链事件 `chain-delta` / `chain-node-done` 以 `nodeId === '__chain_run__'`（`done` / `error` / `aborted` / `paused`）作为链终态唯一权威；**error/abort 路径必须补发哨兵**，防基础设施硬错被兜底错标为用户中断。
3. **中断落盘与流式判定**：
   - `producedContent` 仅认实质内容 delta（`text` / `thinking` / `input_json`），不把 `message_start`/`ping` 当已产流；已产流后中断抛 `StreamInterruptedError` 不重试。
   - 中断落盘 `kind: 'aborted_partial'` 的丢弃门为 `!text && !reasoning`（仅思考中断同样落盘）。
   - `present_result` 盖章门为 `presentResultAwaiting && !abort.aborted`（`.some()` 扫描）。
4. **链级并发守卫**：`activeChainByProject`（`workflow.ts` 模块级，holder = `sessionId`）在链层级拦截同项目并发写章并返回 `chain_run_active|heldBy=<sessionId>`，不得复用 shell run 租约（否则 leader 会拒绝自己的 `write_chapter`）；释放点在终态 `finally` / `clearChainSnapshot` / `deleteSession` 三处对称（`paused` 期间保持持有）。

---

## 6. 反模式红线

- ❌ 循环内重读 `opts.messages` 活引用、跳过 `assertToolAllowed` 或绕过 ToolGateway 直调 `tool.execute`。
- ❌ 隐藏 `source-changed` 原因码让模型盲试重读，或保留未注册幽灵工具名。
- ❌ 依靠内部轮数余量硬截断 Native 合法生成，或把只读子代理放任撞 10 步报错而不走 `childAndBgRuntime` 收敛三件套。
- ❌ 链级 catch 返回 tool result 却漏发 `__chain_run__` 哨兵；abort 落盘门只看 `text` 漏看 `reasoning`。
- ❌ 条件选日志方法后 unbound 调用（`(cond ? logger.info : logger.warn)(...)`，pino 9 抛 `this=undefined`）。
