# 接口契约（Interface Contracts）

> 被下游依赖的模块的接口纪律与跨层契约模式。按条目消费。
> 0.5.0 硬契约细则见 [creation-loop-and-tools-contract.md](../agent/creation-loop-and-tools-contract.md)、[security-vault-sandbox-contract.md](../shell/security-vault-sandbox-contract.md)、[storage-lifecycle-bundle-contract.md](../shell/storage-lifecycle-bundle-contract.md)。

## 0.5.0 创作主循环、六大统一读面与五态权限接口契约（已落地：2026-11-24）

### 六大统一只读检索门面（零新增散只读工具 / 零幽灵白名单）

- 顶层只读检索能力严格收口在 **Wave 6 六大统一门面**（`packages/shared-contracts/src/contracts/unified-retrieval.ts` 与 `apps/desktop/agent/src/tool/unified-retrieval.ts`），严禁为新资产或新查询维度另开零散顶层只读工具：
  1. `recall_story`：故事记忆、语义/实体召回，扩展 `entry`/`entries`（按类型/ID 批量读全设定卡正文，终结单张串行）、`relationship_graph`（全量人物关系图）、`materials`（列/读作者 `research/`、`materials/`、`references/` 考据材料）；
  2. `read_chapters`：章节目录、正文片段、章摘与卷/弧摘要批量读取；
  3. `inspect_world`：世界观、设定文档、词条档案、五轴状态与认知表，扩展 `writing_rules`（当前完整 `writing-rules.json` + `style.md` + 世界宪法）；
  4. `inspect_plot`：卷纲、场景图、伏笔/承诺账与信息释放规划，扩展 `overview`（项目总览 / `creative_brief` / `genre_tags`）、`episodes`（完整 `episode_outlines`）、`decisions`（完整 `story_decisions` ADR）；
  5. `inspect_atlas`：世界图册、空间战术包、出场账、成长弧与图谱索引；
  6. `search_craft`：内置与用户 `craft-kb` 手艺指南只读检索。
- **白名单零幽灵红线**：`agentDefinitions.ts`、`VERIFIER_TOOL_IDS` 及所有角色 `allowedTools` 中，**严禁保留未在 `ToolRegistry` 注册的幽灵 ID**（彻底清扫 `overview_read` / `character_graph_read` / `story_decisions_read` 等历史残留）。
- **过滤与漂移透明契约**：`list_files` / `search` 被 `readContext` 过滤时**严禁静默返空数组**，必须显式返回结构化过滤原因；命中 `source-changed` 时，shell `toolExecution.ts` 与 agent `unified-retrieval.ts` 必须完整透传 `read-context-unavailable:source-changed` 原因码与调用 `ask_author(readContextChoices)` 重绑的强指令提示。

### 五态权限单源授权契约（`SessionPermissionMode`）

- 全仓权限枚举统一为五态：`discussion` | `execution` | `readonly` | `suggest` | `auto`（淘汰历史三态子集口径）。
- **单源授权落盘判定**：判定「当前会话是否允许授权直落盘」（涵盖 **Director 规划落盘** 与 **E9 `applyStorySyncFeedback`**）必须复用同一单源判定 helper，使 **`execution`（已获本轮工作台授权）与 `auto` 具备对等落盘语义**，严禁局部写死 `=== 'auto'` 或 `=== 'execution'` 形成互斥死锁；低权态（`readonly`/`discussion` 禁写、`suggest` 禁绕过 PatchReview）与上层 `AgentCapabilityMode` 只读单调守恒红线同步保持严格隔离。

### 三段闭环跨层接线接口

