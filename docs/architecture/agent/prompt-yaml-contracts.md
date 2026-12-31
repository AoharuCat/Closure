# Prompt YAML 契约 — 显式 Agent 契约与预设红线

> Closure `@closure/desktop-agent` 无头专职规划 Agent、写章链节点与专用子代理的显式契约规范（0.5.0 已落地；2026-12-25 清理 4 个退役空壳 YAML 并激活三规划员 + 中性子代理基座）。源码：`apps/desktop/agent/prompts/*.yaml`（33 份活跃单真源 YAML）+ `apps/desktop/agent/src/runtime/taskModelRouting.ts`（`YAML_AGENT_SLOT`）+ `packages/creative-domains/src/runtime/tavernCompat/compiler/roleArchetypes.ts`（`YAML_PROMPT_ROLE_MAP`）+ `apps/desktop/client/ui/src/shared/store/agentRoleLabel.ts` + `packages/shared-contracts/src/contracts/agent-contract.ts`。
> 关联基准：[creation-loop-and-tools-contract.md](creation-loop-and-tools-contract.md)、[orchestration-pattern.md](orchestration-pattern.md)、[agent-tools.md](agent-tools.md)。

---

## 1. 单真源 YAML 契约与多处同步

历史遗留的 `engine/agentContracts.ts`、`engine/registry.ts` 以及 4 个零调用退役空壳（`intake-agent.yaml`、`asset-loader-agent.yaml`、`chapter-task-agent.yaml`、`continuity-memory-agent.yaml`）均已彻底清理归零。当前所有专职子代理均以 `apps/desktop/agent/prompts/<id>.yaml` 为唯一 Prompt 契约真源，通过 `loadAgentPrompt` / `runAgentWithExplicitSystem` 或写章链节点直接加载。

### 1.1 新增 / 变更活跃 YAML 必做四处同步

1. **`apps/desktop/agent/prompts/<id>.yaml`**：定义 `agent_id` / `role` / `goal` / `inputs.from_state[]` / `outputs{state_key, schema}` / `must[]` / `must_not[]` / `quality_gates[]` / `system` / `user`（`{{mustache}}` 模板）；
2. **`apps/desktop/agent/src/runtime/taskModelRouting.ts` `YAML_AGENT_SLOT`**：任务语义明确后登记 `TaskModelSlot`（查询必用 `Object.hasOwn` 防原型键；规划/导演/考据类走 `'dispatch'`，审校裁决类走对应 review 槽位）；
3. **`packages/creative-domains/src/runtime/tavernCompat/compiler/roleArchetypes.ts` `YAML_PROMPT_ROLE_MAP`**：保持与磁盘 33 份 `prompts/*.yaml` 1:1 严格对齐；
4. **`apps/desktop/client/ui/src/shared/store/agentRoleLabel.ts` + 10 语 `apps/desktop/client/ui/src/shared/i18n/*/agent.yaml`**：补齐 UI 显示名与 10 语对齐（删旧即同步清零死键，守住 `check-i18n-parity` 与 `--fail-on-dead`）。

### 1.2 三大活跃 YAML 分组清单（共 33 份，零空壳）

- **前期无头专职规划与设定架构（3 份，经 Leader 专用派发工具直达）**：
  - `story-planner-agent`（`dispatch_story_planner`）：总大纲 `outline_v2` + 多线场景结构 `scene_graph`；
  - `episode-planner-agent`（`dispatch_episode_planner`）：分集与黄金三章集纲 `episode_outlines`；
  - `asset-architect-agent`（`dispatch_asset_architect`）：成块创建/完善 8 类人物与世界设定卡 `asset_cards`、长文设定 `setting_md`、关系网 `relationship_graph`、成长弧 `growth_curve` 与自定义世界系统表 `world_table_*`。
- **Leader 考据 / 议会 / 体检 / 空间 / 风格专职子代理（9 份）**：
  - `researcher-agent`、`search-boost-searcher-agent`、`search-boost-summarizer-agent`、`council-member-agent`、`style-analyzer-agent`、`episode-batch-reviewer-agent`、`ripple-diagnosis-agent`、`world-amender-agent`、`atlas-sync-review-agent`。
