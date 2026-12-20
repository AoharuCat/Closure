# agent 工具层 — 六大只读门面 + 两层工具模型 + 写工具与同步契约

> **0.5.0 硬契约优先**：顶层只读检索严格收口为 Wave 6 **六大统一只读门面**，严禁新开零散只读顶层工具或保留未注册幽灵白名单；完整红线见 [creation-loop-and-tools-contract.md](creation-loop-and-tools-contract.md)。
>
> 源码：`@closure/desktop-agent`（`apps/desktop/agent/src/{tool,mcp,artifact}/`）。工具在 `runLoop` 中的执行见 [agent-runtime.md](agent-runtime.md)；shell 侧 `toolExecution` 见 [../shell/ipc-handlers.md](../shell/ipc-handlers.md)；四车道工具门见 [tool-gateway.md](tool-gateway.md)。

---

## 1. 纯编排层与全注入边界

**agent 运行时无任何直接 FS / SQLite / 网络 / LLM 访问**——全部外部能力由 shell 注入：

| 能力 | 注入 seam | 说明 |
|---|---|---|
| LLM 生成 | `setGenerateTextFn`（[agent-runtime.md](agent-runtime.md)） | shell `model:generate-text` 网关直调/IPC |
| 任务档模型解析 | `setTaskSlotResolver`（`runtime/taskModelRouting.ts`） | shell `agentIpc` 注入，现查 `~/.closure/model/task-models.yaml`（保留旧 `.orison` 兼容读回，mtime+size 缓存，改档免重启） |
| 代理工具执行 | `setExecuteToolFn`（`tool/remote.ts`） | shell `toolExecution.handleToolExecute` |
| 本地工具（skill / subagent / 派发） | `ctx.skillExecutor`（`SkillExecutorRef`） | 直接驱动 `WorkflowRuntime` |

---

## 2. 工具注册与两层工具模型

- **`defineTool` + `ToolRegistry`**（`tool/define.ts`、`tool/registry.ts`）：Zod `parameters` 定义参数（provider 侧 `zodToJsonSchema` 生成紧凑 JSON Schema，U2-A 起须保 `tools.json` 紧凑、无嵌套 `$ref`/`allOf` 以防 AGY MCP 报错与 `cli-acp-profile-unqualified`）。
- **形态判定单源**：`remoteToolProxy` 标记代理形态，`isRemoteProxyTool` / `registry.getLocalToolDefinition(id)` 为唯一本地/代理分派源，禁止在桥车道维护第二份静态 ID 清单。

### 2.1 Wave 6 六大统一只读门面（面向 LLM 的唯一内部读面）

全部项目内部只读检索严格收口于 `tool/unified-retrieval.ts` 与 `packages/shared-contracts/src/contracts/unified-retrieval.ts` 的 6 个门面工具（底层约 20 个旧散只读 handler 仅作内部委托兼容，不再暴露为新顶层散工具）：

| 门面工具 | 职责与核心 `mode` | 0.5.0 扩展补齐（已落地） |
|---|---|---|
| `recall_story` | 故事记忆、语义/实体召回（`search`/`expand`/`catalog`/`entry`/`relations`/`mentions`/`memory`） | 补 **`entries`**（按类型/ID 批量读全设定卡正文）、**`relationship_graph`**（全量人物关系图）、**`materials`**（列/读 `research/`、`materials/`、`references/` 考据参考文件）、**`chapter_archive`**（读 `.closure/chapter-archive/`，WS-4） |
| `read_chapters` | 章节目录、摘要与全文读取（`list`/`summaries`/`full_text`） | 保持无门禁目录与受控全文读取，支持批量章号 |
| `inspect_world` | 世界 5 轴状态、快照、认知与信息释放（`bundle`/`slice`/`state`/`snapshot`/`refs`/`cognition`/`cognition_graph`/`info_release`/`impacts`） | 补 **`writing_rules`**（完整 `settings/writing-rules.json` + `style.md` + `world_constitution`）、**`world_sim`**（暗流与时钟，WS-4） |
| `inspect_plot` | 大纲、分场、伏笔/承诺、弧、三曲线与反馈台账（`bundle`/`outline`/`scene_graph`/`promise`/`arc`/`arc_summary`/`emotion_curve`/`growth_curve`/`pacing_curve`/`feedback_ledger`） | 补 **`overview`**（项目总览/`creative_brief`/`genre_tags`）、**`episodes`**（完整 `episode_outlines`）、**`decisions`**（完整 `story_decisions` ADR）；整书作者态不误裁 `scene_graph` |
| `inspect_atlas` | 世界图册与微空间战术包（`capabilities`/`read`/`scene_readback`/`route`/`check`） | 分页游标读取与超限显式提示 |
| `search_craft` | 10 语内置 `craft-kb` 手艺指南与考据检索（`all`/`craft`/`terms`/`canon`） | 支持列全目录与整篇全文回读 |