- **单源写前装配 `prepareChapterChainSession`**：Leader `write_chapter` 与 UI `closureChainIpc` 必须共享同一写前装配接口，保证 `relationship_graph`（经 `loadChainProjectInput` → `compileSettingContext` + `character_graph_edges`）、`promise_registry`（合并消费 `beats` 与 UI `arrangements`）、`world_sim_story_time_days`、`growth_curve`、Director 状态与会诊结论零分叉。
- **规划与裁决边界**：严禁合成瞬态伪场 `auto-ep-scene-*` 绕过 `PreWriteReadinessValve`；确定性编译器结构硬伤无变化时早退返缺口清单；`adjudicator-agent` 固定零工具单轮且禁入 `M2_SPECIALIST_LOOP_ROLES`；所有只读子代理统一走 `childAndBgRuntime` 三件套收敛（`N-2`/`N-1` 收敛提示 + 末轮禁工具总结 + 超限实证兜底）。
- **写后 2A 三层防遗忘回流接口**：关系图增量经 `relationship_graph_apply` 原生命令回流（不走被 `fieldSyncIpc` 硬拦路径）；四类编辑入口（编辑器手改 / `chapter_write` / `rewrite_passage` / `AuditRescue`）统一接 SDK-NWM post-write 刷新、`reportChapterFileWritten` 与 stale 标记，并经与 E 段等价的 `reExtractChapter` / Leader 工具 `sync_chapter_state` 回流五轴/伏笔/弧/摘要/图册；同步保留独立已写章重审入口。

### IPC 单源注册与凭据脱敏边界

- 新增/变更 Preload API 或 `ipcMain.handle` 必先在零依赖叶模块 `packages/shared-contracts/src/ipc/channelRegistry.ts` 声明 `preloadPath`（`<namespace>.<method>`，严格 `<= 25` 顶级领域命名空间，放弃旧 345 平铺键）/ `domain` / `risk` / `mainFrameOnly` / `sandboxPolicy`；**W2 已全量强制生效**全仓 `no-bare-ipc-handle = 0`（统一走 `registerGuardedIpc` / `defineGuardedIpcDomain`，`securitySurface.test.ts` 100% 绿）；`SecurityAndScopeMiddleware` 四门洋葱管线（`handleScoped`）已通过 **`cocreationKernelIpc.ts`（26 条 `cocreation:*` 通道）生产挂载**，其余既有业务 handler 继续按域分阶段替换。
- 所有凭据响应 DTO 必经 `assertNoSecretLeakInDto` 后置断言，严禁明文密钥/token 跨 IPC 回传渲染进程或 iframe。

## 基本纪律

- **接口先留对下游**：被下游依赖的模块，接口签名必须为未来需求预留（`expected_downstream_consumers` 在 epics.md story Dev Notes 标注）；下游 task 经 spec 消费上游接口与设计决策（默认值选择 / V1V2 边界 / 取舍理由 / 不可变约束），不直接读上游源码猜接口。
- **consumption claim 必 fresh 核实**：design/plan 里「保留 X 因 Y 消费」的 claim，写入前/消费前重新 Read+Grep 核实 Y 真的引用了 X，非凭摘要。
- **跨层命名**：跨 type 同名字段必须同源（同名不同源 → 后加侧改名消歧）；同概念跨层同 root（勿 A 层 `foo` B 层 `bar`）；后加让步（先实现侧保持，减少 blast radius）。
- **helper 复用先于重造**：新写 parse/format/validate/前处理前先 grep `utils`/`helpers`/`common`/`constants` + codegraph；≥2 站点会用到则先提取 helper。
- **behavior-risk 改动分离 commit**：safe（dead code 删除/改名不改语义/helper 迁移）→ `refactor:` 一类一 commit + full suite gate；behavior-risk（error type/timing 变 / 加严校验 / trust-boundary 变化）→ `fix:` 独立 commit + 注明行为变化。trust-boundary 防御（IPC input / LLM response / file parsing 的 broad-catch）不误删，但须 log 不 silent。
- **跨包文案耦合须守门**：一侧用字符串针（前缀/子串/整句）拦截另一侧产出的文案时，必须配交叉校验测试——跑**真实现**产出真文案再断言针命中；「把原文手抄进测试」的写法，对方改文案即静默失效且零测试红。守门成立须负向验证（往针里注入漂移字符能让用例变红）。
- **透传 ≠ 到达消费者**：「原样透传」只保证不丢键，不保证到达。判「某消费者能否看见字段 F」必须核**该消费者的实际读取面**（如 MCP 回帧只取 `output` 文本、CLI 历史工具段只序列化 `content`）——能到达哪一层按消费方实际读什么定，不能按「透传」推断。
- **wire 可选字符串归一三处同款**：trim 后判空（`''` 与 whitespace-only → undefined）——wire schema transform / 协议层归一 helper / agent 装配点同步（sessionId 先例）；漏一处 = 空串落列非 NULL。