- **写章链 / 审校 / 写后沉淀 / WorldSim 内部专职 Agent（21 份）**：
  - 写前与执导：`director-agent`、`retrieval-agent`、`brief-reviewer-agent`、`adjudicator-agent`；
  - 起草与审改：`draft-writer-agent`、`revision-optimizer-agent`、`revision-guard-agent`、`multi-review-agent`、`reader-audit`、`completeness-verify-agent`、`route-agent`；
  - 写后五轴、涌现与宏审：`event-extractor-{physical,cognitive,emotional,relational,factional}`、`promise-emergence-agent`、`arc-emergence-agent`、`macro-prose-reader-judge`；
  - 世界推演：`world-sim-tick-agent`、`world-sim-auditor-agent`。
- **`adjudicator-agent` 零工具单轮硬契约**：`adjudicator-agent` 严格保持 **`allowedTools: []`、`maxRounds: 1`** 纯文本单轮裁决，**严禁列入 `M2_SPECIALIST_LOOP_ROLES`**；其职责仅为基于上游 findings + brief + draft 产出结构化裁决建议，禁止自行开循环拉工具。
- **已退役清零清单**：`intake-agent`、`asset-loader-agent`、`chapter-task-agent`、`continuity-memory-agent`、`targeted-revision-agent`、`arc-audit-agent` 均已物理删除，YAML / `YAML_PROMPT_ROLE_MAP` / `agentRoleLabel` / 10 语 `agent.yaml` 保持清零。

---

## 2. Shared-Contracts Zod 契约 Schema

`packages/shared-contracts/src/contracts/agent-contract.ts` 为 agent / shell / ui 单源类型：

- `agentContractSchema`：TS 契约 Zod 形态（`owns` / `reads` 绑定 `creativeFieldKey`）。
- `agentPolicySchema`（全局默认策略，由 `engine/contextBuilder.ts:buildCreativeRunContext` 构造）：
  - `outputJsonOnly`（纯 JSON 输出）、`noOverwriteOtherFields`（禁覆盖非 `owns` 字段）、`noDiscardUpstreamFacts`（禁丢弃上游事实）、`explicitDegradeOnMissing`（缺数据显式降级不编造）、`traceableSourceRefs`（带可追溯来源引用）、`fieldNameCase: 'snake_case'`。
- `reusableAgentNodeContractSchema`：`{ nodeId, displayName, inputSchemaName, outputSchemaName, requiredArtifactKeys[], producedArtifactKeys[], sideEffects }`。
- `fieldDependencyGraphSchema` / `workflowSyncEventSchema` / `creativeRunContextSchema`：驱动字段版本同步与依赖拓扑。

---

## 3. 三大无头专职规划 Agent 分工契约表

| agent | 派发工具 | 专职写权（`allowedTools` 写工具） | 核心只读输入（`vars`） | quality_gates |
|---|---|---|---|---|
| `story-planner-agent` | `dispatch_story_planner` | `outline_update`, `scene_graph_update` | `requirement`, `outline_v2`, `world_setting`, `asset_cards`, `relationship_graph`, `atlas`, `plotRuler`, `storyUnitsContext`, `patternGuide`, `danglingRefs` | `has_central_conflict`, `has_major_turning_points`, `has_ending_direction` |
| `episode-planner-agent` | `dispatch_episode_planner` | `episode_outlines_update`（不含 `scene_graph_update`） | `requirement`, `outline`, `episode_outlines`, `scene_graph`, 三曲线, `asset_cards`, `relationship_graph`, `promise_registry`, `atlas`, `plotRuler` | `each_episode_has_core_event`, `foreshadows_have_payoff_plan`, `no_conflict_with_outline` |
| `asset-architect-agent` | `dispatch_asset_architect` | `asset_cards_update`, `setting_md_update`, `relationship_graph_update`, `growth_curve_update`, `world_table_define`, `world_table_mutate` | `requirement`, `creative_brief`, `world_setting`, `asset_cards`, `card_schema`, `existingCastNamesDigest`, `namingStyleGuide`, `relationship_graph`, `growth_curve`, `outline_v2`, `world_state_snapshot`, `atlas`, `styleBrief` | `has_valid_asset_cards`, `respects_schema_and_author_lock`, `zero_persona_quirks` |