**透明化与零幽灵红线**：
- 彻底清理 `agentDefinitions.ts` 等白名单中的 3 个幽灵工具名（`overview_read` / `character_graph_read` / `story_decisions_read`）；同步更新 `builtin.ts` 与 `DEFAULT_CLOSURE_PROMPT` 过时文案。
- `list_files` / `search` 命中 `readContext` 过滤时**严禁静默返空**，必须返回结构化过滤原因与受限路径；作者态放行 `research/`/`materials/` 考据目录。
- 命中 `read-context-unavailable:source-changed` 时完整透传原因码并指引 Leader 直接调用 `ask_author(readContextChoices)` 重绑。
- **读工具零持久化副作用**：分类为 `read` 的工具严禁写任何缓存或数据库状态（`writeCheckpoint: false`）；仅 `ask_author` 的 HITL 挂起 `persistSession` 例外。

### 2.2 写工具家族、写后闭环新工具与三处同步

#### A. Creative Field 写工具（field-per-tool）
每个创作字段独立 `remoteToolProxy`（`overview_update` / `creative_brief_update` / `genre_contract_update` / `outline_update` / `episode_outlines_update` / `scene_graph_update` / `asset_cards_update` / `relationship_graph_update` / `promise_ledger_update` / `arc_ledger_update` / `info_release_map_update` / `story_decisions_update` / `configure_writing_style_and_rules` / `atlas_edit` / `atlas_operation` 等），默认产出 `field_patch` envelope 交工作台 PatchReview 审核；长文 `settings/*.md` 统一走 bounded span（`create_file`/`replace_span`/`insert_after`/`remove_span`/`update_meta`，quote 锚 splice，all-or-nothing）。
- `creative_brief_update`（对话期增量 merge）与 `genre_contract_update`（领地 `genre_tags` + `world_constitution` 及 `commitments` 整份深化）保持清晰分工；数组字段显式 `[]` 为合法清空。
- 设定卡单卡防改锁（锁核心人设/姓名）与 `[AI 补充]` 打标由 shell 写工具硬拦截与标注。

#### B. 章节创作与写后二次编辑闭环工具
- **创作与编辑工具**：`write_chapter`（23 步写章链入口）、`chapter_write`（整章覆写 + 保留 frontmatter + 锁内先同步再采收据）、`rewrite_passage`（选段唯一匹配替换）、`run_audit_rescue`（合规定向意象转译，后端复用 `isBenignBreathContext` 且零硬编码套话）、`request_world_amendment`（链外单点修补 5 轴状态）。
- **`sync_chapter_state`**：新增面向 Leader 的单章状态同步工具（复用与主链 E 段等价的 `reExtractChapter` 引擎，接入 `publishWorldGeneration` / 终稿 Lint 账 / `runArcAuditPostSettle`），让 Leader 调 `chapter_write` / `rewrite_passage` / `run_audit_rescue` 改完章后可一键回流 5 轴状态、伏笔、成长弧、摘要、StorySync 与 Atlas，并清除该章持久化 `stale` 标记。
- **`review_existing_chapter`**（WS-4）：新增已落盘章节独立重审工具，在不重跑整条 23 步生成链的前提下对任意已写章单跑 `Reader-Audit + Lint`，返回结构化改稿清单并在命中平台红线时建议 `run_audit_rescue`。

#### C. 本地工具（`ctx.skillExecutor` 直接驱动）
- `skill` / `skill_resource_list` / `skill_resource_read`（见 [skill-compiler-vm.md](skill-compiler-vm.md)）
- `spawn_agent` / `spawn_agent_bg` / `bg_task_result`
- 专用 YAML 契约派发工具：`dispatch_story_planner` / `dispatch_episode_planner` / `dispatch_researcher`（含 Fast/Complex SearchBoost）/ `dispatch_council_member`
- 方法论原语：`ask_author` / `end_methodology`（非 `methodology` 态反向隐藏）

#### D. 🔑 新写工具三处同步 Checklist（缺第 3 处 = suggest 档静默丢卡）

任何产 `field_patch` / `diff` envelope 或含 `autoApply` 参数的新写工具，**必须同提交三处登记**：

| # | 位置 | 登记项 | 遗漏后果 |
|---|---|---|---|
| 1 | `apps/desktop/client/shell/main/ipc/toolExecution.ts` | `register('<tool_id>', handler)` | 调用时报未注册 |
| 2 | `apps/desktop/agent/src/runtime/toolPolicy.ts` | 加入 `DIFF_TOOLS`（或无 envelope 链内写工具加入 `WRITE_TOOLS`） | 默认归 `read` → `readonly`/`discussion` 不拦，或 `suggest` 档 `autoApply:true` 穿透落盘 |
| 3 | `apps/desktop/client/ui/src/shared/store/agentDiffSlice.ts` | 加入 `WRITE_TOOLS` | **`suggest` 档 envelope 被 UI 顶部门静默丢弃，PatchReview 卡片永不出现** |