## 多处同步契约

### creativeFieldKey 四处映射同步

加 creative field（扩 `creativeFieldKeys`）时四处同步，漏一处 = silent data-drop / typecheck fail / prompt 自相矛盾：

| # | 位置 | 漏加后果 |
|---|---|---|
| 1 | `creativeFieldKeys`（shared-contracts `contracts/creative-fields.ts`，source of truth；schema/initFieldVersions/slice 按此通用遍历自动支持） | 根 |
| 2 | `FIELD_ALIAS`（agent `engine/contextBuilder.ts`） | fieldVersions 不设 1，patch 校验失配 |
| 3a | `FIELD_TO_KEY`（`shell/main/sync/fieldSyncBridge.ts`，`Record<string,string>` loose） | **silent data-drop**（只 persist metadata 不 persist data） |
| 3b | `FIELD_TO_KEY`（`shell/main/sync/localProjectRepository.ts`，`Record<CreativeFieldKey,string>` strict） | typecheck fail（exhaustiveness 兜底） |
| 4 | field union（story-sync `src/prompt.ts`） | prompt 自相矛盾 |

grep 验证覆盖三种格式：逗号列表 / object literal 冒号映射 / count 断言（`toHaveLength(N)` 加 field 后要 bump）。loose Record 无编译器守卫，靠 grep + 集成测试兜底；改 strict→loose 是 regression。

### registry 派生字段五处同步

给模型加 registry 派生能力标记（`model-registry.ts` 内建 glob 表 additive 字段）五处同步，漏一处 = 字段在某一层静默消失：①`ModelRegistryEntry`（contracts/model.ts）；②`infoFromEntry` 条件展开**保持键 ABSENT**（`...(entry.xxx ? { xxx: true } : {})`，非 undefined——`'xxx' in resolved === false` 是消费方判定形态）；③`resolveModelInfo` 返回类型与实现；④`resolveModel`（shell `modelGatewayIpc.ts`）条件展开挂 `ResolvedModel`；⑤`ResolvedModel` 类型。能力标记只给**确定支持**的条目；未标 ≠ 不支持（消费方走安全回退，如 vision 未标 → 转述不盲发）；家族内混有非能力变体（gpt-4*、o1/o3 型）一律不标。测试配条目断言 + resolveModel 展开矩阵（标记 true / 普通 ABSENT / basename 二轮）。

### schema 破坏性收紧须配读侧内存归一与显式写侧迁移

改窄已有持久化字段 schema（string→object / enum→union / optional→required）时，必须在 `loadProject`（`shell/main/sync/localProjectRepository.ts`）strict parse **前**加**纯内存就地归一**（element-shape 嗅探，严禁在纯读路径改名/重写/备份原文件——见 [storage-lifecycle-bundle-contract.md](../shell/storage-lifecycle-bundle-contract.md) §2），并在显式写路径（`withProjectLock` 内）落盘迁移。若缺读侧兼容归一，旧 `project.yaml` 会 parse 失败触发错误阻断（历史反模式曾静默 `backupCorruptFile` + 重建空项目，现已明令禁止）：

```ts
if (Array.isArray(parsed.outline_v2?.major_turning_points)) {
  parsed.outline_v2!.major_turning_points = parsed.outline_v2!.major_turning_points.map(
    (tp: any) => (typeof tp === 'string' ? { type: 'core-anchor', label: tp } : tp));
}
```

配套回归测试：saveProject 写旧形态 → loadProject → 断言迁移后形态 + 非 null。区别于加 creativeFieldKey（那个有四处映射 + strict Record 兜底）；既有字段内部收紧无编译器守卫，纯靠迁移 + 测试。design 写「旧 X 降级为 Y」必须落 code。

### bounded action enum op 防 silent no-op

字段用 discriminated union + 机械投影器（`applySceneGraphActions` 型）时，schema 每个新 op variant 须被投影器 switch 显式处理，或经 pre-projector 纯代码 **expander** 展开成既有机械 op——否则合法 op 落进无 case 的 switch 静默 no-op。复杂 op（图遍历/算法）走 expander（分层：expander=算法、projector=机械 by-id、revalidate=校验）；新 op 进 schema 同时接 expander + 端到端测（handler→expander→projector→revalidate 全链）。

