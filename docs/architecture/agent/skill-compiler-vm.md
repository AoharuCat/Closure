# skill compiler VM — 「prompt-as-program」编译执行机

> OrisonSpace `@orison/desktop-agent/src/skill/`（18 文件 ~1600 行）。「prompt-as-program」编译执行机——skill VM 留给真正 prompt-as-program 的 skill，**非 Closure 编译器宿主**（ADR-3 编译器层消解）。

## 哲学：codify > prompting（directory skill = prompt-mode）

directory SKILL.md 以 **prompt-mode** 加载：`skill` 工具按需把完整 `SKILL.md` 内容 + 资源清单注入对话，模型按指令继续调普通工具或 `skill_resource_read` 显式读资源，权限由后端 session mode + skill `allowed-tools` 强制。**不编译成 DAG**。

## skill 定义（NormalizedSkill）

`skill/types.ts:NormalizedSkill`——归一化后的 skill：

- `format: 'directory' | 'manifest'`——目录型（SKILL.md + references/scripts 资产）或 manifest 型。
- `workflowMode: 'prompt' | 'inline' | 'workflow'`——执行模式。
- `assets: { references[], scripts[], assets? }`；`prompt`（原始）+ 可选 `workflow: { steps[] }`（manifest 显式步骤）+ 可选 `compiledPlan`（编译产物，见下 deprecated）。
- `capabilities[]`——能力集（load_reference / delegate_skill / ask_user / spawn_agent）。
- `permission`/`allowedTools`/`visibility`/`priority`——权限与可见性（对接 [agent-runtime](agent-runtime.md) 工具策略）。

格式适配器归一化磁盘格式：`directoryAdapter.ts` / `manifestAdapter.ts` / `normalize.ts`。加载发现：`loader.ts` / `loadSkillFromDir.ts` / `catalog.ts` / `discovery.ts`（项目 `.closure/skills`〔兼容回退 `.orison/skills`〕+ 用户全局 `~/.closure/skills/` + 内置 `resources/skills/`）。

## ⛔ compileDirectorySkill 已废弃，勿用

`compileDirectorySkill`（`skill/runtime/compiler.ts`）——markdown skill 编译成 ExecutionPlan DAG 的路径——**零调用方 dead code**（directory SKILL.md 走 prompt-mode，`directoryAdapter.ts` 设 `compiledPlan: undefined`）。**新工作不要调它，不要依赖 compiledPlan DAG 路径**（待该函数与 DAG 执行路径一并移除）。

## 执行：createWorkflowExecutor（workflowExecutor.ts）

`executeSkill(skillName, context)`——**实际走 `workflow.steps`（manifest 显式步骤：prompt/tool/checkpoint/confirm/skill）或单 prompt 回退**（compiledPlan 永远 undefined，DAG 图遍历仅 legacy 参考）：

- **深度守卫**：`skillDepth > MAX_SPAWN_DEPTH`（5）抛 `SpawnDepthExceededError`，防 skill→skill 循环图无限嵌套。
- **可恢复**：从 `priorRunState`（skillRunState）恢复——跳过 `completedNodeIds`，从 `currentNodeId` 继续；`ask_user` 暂停点收到 user input 后把回答记入 `userResponses[NodeId]` 并继续；后续 instruction 节点把累积 `userResponses` 拼进 prompt（`formatUserResponses`）。
- **ask_user / spawn_agent 首跑暂停**：遇 ask_user 节点 → 设 `pendingUserAction` + `requestConfirmation` + break 等用户回答；首次执行遇 spawn_agent 暂停等用户响应（不自动派发）。
- **工具抑制启发式**：按后续节点动态 `suppressAllTools`/`suppressSpawnAgent`/`suppressWriteTools`——如 instruction 后紧跟 ask_user，则抑制工具防 prompt 自主推进。
- 返回 `WorkflowExecutionResult { outputs[], checkpoints[], pendingConfirmations[], nested[], skillRunState }`。

**注入式原语**（`WorkflowExecutorOptions`）：`executePrompt` / `executeTool` / `requestConfirmation` / `dispatchAgent` 全部由调用方注入——**VM 与 LLM/provider 解耦**，纯逻辑可测。节点原语执行器 `primitiveExecutor.ts`；脚本 `scriptRunner.ts`；引用解析 `referenceResolver.ts`（带 cache）。

## 注册表：热插拔 scope（registry.ts）

`SkillRegistry`：全局 `skills` Map + per-scope `scopedSkills`（项目级热插拔）。

- `get(name, scope)`：scope 内 skill 覆盖全局；`scopedManagedNames` 记 scope「拥有」的名字（scope 内缺失**不** fall-through 到全局）。
- `replaceAll(skills, scope)`：热重载某 scope 全部 skill（managedNames 追踪）——项目 `.closure/skills`（及兼容回退 `.orison/skills`）改动可热替换。
- `resolveByTrigger` / `has`——查找接口。

## 插入 agent 运行（tool/skill.ts + SkillExecutorRef + skillRunState）

skill 经两条路径接入 [agent-runtime](agent-runtime.md) 的 runLoop：