> **统一入参净水与双轨隔离**：三大派发工具共享 `executePlannerDispatch`，统一对 `intent` 调用 `sanitizePersonaQuirksFromText` 清洗，并透传 `EffectiveRatingTrack`（Fail-Closed）与 `styleBrief` / `namingStyleGuide` / `existingCastNamesDigest`。

---

## 4. YAML 模板约定与 0.5.0 预设文本红线

1. **结构与变量对齐**：`system:` 与 `user:` 分段（YAML 多行 `|`），`user` 使用 `{{var}}` mustache 注入上游产物。专用派发工具组装的 `vars` 键名必须与 YAML 模板变量名逐字对齐，且源键名必须对齐 `projectDocumentSchema`（如 `outline_v2` 而非 `outline`）。
2. **工具提示与零幻觉边界**：
   - 无工具单次 `generate` 链节点（如 `multi-review`、`adjudicator`）的 YAML 严禁教 LLM 调工具；所需外部/检索材料由节点代码侧预先调用后作为 `{{var}}` 注入。
   - `DEFAULT_CLOSURE_PROMPT` 必须准确反映 Wave 6 六大统一只读门面与三大无头规划员派发分工，严禁宣传未注册幽灵工具名或误导绕过门面直调受限 `read_file`。
3. **人设物理隔离与工具型子代理中性基座红线**：
   - 工作台陪伴人设（`leaderPersonaSegment`）**仅注入 Leader 主对话车道**；
   - `buildRuntimeSystemPrompt` 提供 `neutralSpecialistBase?: boolean`（`childExplicitSystemRunner.ts` 与 `childPlainAgentRunner.ts` 均默认传 `true`），彻底剥离工具型子代理基座中的 `You are Closure (可露希尔), an AI writing companion...` 陪伴头，替换为纯中性无头专职基座 `NEUTRAL_SPECIALIST_BASE_PROMPT`；
   - 所有大纲、设定、分场、集纲与小说正文生成 YAML 均显式声明 100% 冷静客观无聊天口癖语体，保持物理隔离零串味。
4. **0.5.0 全局预设文本双红线（2026-11-15 全仓清零）**：
   - **零冗余年龄约束词**：所有 Prompt、流派手册、60 张风格卡、亲密场景配置、防崩护栏与人设文案中，一律不写入关于“人物成年/年龄限制”的冗余声明（防干扰幻想世界观）。
   - **零道德说教约束词**：一律不塞入任何道德/伦理说教约束词，确保合法创作探讨与纯 R18 原生模式零提示词自锁拒答（尺度分级完全由主进程 `EffectiveRatingTrack` Fail-Closed 机制裁决，见 [../shell/security-vault-sandbox-contract.md](../shell/security-vault-sandbox-contract.md)）。

---

## 5. 验证与反模式红线

- 验证：`pnpm --filter @closure/desktop-agent typecheck`、`pnpm --filter @closure/desktop-agent test`、`node scripts/check-i18n-parity.mjs --require-all-10`、`node scripts/i18n-sync.mjs --report-dead --fail-on-dead`。
- ❌ 新增或删除 `prompts/*.yaml` 却不同步 `YAML_AGENT_SLOT`、`YAML_PROMPT_ROLE_MAP`、`agentRoleLabel.ts` 与 10 语 `agent.yaml`。
- ❌ 将 `adjudicator-agent` 放进 `M2_SPECIALIST_LOOP_ROLES` 或在无工具链节点 YAML 里引导调用工具。
- ❌ 在工具型子代理注入 `You are Closure (可露希尔)` 陪伴基座或绕过 `sanitizePersonaQuirksFromText` 向规划员透传带口癖 `intent`。
- ❌ 在写作预设、规划 YAML 或正文生成提示词中混入工作台陪伴口癖、冗余年龄声明或道德说教词。