## schema 模式

### optional 数组二态契约用 `.min(1)` 拒空 `[]`

optional `z.array(X)` 当语义契约是「缺失=状态A / ≥1=状态B」时加 `.min(1)`——空 `[]` 不属任一状态须拒收；否则下游 `?? []`/truthiness 把 `[]` 与 `undefined` 混淆（`[]` truthy 走多值路径但迭代 0 次）。区别于 required 数组带 `default([])`（空=合法状态）。

### discriminatedUnion cross-member refine 用顶层 `.refine`

跨 member 约束放顶层 `.refine` on 整个 union，勿在 member object 内 `.refine()`——member 内 refine 把 `ZodObject` 变 `ZodEffects`，破坏 discriminatedUnion 推断，下游 `switch(op)` 失 TS 穷尽性（TS2366）。顶层 refine 返 ZodEffects 但不改 `z.infer`。顶层 refine path 指向具体字段让错误定位准。

### 图 expander/projector 拷可变数组须 deep-copy

拷贝/派生节点处，可变数组字段按值拷贝（`n.presentationSpans?.map(s => ({...s}))`），勿按引用——下游原地改（push/splice）静默 corrupt 源 + 共享引用使 canonDiff 漏报（stringify 同一对象恒同）。

### equality/diff 消费者归一 optional 第三态

canonDiff / shallowNodeEqual 等 equality 消费者对 optional 字段按 schema 第三态哲学归一（`?? []` / `?? ''`），否则 undefined vs 空值报假 changed；同函数内 sibling 字段同归一策略。

### 外键 `index` 不保证连续

外键 `index`（`episode_outlines[].index` 等）schema 只 `int.nonnegative`，无连续性约束、无 reindex 守卫（agent 直写）→ 删章留 gap / 1-based / 重编号都可能。按 index 值放置的视图（grid 列/像素几何）：cell、列头、几何、canAdd 判断全用 raw index 同一套坐标（勿 cell 用 index、头用数组位置）；网格按 `maxIndex+1` sizing（非 count——gap 时 count < max+1，高 index cell 溢出错位）；「下一章存在」用 `episodeIndexSet.has(cur+1)` 非 `cur < maxIndex`（gap 时后者误判启用 → click 静默 no-op）。fixture 须含 gapped 形态（`[0,2]`）——连续 fixture 隐藏此类 bug。

章节磁盘 `sort_order` 是排序后密集位置，episode↔chapter 映射和自动建章使用完整合法集纲按 index 排序后的 0-based 序位，不能直接比较 raw index 或统一减 1；显式 chapterId 保持优先，重复 id/index、坏条和歧义拒绝，不筛条猜位。不改变结构画布的 raw-index 坐标。

### 语义分类字段用自由值 + 策展词表先验

语义型分类（craft/题材/枚举角色，归类需 LLM 判断）用 `z.string()` + 策展词表常量作 prior（注入 agent prompt + UI 补全），**不门禁**（零 migration 自定义新类）；封闭 `z.enum()` 仅用于纯代码 dispatch 的机械型分类。封闭枚举让纯代码按词库判叙事分类 = 假信心门（ADR-3）。

## 派生索引与 IPC

### entry_id 跨项目命名空间

共享 `closure_entry` 表（跨项目、`project_id` 分区、`entry_id` 是 PK）的派生索引，entry_id 必须 `` `${projectId}:${sourceId}` ``（projectId = registry 5 位）——raw sourceId 只在项目内唯一，两项目同名条目撞 PK 后写 clobber 先写。orphan cleanup 恢复 sourceId 切片 `entry_id.slice(projectId.length + 1)`。命名空间对检索透明（检索按 project_id 列 + FTS/vec）。配 clobber guard：既有行 `source_kind` 不符时 warn+skip。

### field_patch metadata 子字段 patch 路由必须在 continue 前