1. **'skill' 工具**（`tool/skill.ts`）：agent 调 `skill {name, input?}` → `skillExecutor.loadSkill` → `renderSkillPayload(skill)`（完整 SKILL.md 指令注入上下文）+ 设 `metadata.activeSkill = {name, allowedTools, permission}`——loop.ts 读此 metadata 收紧后续工具策略。**渐次披露**：name 缺失/未找到时列可用 skill 名让模型自选。skill 工具结果带 `terminal: true`（输出即答复，loop 不再复述）。
2. **SkillExecutorRef**（`types.ts`）：`executeSkillByName` / `runSubagent` / `loadSkill` / `listSkillNames`——runLoop 经此调 workflowExecutor（directory skill 走 prompt-mode 不编译）。

**可恢复持久化**（`runtime/skillRunState.ts`）：`SerializedSkillRunState { skill, nativeTurnReference?, currentNodeId, completedNodeIds, loadedReferenceKeys, writtenArtifactIds, pendingUserAction, userResponses, resolvedReferences }`——随 session meta 持久化（见 [agent-runtime](agent-runtime.md) 持久化段），`restoreSkillRunState` 恢复续跑；`referenceCache`（Map）运行时 only 不序列化。`runtime/skillContinuation.ts` 处理跨 session 续跑。

**Native 指令来源**：付费 instruction 必须携带实际 main author capture 所启用的 `skill-instruction` 角色及原 session/request locator。由真实 `execute_prompt` live callback 取得的 `toolOccurrence` 须贯穿 executor canonicalization、checkpoint 独立序列化/重载和 `executePrompt` 的 native operation 转发；不能只剩 session/request 而丢掉仍在执行的工具来源。该 locator 是数据引用，main 仍逐次验证实际 committed submission/tool、角色、权限及原预算。已有暂停状态保持原 locator，不借用新传入的作者来源；取消/失效状态不得因此复活。没有来源的 standalone 执行明确拒绝，不能从最新历史猜 grant。保持 directory SKILL.md 的 prompt-mode 入口。

## skill 包配置（runtime/config.ts）

- **发现路径**：用户全局 `~/.closure/skills/<pkg>/`（Linux XDG 为 `$XDG_CONFIG_HOME/closure/skills/<pkg>/`；保留旧 `~/.orison/skills/` 兼容回退）+ 项目 `<projectPath>/.closure/skills/` 与 `<projectPath>/.closure/<pkg>/`（保留旧 `<projectPath>/.orison/skills/` 兼容回退；`RESERVED_DIRS = {sessions, artifacts, config}` 排除）。每包下 `skills/` 子目录（无则包根即 skill 根）。
- **启用控制**：`~/.closure/skills.json`（保留旧 `~/.orison/skills.json` 兼容回退；`packages: {name: {enabled, disabledSkills[]}}`）——包级 + skill 级开关。`loadRuntimeConfig` 返回 `externalSkillRoots[]` 供加载器。

## Closure 嫁接含义

- **skill VM 非 Closure 编译器宿主**（ADR-3 编译器层消解）：skill VM 是 prompt-as-program 图遍历机（instruction=LLM / load_reference / run_script / delegate_skill / ask_user / spawn_agent + 可恢复游标），Closure 纯代码核心是纯函数（查询/汇编/插值/记账）——机械层不同构，「同构」只在哲学层（codify>prompting）成立。
- **Closure 纯代码 utility 走 AgentNode 纯函数 / db 查询**（见 [workflow-engine](workflow-engine.md) storySync 纯代码节点模板 + [shell/db-repository](../shell/db-repository.md) closure-* 派生索引），**不嫁接 skill VM、不新增 `compile_constraints` 节点类型**。
- **skill VM 复用不改**：Closure 若有真正 prompt-as-program 的 skill（LLM 创造性指令 × 引用加载 × 用户交互 × 子 agent 混合编排），可走 skill VM；确定性 utility 不走。run loop / session / 持久化复用。
- **codify>prompting 重定义**（ADR-3）：=「把叙事设计表示成结构化 schema，让 LLM 写入并对它负责」（四因 theory-schemas / 线索状态机 / CognitionGraph / InfoReleaseMap），**非「纯代码编译叙事」**。

## 验证

```bash
pnpm --filter @orison/desktop-agent typecheck
pnpm --filter @orison/desktop-agent test   # agent/test/skill.directoryCompiler.test.ts 等
```

## 反模式

- ❌ 对 directory SKILL.md 调 `compileDirectorySkill` → directory skill 是 prompt-mode（compiledPlan: undefined，内容注入对话），**不编译**；该函数已废弃（零调用方）。
- ❌ skill→skill 无深度守卫 → 循环图无限嵌套；必须 MAX_SPAWN_DEPTH 检查。
- ❌ ask_user 不暂停 / 不记 userResponses → 工作流状态丢失，无法续跑。
- ❌ VM 内直连 LLM/provider → 必须注入式（executePrompt 等），保持 VM 纯逻辑可测。
- ❌ skillRunState 不持久化 → 跨 session 无法续跑；referenceCache 不序列化（Map）但 resolvedReferences 要存。
- ❌ instruction 后紧跟 ask_user 不抑制工具 → prompt 自主调工具跳过用户输入环节。