> 链内写工具（直接写 DERIVED 表、无 envelope，如 `record_episode_mentions` / `feedback_ledger_write` / `relationship_graph_apply`）归入 `WRITE_TOOLS` 并在描述注明「由链段自动调用」，防 LLM 在讨论/只读/建议态误调。

---

## 3. 权限门控、自审闸门与工具描述纪律

1. **`autoApply` 档位强制与自审闸门**（`agent/loop.ts` 派发段单源 seam）：
   - `enforceAutoApplyTier` 在自审闸门前运行：非授权直落态（非 `auto`/`execution` 等价授权场景或被活跃 skill 收窄）调用 `DIFF_TOOLS` 带 `autoApply:true` → 浅拷贝改写 `autoApply=false`（转人审，不 mutate 入参）。
   - 允许直落且未带 `selfReviewConfirmed:true` → 派发段拦截并合成非 Error 闸门提示，要求重读逐条核对后原样重发加 `selfReviewConfirmed:true`。凡带 `autoApply` 参数的 schema **必须同时声明 `selfReviewConfirmed: z.boolean().optional()`**。
2. **桥面动态状态单封包装配**：`BridgeDynamicFaceState`（`sessionMode` / `activeSkill` / `creationMode`）于 workflow 桥分支单点装配，`dispatch_council_member` 仅在 `creationMode` 开启时暴露；partial-state 回退须合并 `{ ...state, sessionMode: state.sessionMode ?? permissionMode }`。
3. **工具描述说人话双规则（`test/builtin-catalog.test.ts` 门禁）**：
   - 只写**作用视角**，严禁泄露实现词（`产patch`/`落盘`/`field_patch`/`PatchReview`/`envelope`/`Story编号`/文件路径行号）。
   - 项目专有名词（集纲、分场、成长弧、伏笔承诺等）就地白话解释；`autoApply` 统一说明默认呈作者审阅。
4. **任务档模型路由**：`resolveTaskModel(slot)` 六档（`writer-selfcheck` / `writer-draft` / `review-judge` / `extraction` / `dispatch` / `dialogue`），YAML 派发走 `YAML_AGENT_SLOT`（`Object.hasOwn` 防原型键；未登记刻意走自动选择）。悬空/禁用 ref 由 shell 报错，agent 层不静默改道。

---

## 4. 创作模式议会、研究视觉三层与外部接入

1. **创作模式议会**：`task-models.yaml` 支持 `pools: {<名>: [ModelRef...]}`；`dispatch_council_member` 接收 `modelOverride`（`keyId::modelId` 或 `pool:<名>`，入口解析一次 const 捕获，`pickFromPool` 先按家族桶均匀再族内均匀），`allowedTools` 收口至只读白名单（零写工具、零 `ask_author`）。
2. **研究工具组与视觉三层红线**：`wiki_search` / `wiki_read` / `web_search` / `web_fetch` / `render_page` / `parse_document` / `analyze_image` + `dispatch_researcher`（详 [search-boost-parallel.md](search-boost-parallel.md)）。
   - 已配 `visionModel` 且过 canary 探针 → 后台走 `runVisionAnalysis`；**未配绝不盲试主文本模型**（防中转站静默剥图致幻觉）→ 导出至 `.closure/research-media/` + 剪贴板 + `suggestedPrompt` 转告作者，严禁编造图片内容。
   - 考据策展 `save_craft_doc(craft_type='kaogu')` 必带 `sourceUrl`，写穿触发 `invalidateKaoguCoverageCache()`。
3. **写手/资料员只读禁区**：`draft-writer` 两阶段自查与 `retrieval-agent` / 核实员严格限定内部只读门面（零写工具、零外部联网工具，联网研究归 `dispatch_researcher`）；核实许可 `verificationVerdictSchema` 双向锁定，基础设施降级标 `degraded:true` 不固化 `verified:true`。
4. **MCP 与 ArtifactStore**：`McpClient`（`mcp/client.ts`）以 newline-delimited JSON-RPC 接入外部 stdio MCP，stderr 必打 `logger.warn`；`InMemoryArtifactStore`（`artifact/store.ts`）承接 run 内节点产物与 `${id}:review` 审读反指。

---

## 5. 反模式红线

- ❌ agent 工具直碰 FS / SQLite / 网络 → 必须经 `remoteToolProxy` 或 `ctx.skillExecutor` 注入 seam。
- ❌ 为单个新资产新开顶层只读散工具，或白名单残留幽灵工具名。
- ❌ 新写工具漏做三处同步（尤其漏 `agentDiffSlice.ts` `WRITE_TOOLS` 导致 `suggest` 档静默丢卡）。
- ❌ `read` 分类工具顺手写缓存/写库（破坏 `readonly`/`discussion` 语义）。
- ❌ 工具描述塞入实现术语或未配置视觉模型时盲试主文本模型。