同一 tool result metadata 挂主 field_patch + 子字段 patch（`worldConstitutionPatch`/`infoReleasePatch`/`emotionCurvePatch`）时，UI `agentSessionSlice` 的 field_patch 分支 `continue` 前必须路由全部子字段 patch 进 `fieldPatchEntries`，否则静默丢失。子字段 patch 可出现在两条 metadata.type 路径：`chapter_review`（走分支外独立路由块）与 `field_patch`（须内联分支内 continue 前）——两路径互补都保留（metadata.type 互斥无重复），勿假设子字段总在 chapter_review。

### handler coerce Array 区分「全垃圾」vs「显式空」

unknown→Array 强转函数：非 Array 或全垃圾（非空但过滤后空）→ 返 `undefined`（caller 不 stage，保护既有数据）；显式 `[]` → 返 `[]`（intentional clear）。若全垃圾返 `[]`，caller `coerced !== undefined` 判 true 会 stage 清空 patch——LLM emit 垃圾误清既有字段。handler 是唯一 enforce 点（remoteToolProxy 不调 parameters.parse，LLM param 可绕 JSON-schema）。

## 协议与多模态

### vision content parts

`generationMessageSchema` 仅 user role content 可为 `parts[]`；part = `{type:'text',text(min1)} | {type:'image',image:imageInputSchema}`，外层 `.min(1)`。协议层各映射（openai `image_url.url=data:<mime>;base64,` / anthropic `source:{type:'base64',media_type,data}`）。media_type 以**嗅探字节**为准（魔数），非信声明 mime（Anthropic 对不符严格 400，发侧纠正而非拒绝）；纯 string 路径 wire body 逐字节不变（回归测试钉死）。

### 思考控制映射单源

统一档位（auto/off/low/medium/high/max/custom）→ 厂商参数翻译只写一份：`shared-contracts/model-thinking-profiles.ts`（THINKING_PROFILES + mapLevel/validateCustom）+ `model-protocols/generate.ts` 的 `applyThinkingControls`（双协议唯一分派点）。`packages/model-protocols/src/unifiedSseDriver.ts`（`UnifiedModelTransport` 统一 SSE 驱动，P1 收敛轮 #1）同步对齐该规范：① `serializeAnthropicPayload`（`appendAnthropicUserMessage`）与 `serializeGooglePayload`（`appendGoogleUserParts`）均将连续 `role === 'tool'` 及相邻 `tool`+`user` 同轮按原序归一化合并入同一条 `role: 'user'` 的 `content[]`/`parts[]`（保证角色严格交替、防连续 user 轮 HTTP 400）；② `serializeGooglePayload` 接入 `applyGoogleThinkingControls` 将 `req.thinking` 透传至 `generationConfig.thinkingConfig`（拦截旧代非 thinking Gemini 1.x/2.0，`custom` 前置模型能力守卫且 Gemini 3 `custom` 仅接受受支持 `thinkingLevel` 枚举、禁发数字 `thinkingBudget`；对齐 Gemini 3 `thinkingLevel`、Gemini 2.5 `thinkingBudget` 夹紧 `maxTokens`、`off` 与 `auto` 零回归，详 [security-vault-sandbox-contract.md](../shell/security-vault-sandbox-contract.md) §4）。新厂商/新模型三处同步：registry pattern → THINKING_PROFILES 条目 → applyThinkingControls 分派表。UI 协议兼容判断走族规则（`protocolSupportsThinking(kind, protocol)`）非 kind 全枚举。回传链同族：reasoning 无第二拼装点（OpenAI `reasoning_content` 按 REASONING_CONTENT_KINDS 门控挂回、一方端点不送；Anthropic thinking 块 + signature，缺 signature 跳过不伪造）。**消息跨 IPC/parse 边界的字段必须在 schema additive 声明**（未知键被 zod parse strip）。

### Anthropic cache_control 显式断点（dialogue 车道）

request 级 `cacheControl` flag 三面同步，缺一 flag 到不了协议层：① agent 缝 `GenerateOptions.cacheControl` + body 构造点 `=== true ? true : undefined`（ipc-provider 逐字段手拼缝）；② wire schema `textGenerationRequestSchema.request.cacheControl`（`z.boolean().optional()`）——payload 经 `generateTextPayloadSchema` 在 shell 侧 zod parse **默认 strip 未知键**，schema 测试须钉 JSON 往返穿透存活（agent 缝 as any 直调豁免 parse，此风险装配测试不可见）；③ `buildAnthropicBody` 消费（stream/非流同源单点）。

