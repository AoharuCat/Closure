# Prompt YAML 契约 — 显式 Agent 契约与预设红线

> Closure `@closure/desktop-agent` 写作 Agent 与专用子代理的显式契约规范（0.5.0 已落地：2026-11-24）。源码：`apps/desktop/agent/prompts/*.yaml` + `engine/agentContracts.ts` + `engine/registry.ts` + `packages/shared-contracts/src/contracts/agent-contract.ts`。
> 关联基准：[creation-loop-and-tools-contract.md](creation-loop-and-tools-contract.md)、[orchestration-pattern.md](orchestration-pattern.md)、[agent-tools.md](agent-tools.md)。

---

## 1. 契约的双重表示与三处同步（+ 条件性第 4 处）

### 1.1 主干写作 Agent 的双重表示

`DEFAULT_CHAIN` / `EXTENDED_CHAIN` 内的主干写作 Agent 契约同时存在于两处，必须手动同步：

| 表示 | 文件 | 职责 | 核心字段 |
|---|---|---|---|
| **YAML（运行时 Prompt）** | `apps/desktop/agent/prompts/<id>.yaml` | LLM 生成的 `system` / `user`（`{{mustache}}`）模板与契约元数据 | `agent_id` / `role` / `goal` / `inputs.from_state[]` / `outputs{state_key, schema}` / `must[]` / `must_not[]` / `quality_gates[]` / `system` / `user` |
| **TS 契约（编排依赖）** | `apps/desktop/agent/src/engine/agentContracts.ts` `CONTRACTS[]` | 节点注册表据此推导 `reads` / `owns` 依赖图 | `id` / `role` / `goal` / `owns[]` / `reads[]` / `must[]` / `mustNot[]` / `outputSchemaName` / `qualityGates[]` |

**新增主干写作 Agent 必做三处同步**：
1. `prompts/<new>.yaml`（Prompt 与元数据）；
2. `engine/agentContracts.ts` `CONTRACTS[]`（`owns` / `reads` / `must` / `mustNot` / `qualityGates`）；
3. `engine/registry.ts` `STATE_KEY_MAP`（+ 编排链注册位置）。

**条件性第 4 处**：凡经 `runAgentWithExplicitSystem`（YAML 契约子代理通道）派发的 Agent，任务语义明确后须在 `runtime/taskModelRouting.ts` `YAML_AGENT_SLOT` 登记 `TaskModelSlot`（查询必用 `Object.hasOwn` 防原型键；未登记刻意走 shell 自动选择，避免误入错误模型档位）。

### 1.2 链段专用位与 Leader 工具子代理（不进 `CONTRACTS[]`）

以下 YAML 角色由 `nodes/chapter-chain.ts` 节点工厂或 Leader 专用 local dispatch 工具直接加载，**不进入 `CONTRACTS[]`**：
- **23 步写章链 LLM 位**：`brief-reviewer`、`revision-optimizer`、`revision-guard`（L2）、`world-extractor-{physical,cognitive,emotional,relational,factional}`、`promise-emergence`、`arc-emergence`、`chapter-summary`、`storytime-drift`、`story-sync`、`route` 等。
- **Leader 工具子代理**：`director-agent`、`retrieval-agent`、`arc-audit-agent`、`world-amender-agent`、`council-member-agent`、`researcher-agent`、`search-boost-searcher-agent`、`search-boost-summarizer-agent`、`adjudicator-agent`。
- **`adjudicator-agent` 零工具单轮硬契约**：`adjudicator-agent` 严格保持 **`allowedTools: []`、`maxRounds: 1`** 纯文本单轮裁决，**严禁列入 `M2_SPECIALIST_LOOP_ROLES`**；其职责仅为基于上游 findings + brief + draft 产出结构化裁决建议，禁止自行开循环拉工具。
- **`targeted-revision-agent` 已退役**：职责由自审环 `C1 revision-optimizer` + `C2 draft-writer` 段级改稿承接，YAML / `CONTRACTS[]` / `STATE_KEY_MAP` 保持清零。

---

## 2. Shared-Contracts Zod 契约 Schema

`packages/shared-contracts/src/contracts/agent-contract.ts` 为 agent / shell / ui 单源类型：

- `agentContractSchema`：TS 契约 Zod 形态（`owns` / `reads` 绑定 `creativeFieldKey`）。
- `agentPolicySchema`（全局默认策略，由 `engine/contextBuilder.ts:buildCreativeRunContext` 构造）：
  - `outputJsonOnly`（纯 JSON 输出）、`noOverwriteOtherFields`（禁覆盖非 `owns` 字段）、`noDiscardUpstreamFacts`（禁丢弃上游事实）、`explicitDegradeOnMissing`（缺数据显式降级不编造）、`traceableSourceRefs`（带可追溯来源引用）、`fieldNameCase: 'snake_case'`。