契约细则：
- 置位形态 = 2 断点 ≤ 官方上限 4：system 数组块形尾块 `cache_control:{type:'ephemeral'}`（join 保字节序）+ 最后一条消息末块（string 升格单 text 块 / blocks 末块加键）。
- **空串守卫**：尾消息 `content === ''` 与 join 空 system **不升格**、保原 string 形态——Anthropic 拒空 text 块（400），'' string 形态可发。
- 装配：dialogue 两 generate 点 unconditional true（kill switch 拍板不做——第三方网关拒收 cache_control → 全 dialogue 400，遇报 issue 再加开关）；leader 压缩摘要调用经 `CONTEXT_SUMMARY_TASK_TYPE` 门控排除；链/child/skill 车道恒 undefined（laneWiring 钉面）。OpenAI 读而不动（隐式缓存）；agy mirror 内建不消费。
- **usage 三桶口径**：Anthropic `input_tokens` **不含** cache 桶——`promptTokens = input + cache_read + cache_creation`（计量/校准消费方直读 input 会低估）；`cacheReadTokens` 条件展开透出（ABSENT ≠ 0 纪律，agy driver 同形态）。
- 零回归门 = 缺省 body **原始 JSON 串**全等断言（`toEqual(JSON.parse(body))` 归一键序，不证字节性）。

```ts
// Wrong：flag 挂 CacheConfig——context 层配置 vs 请求级协议事实层级错配，且 prepareContext 产物渗进协议字段
cacheConfig.enablePromptCache = true
// Correct：request 级 flag 三面同步 + 旧死字段同批删（防第三平行缝）
request.cacheControl === true
```

### 当前三 CLI provider 合同

Antigravity、Codex 与 Claude Code 的当前接入以 [CLI bridge runtime](../shell/cli-bridge-runtime.md) 为执行合同：复用项目 native 对话、原始预算/工具 occurrence、有限授权工具面和精确 entry 历史。CLI 厂商线程、内容 mirror 或「已经写到 stdin」不能作为 native 已提交事实、分支锚或工具权限。工具与媒体能力按实际提供者资格证明；不能由 CLI 类型推断无工具，也不能把图片引用/转述当成原始像素。

HTTP/CLI 凭据字段互斥和 early dispatch/no hidden fallback 原则保留；当前所有 CLI 类型及发现/显式路径语义遵循 shared model schema 与上述运行时合同。具体旧 driver 的池化、缓存和转写细节不向其它 CLI 或当前 native authority 泛化。

### 旧 Antigravity standalone driver 记录（历史范围）

下文记录架构迁移前独立文本 driver 的实现与研究结论，供维护残留兼容入口时定位；不是当前三 CLI native 消费面、工具能力、历史恢复或精确分支的验收合同。


第三协议形态 `'antigravity-cli'`：无 baseUrl/apiKey（凭据走 CLI 自带登录态），定位用 `cliExecutable`。协议×传输面字段**双向互斥**——CLI 键禁 HTTP 凭据字段、HTTP 键带 `cliExecutable` 拒收；互斥 refine 挂 `apiKeyEntryObjectSchema` 派生的 entry/save 两面，base 保持纯 `ZodObject`（refine 挂 base 即成 ZodEffects 断 extend/`.shape` 消费链）。CLI 形态无工具调用（UI badge「CLI · 无工具调用」；工具面经 MCP 桥另接）。generate.ts 两公共入口顶部**早退三分派**先于一切重试/韧性包装——CLI 502 后驱动器恰被调一次，流式降级层不得重发。

`sessionKey` 两态：`.min(1).optional()` + `'' → 缺省` transform（'' ≡ 缺席）；装配侧 `|| undefined` 双保险；条件展开统一 truthy（`''` 与 undefined 一致）。会话驱动：长驻 stdin 进程 per `(sessionKey, keyId, modelId)`，FIFO 串行 + idle-LRU 逐出（绝不杀在途）+ 同键 spawn 单飞；wire 无消息 id → mirror **内容锚定**（段 sha256 前缀比对四分支：追加/分歧/冷启动/零尾段=分歧），commit-on-write-success（「已发」语义）。缓存经济性事实：上下文缓存**只在进程内会话+大上下文触发**，跨进程/续接恒 0——per-call spawn 无缓存红利，长驻是架构前提。单 turn usage = step DONE 求和（result.usage 是会话累计，不可当 turn 口径）；缺席计数器保持键 ABSENT（unknown ≠ 0）。角色标记转义：转写内容中【系统指令】类标记首括号不可复原替换（→全角）；system 块 Closure 自产不转义（已持 system 级权威，转义无增量）。

**会话池键 = 逻辑会话命名空间**：不同逻辑循环分键（`chain:<id>:writer` / `chain:<id>:verify` / `dialogue:<sessionId>`〔09-12 稳定化接回——leader 对话车道〕）——共键交替调用 = mirror 判分歧冷重启，缓存红利蒸发；HTTP 形态前缀缓存同理失效。前缀不稳定（system 每轮重嵌全量设定）的病根已由 system 稳定化根治：dialogue system = 恒定区（leader yaml + DEFAULT_CLOSURE_PROMPT + path 行 + 静态能力段 + skills + tools），设定走 pinned 编译前缀（变更轮 diverge 一次），interaction 状态走 user-role 状态注记尾部追加（append 永不破缓存）。

**子进程树终止纪律**（任何 `taskkill /T` / `kill(-pgid)` 面）：kill 前必须查子进程已退（`exitCode !== null || signalCode !== null || exited` 任一 → 跳过树杀零信号返回）——进程已死且 OS 回收 pid 后树杀会终止**无关进程组**；Windows 平台杀法（taskkill）用异步 execFile + 回调内 plainKill 回落，同步 throw 回落在异步失败（ENOENT/拒绝访问）下永不触发。

## 结构与分层

### 单源纯函数多暴露面

跨消费端的能力 = 一个 shared 纯函数核心 + 多个暴露面（工具面 / 装配面 / 编译面），各暴露面只做接线（取数组装 + 调核心），核心逻辑一份；判断语义的层级不因暴露面不同而变（L1 永远纯计数，判断归 L2）。

### 解析序遮蔽字段——写侧剥离义务

字段多级解析（`presentationSpans → episodeId(legacy) → presentationOrder.chapter`）的模型里，写最底层字段时必须同时剥掉全部上层遮蔽字段（`const {presentationSpans:_s, episodeId:_e, ...rest} = node`）——只写底层 = 写入被静默遮蔽 = ghost write + 撤回失效。衍生：no-op 判据按「解析后」口径；pending/撤回类写入同样剥；元素级形状守卫（`Array.isArray` 后仍验元素 `!= null && typeof==='object'`，注水 yaml 直达派生层）。

### 倒叙判定 = 跨层逆序参与

「阅读序 vs 故事时序」位移旗语义 = 节点是否参与跨 storyTime 层的逆序对（同层并列内部排序不算位移）。实现单源 `deriveReorderedByNode`（ui workbenchLayout），消费侧一律委托禁第二镜像实现。

### 世界字段证据：资格、候选范围与传输预算

1. **适用边界**：`query_world_state` 的字段历史和工作台召回详情复用 `contracts/world-field-evidence.ts` 的严格投影。证据是限定阅读范围内的补丁支持与历史，不是事实裁决；现有 `state/support` 兼容保留。
2. **来源资格**：每项 claim 保留实际贡献 generation 的 episode、generation、sourceRef 和 basis；资格检查前后必须是同一来源修订与 generation。按 episode 对应实际来源，不以相同故事时间替换来源，也不从摘要或当前状态反推证据。
3. **候选范围先于截断**：请求的 subject、attrs、物理/认知轴、POV 及已知 H 成员资格须在 source-work LIMIT 和派生选择前落实；amendment 计数使用相同选择条件。不相关早期记录不能耗尽目标字段预算。缺失 episode 来源保留明确 gap，不冒充已证明在 H 外；目标章节编辑前文本仍不能成为世界事实。
4. **状态语义**：`supported`、明确 removal 导致的 `absent`、证据不足的 `unknown` 分开表示；同时间候选与时序后继保留各自关系。缺少 state 键不是不存在的证明；认知 claim 不升格为物理事实。`semanticVerification: unverified` 与 `counterevidenceStatus: not-evaluated` 必须穿透消费端。
5. **跨层单源**：召回 IPC 直接使用共享字段投影 schema，不再镜像 DTO 或由 renderer 重建来源权威。历史片段、当前展开、未发送附件和实际模型送入分别记录；结构化字段证据不自动赋予 read handle 或发送证明。
6. **完整传输预算**：字段数、claim 数和文本长度上限仅控制形状；请求 token 预算必须覆盖整个成功结果，包括 identity、scope、question、text、rows、结构化 proof 和 diagnostics。超限时明确标记 omission，不把缺席投影解释成无历史或已验证。
7. **验证依据**：使用真实来源/SQLite 夹具验证来源漂移、同时间不同 generation、明确 removal、未知字段、认知隔离、所选 amendment 范围，以及大量不相关或 H 外记录排在目标之前的边界。对应 Task4 `research/world-field-evidence-20261023` 的12项功能回归；这不是规模或模型质量评测。