- `reusableAgentNodeContractSchema`：`{ nodeId, displayName, inputSchemaName, outputSchemaName, requiredArtifactKeys[], producedArtifactKeys[], sideEffects }`。
- `fieldDependencyGraphSchema` / `workflowSyncEventSchema` / `creativeRunContextSchema`：驱动字段版本同步与依赖拓扑。

---

## 3. 主干写作 Agent 契约分工表

| agent | role | owns（写） | reads（上游） | quality_gates |
|---|---|---|---|---|
| `intake-agent` | 需求解析 | `creative_brief` | — | `has_genre`, `has_tone` |
| `asset-loader-agent` | 资产加载 | `world_setting`, `asset_cards`, `relationship_graph` | `creative_brief` | `has_world_setting`, `has_asset_cards` |
| `story-planner-agent` | 故事规划 | `outline`, `scene_graph` | `brief`, `world`, `assets`, `relations` | `central_conflict`, `major_turning_points`, `ending_direction` |
| `episode-planner-agent` | 集纲规划 | `episode_outlines` | `outline`, `scene_graph`, 三曲线, `assets`, `relations`, `world` | `has_episodes`, `has_foreshadowing` |
| `chapter-task-agent` | 章节任务 | — | `outline`, `episodes`, `assets`, `world`, `curves`, `foreshadow` | — |
| `draft-writer-agent` | 初稿撰写 | — | `outline`, `episodes`, `assets`, `world`, `growth`, `foreshadow` | `meets_word_target` |
| `continuity-memory-agent` | 连续性记忆 | — | `assets`, `foreshadow` | `has_character_state` |
| `multi-review-agent` | 14 维多维审核 | — | 几乎全部字段 + 可选 artifact 注入 | `has_verdict` |

---

## 4. YAML 模板约定与 0.5.0 预设文本红线

1. **结构与变量对齐**：`system:` 与 `user:` 分段（YAML 多行 `|`），`user` 使用 `{{var}}` mustache 注入上游产物。专用派发工具组装的 `vars` 键名必须与 YAML 模板变量名逐字对齐，且源键名必须对齐 `projectDocumentSchema`（如 `outline_v2` 而非 `outline`）。
2. **工具提示与零幻觉边界**：
   - 无工具单次 `generate` 链节点（如 `multi-review`、`adjudicator`）的 YAML 严禁教 LLM 调工具；所需外部/检索材料由节点代码侧预先调用后作为 `{{var}}` 注入。
   - `DEFAULT_CLOSURE_PROMPT` 必须准确反映 Wave 6 六大统一只读门面，严禁宣传未注册幽灵工具名或误导绕过门面直调受限 `read_file`。
3. **人设物理隔离红线**：工作台默认「可露希尔（Closure）」陪伴人设（及可切换人设）**仅注入工作台主 Agent 对话车道**；所有大纲、设定、分场与小说正文生成 YAML 保持 **100% 物理隔离**，零口癖泄漏。
4. **0.5.0 全局预设文本双红线（2026-11-15 全仓清零）**：
   - **零冗余年龄约束词**：所有 Prompt、流派手册、60 张风格卡、亲密场景配置、防崩护栏与人设文案中，一律不写入关于“人物成年/年龄限制”的冗余声明（防干扰幻想世界观）。
   - **零道德说教约束词**：一律不塞入任何道德/伦理说教约束词，确保合法创作探讨与纯 R18 原生模式零提示词自锁拒答（尺度分级完全由主进程 `EffectiveRatingTrack` Fail-Closed 机制裁决，见 [../shell/security-vault-sandbox-contract.md](../shell/security-vault-sandbox-contract.md)）。

---

## 5. 验证与反模式红线

- 验证：`pnpm --filter @closure/desktop-agent typecheck`、`pnpm --filter @closure/desktop-agent test`（修改 `shared-contracts` 时补全仓 `typecheck`）。
- ❌ 只改 YAML 不改 `CONTRACTS[]` / `STATE_KEY_MAP`（或反向）导致契约漂移。
- ❌ 将 `adjudicator-agent` 放进 `M2_SPECIALIST_LOOP_ROLES` 或在无工具链节点 YAML 里引导调用工具。
- ❌ 输出 schema 外字段、丢弃上游事实或缺失数据时静默编造。
- ❌ 在写作预设或正文生成 YAML 中混入工作台陪伴口癖、冗余年龄声明或道德说教词。