### 派生投影必须绑定消费的产品修订并保留来源

#### 1. 适用边界

消费 `DerivedQualification` 生成跨层投影时，校验实际产品修订和已消费来源。此规则来自 Task6 Package A 独立检查的两个已复现修复；私有候选检查通过不代表原生 producer、正式审查或产品入口已完成。

#### 2. 签名

复用 `source-lifecycle.ts` 的 `derivedQualificationSchema`、`sameSourceIdentity`、`sameSourceRevision`、`canonicalSourceRefJson`；已验证消费面为 `projectPromises(raw: PromiseReadonly<PromiseProjectionInput>): PromiseReadonly<PromiseProjection>`，输出来源为 `basisRefs: SourceRef[]`。

#### 3. 数据契约

在既有 work、capture、scope、来源和 dependency 校验之上，要求当前 qualification 有 `expected`，且实际消费的 `product` 与其同一身份、同一修订；仅 expected/observed 当前不能证明 product 当前。来源列表在资格与选择过滤后收集实际消费的产品及依赖，用 `canonicalSourceRefJson` 去重；不得带出未选中对象的语义依赖。这些 refs 是来源记录，不授予写权限或新的来源权威。

#### 4. 校验与错误矩阵

| 条件 | 消费结果 |
| --- | --- |
| selection 产品身份相同但修订不同 | 不提供可用选择；伏笔投影保留 `selection-unavailable`。 |
| role、publication、coverage、semantic 或 event-time 产品修订不匹配 | 拒绝对应当前依据，保留 unknown/gap；不据此产生完成结论。 |
| 语义结论消费额外已资格化章节依赖 | 输出保留该真实依赖，不能只列 registry/structure。 |
| 来源属于过滤掉的对象，或未被实际消费 | 不加入当前投影来源；不由 refs 生成权限。 |

#### 5. 正常、基础与错误样例

正常：同 capture/scope 且产品修订与当前 expected 一致，保留实际消费的章节、产品及语义/时间依赖。基础：相同来源只保留一份。错误：expected/observed 都是 r2、product 仍为 r1，却因身份一致而继续消费。

#### 6. 必需回归

覆盖 selection、accepted role、semantic、publication/coverage、实际 event-time 的旧产品修订拒绝；另测额外语义章节依赖被保留、canonical 去重及未选中对象依赖不泄漏。证据为 Task6 `research/domain-independent-check-20261024/REPORT.md` 的六项新增回归；真实 native publication、全部消费者与 App 仍需各自验收。

#### 7. 错误与正确写法

```ts
// 错误：当前的 qualification 状态或同一产品身份，并未校验所消费修订。
q.status === 'current' && sameSourceIdentity(q.expected, q.product)

// 正确：在原有 work/dependency/scope 检查之外，验证 expected 与 product 修订。
derivedQualificationSchema.safeParse(q).success
  && q.status === 'current'
  && q.expected !== undefined
  && sameSourceRevision(q.expected, q.product)
```

`sameSourceRevision` 不能替代其它资格检查。来源集合也必须来自通过过滤后实际消费的数据，不能在过滤前展开整个 registry 的依赖。
