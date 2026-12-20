# methodology skill（生成式提问方法论）— agent 层契约

> E9.2 约定层：`kind: methodology` 目录 skill 的格式契约、校验矩阵、分发与能力段纪律。执行模式 = **prompt-mode 纯文本指令**（见 [skill-compiler-vm](skill-compiler-vm.md)——不编译，无 ask_user/pendingUserAction 机械）。

## Scope/Trigger

写或改 `kind: methodology` 的 SKILL.md、扩 produces 词表、动 catalog bundled 根、动方法论能力段时适用。

## Frontmatter 契约

```yaml
kind: methodology            # 枚举唯一值；大小写归一（loader + manifestAdapter 双侧）
appliesTo: 场景设计/新场景起步   # 单行自由文本（同时进 Available Skills 与方法论能力段供主模型语义匹配；禁作机械过滤键）
produces: scene-design       # 词表键 或 ≤64 字符自由值；引号内空白 trim 后落 undefined 当缺失
allowed-tools: [scene_graph_update, creative_brief_update]  # ⚠ 连字符——驼峰 allowedTools 被静默丢（near-miss warn 提示）；严禁含已退役 38 旧读工具
# permission: （内置方法论省略，继承会话当前 discussion vs execution 权限；严禁再以 permission: suggest 锁死 0.5.0 execution 落盘，且绝不可将 discussion 提权为可写；调研类如 search-boost-* 保持 permission: readonly）
```

## produces 词表与路由（`skill/methodology.ts` 单源）

| produces | 路由写工具 |
|---|---|
| scene-design | scene_graph_update / creative_brief_update |
| character-design | asset_cards_update / growth_curve_update（9.2d D6：卡/弧分工——欲望 static 归卡、演变归弧） |
| story-premise | creative_brief_update |
| arc-design | growth_curve_update |
| info-release-design | info_release_map_update / promise_ledger_update（9.2c D5：意图轨 + 伏笔承诺） |

自由值合法（词表=先验非门禁），但路由自担。

## 校验矩阵（checkMethodologyConsistency，装配期 warnOnce 不阻断）

```
kind!=methodology            -> 恒过
produces 缺失                -> issue
produces 词表内(大小写不敏感) -> allowedTools ∩ 路由表 须非空且覆盖全部路由工具（部分覆盖 = issue——终章将缺一半产物）
produces 自由值              -> allowedTools 须非空（恒查）
issues 非空                  -> warn + 不进能力段（仍可装载手动调用）
```

## bundled 库现状（共 12 条内置 Skill，存放于 `apps/desktop/client/shell/resources/skills/`）

1. **7 条生成式提问方法论（`kind: methodology`）**：
   - `six-step-method`（`produces: scene-design`，场景设计/新场景起步/场景空转诊断，含 `references/`）
   - `four-causes-method`（`produces: story-premise`，整体设计/新项目起步/故事根基重构/主题漂移诊断，含 `references/`）
   - `information-gap-method`（`produces: info-release-design`，信息设计/悬念规划/伏笔布局/揭秘节奏诊断，含 `references/`）
   - `desire-emotion-method`（`produces: character-design`，角色设计/角色扁平诊断/弧规划/欲望驱动缺失，含 `references/`）
   - `anti-collapse-guardrails-method`（`produces: world-guardrails`，立项防写崩/新卷开篇立规/世界铁律/战力膨胀/掉马/金手指低谷/防 OOC）
   - `character-architect`（`produces: character-ensemble`，新书角色班底/S 或 A 级精雕/配角晋升/缺卡补救，含 `references/`；已清零退役旧读工具）
   - `world-system-architect`（`produces: world-system-tables`，系统面板设计/境界灵石账本/经营表/理智规则表/跨卷演进，含 `references/`）
   > **0.5.0 两档权限兼容不变量（2026-11-29）**：全部 7 条内置方法论不再声明 `permission: suggest`（避免在 0.5.0 默认 `execution` 模式下被 `stricterMode('execution', 'suggest')` 降级锁死落盘工具），改为继承当前会话的 `discussion` / `execution` 权限（`discussion` 态仍严格禁写，绝不提权）。
2. **3 条冷启动工作档位（无 `kind`/`permission`/`allowed-tools`）**：
   - `cold-start-thorough`（深谋远虑）、`cold-start-backbone`（骨架先行）、`cold-start-lightweight`（轻装上阵）。冷启动期由 `coldStartRouting.ts` 自动内联至 `<session_state>`；项目脱离冷启动（已有章节或大纲/场结构/集纲，`!isProjectInColdStartPhase`）后默认从 `## Available Skills` 隐藏（显式 `@skill cold-start-*` 仍照常可用）。
3. **2 条调研增强（`permission: readonly`，`allowed-tools: [dispatch_researcher, present_result]`）**：
   - `search-boost-fast`（一轮并行网页取证）、`search-boost-complex`（多波次并行网页取证与缺口补查）。

新 skill 照 `resources/skills/README.md` 骨架写，种子测试 mirror `test/methodology-seed-test-utils.ts` 与 `test/bundledSkillsIntegrity.test.ts`。

## 全生命周期按需直调与防锁死生命周期（Option A，2026-11-29）

- **目录暴露升级（`systemPrompt.ts` `buildRuntimeSystemPrompt`）**：`## Available Skills` 输出 `name` + `kind`/自定义来源标签 + 截断 `description` + `appliesTo` 适用语境（单字段截断 200 字符防膨胀）；成熟项目（`!isProjectInColdStartPhase`）传 `excludeColdStartSkills: true` 隐藏 3 条 `cold-start-*`；无 `skill` 工具权限的专职子代理（`childAndBgRuntime.ts`）传 `includeSkills: false` 零注入。
- **全生命周期直调纪律**：打破“只限冷启动 / 必须先停一轮等点头才可打开 Skill”的旧限制。无论筹备期还是正式写作/改稿期，只要作者本轮意图与 `Available Skills` 中任一内置或自定义 Skill 的 `description`/`appliesTo` 明确匹配，Leader 直接在本轮调用 `skill({ name })` 读取指引后再执行（仅创作方向分歧或重大结构改动时按正常节奏请作者拍板）。
- **激活期只读保底与动态 Pin**：`ACTIVE_SKILL_SYSTEM_TOOLS` 保留全部 6 大统一只读检索门面（`UNIFIED_RETRIEVAL_TOOL_IDS`）；激活任意 Skill 时自动 pin `skill_resource_list` / `skill_resource_read` / `end_methodology`（不增加默认 Level-1 19 常驻工具预算）。
- **非 methodology 受限 Skill 单轮自动归位、双层恢复与免 `end` 直接切换（2026-11-29）**：
  - **直接平滑切换**：同一会话内任意时刻无需先调 `end_methodology`，直接调用 `skill({ name })` 即可切换到新 Skill；切进新 `kind: methodology` 立即接管 `allowedTools`/`produces` 并归零新方法论的 `answeredAskAuthorCount`（同批并发 `[skill(B), writeTool]` 亦严格隔离，严禁旧方法论问答计数泄漏给新方法论）。
  - **双层语义（Methodology 持久层 + Non-Methodology 单轮叠加层）**：方法论 A 活跃期临时调用非方法论 Skill B（如 `search-boost-fast` 或自定义单轮 Skill，含连续叠加 B1 → B2）时，本轮 B 生效期间按 B 的白名单与权限约束执行；当 B 经 `end_methodology` 退出、回合末/中止/异常经 `clearActiveSkill(..., { onlyNonMethodology: true })` 清理或跨真实用户回合边界失效时，**自动恢复底层未结束的方法论 A（含其 `allowedTools`/`produces`/`kind` 及未受影响的问答计数与纪律段）**，绝不误判成 `other-skill` 永久截断 A。仅当无底层挂起方法论或显式对方法论本身调用 `end_methodology` 时才彻底退回无 active skill 态（冷重启后确定性无复活）。
  - **AGY 桥侧对等双层与 `faceNames` 动态合流**：`agyBridge.ts` 维护单层 `suspendedMethodology` 槽与 `clearBridgeNonMethodologyActiveSkill` / `activeSkillEnd` 还原逻辑；且在 `skill(B)` 激活或底层方法论还原后，将 `allowedTools` 与 `ACTIVE_SKILL_AUTO_PINNED_TOOL_IDS`（`end_methodology` / `skill_resource_list` / `skill_resource_read`）中真实存在于公有 `ToolRegistry` 且通过权限/检疫/scope 校验的工具动态补齐进 `record.faceNames` / `record.face`（并按需推 `face_update`），避免同轮后续调用被 Gate 1 误拦且绝不绕过安全/只读/权限门禁；`dialogueStreamRuntime.ts` 的 `operationCapture` 不再被回合入口 `initialSkill` 永久锁死。

## 提问纪律（内容层，prompt 模式唯一「机械」面）

- 一问一停：turn 终于问句，不自行推进不自行落盘；追问 ≤2 轮/问。
- 防抢跑机械面 = allowedTools 白名单跨 turn 恢复（`loop.ts` 历史反扫 activeSkill）——终章指令不得要求白名单外能力（如查卡读工具）。
- 累积 = 会话历史天然；**方法论 skill 预载载荷压缩豁免**（kind 分类 critical，两压缩路径摘回——见 [context-management](context-management.md) retention 段）；非方法论 skill 载荷仍按体量分类（可被压缩，缓解 = skill 工具重载）。

## 悬空引用对账（方法论占位 → 建场收敛）

- 方法论期允许 info_release entries / promise beats 的 `sceneRef` 填语义占位 id 悬空待建场（skill 明文指引）；检测 = `findDanglingSceneRefs`（shared-contracts findDangling* 家族，判据唯一 `sceneRef ∉ sceneGraph.nodes[].id`，空/空白 sceneRef 非引用跳过，sceneGraph 不可读返 [] 防假阳性）。
- 对账组合件：story-planner 派发 vars 带 `danglingRefs` 人话清单（读通道三跳 best-effort）+ yaml 纪律段教化（按语义换真 id：info_release `update_entry` 整条改 / promise beat `remove_beat`+`add_beat` 重挂）+ `scene_graph_update` 注册层 Warn 包装（建场侧双成功形贴 `qualityGateIssues` warning 不拒；失败形直返）。
- **Warn 挂建场侧不挂写入侧**——fresh 项目「先方法论后建场」合法时序，写入侧 Warn 常态误报。改写工具不在 STORY_PLANNER_ALLOWED_TOOLS：规划员汇报对账表、leader 落笔（与「集纲挂锚归 leader」同分工）。episode 侧 `linked_episode_ids` 对账归 episode-planner 家族（责任分界，机制未做）。

## catalog：三根与三态

- 优先序 **project > external > bundled**（用户显式配置胜随包分发）；bundled 被同名遮蔽 → warnOnce（project/external 间既有静默保持）。
- `source` 三态 project/bundled/external；project 判定 = `root === projectPath || startsWith(projectPath + path.sep)`（win32 大小写归一）——裸 startsWith 会把兄弟目录误标。
- bundled 根经 `setBundledSkillsRoots(roots[])` 注入，固定包名 `'bundled'`（保留名：非 bundled 根撞名 warn——packages.bundled 开关会误伤用户根）。

## 能力段（buildMethodologySkillsSummary）

只列一致性通过的 skill；description/appliesTo 各截 200 字符；三态防御（零方法论/读失败 → 段缺省不炸）。**拼装 leader 专属**（9.1 CR-20 上移 `buildMainRunConfig`，插 capabilitySegment 与 questioningSegment 之间；catalog 每 turn 单建共享——状态注记提议候选与能力段双消费点）——child/skill 执行器三车道不再得段（9.3 D13 同型）。

## 方法论提议站 + 选择面（E9.1/9.5）

- **入口双通道**：AgentPanel `'methodologies'` 视图手动浏览选定（`@skill <name>` 普通消息启动；选择面顶部判定推荐位，见下）+ 提议时机站（leader 主动建议）。**两车道同入口**：`@skill` 预载在 lane 判定前解析（桥车道同效），桥面含 skill/ask_author/end_methodology 全回路件——提问卡、end 退出两车道均可达。已知边界：leader 经 skill 工具**中途**激活（非 @skill 预载）时，面可见性下一 turn 生效（当 turn 面不换——两车道同语义；桥车道下一 turn 经 face_update 推帧零重启生效），纪律段即时生效。
- **提议站双形态**：静态能力行（「主动提议时机」链——灵感记下后提议立人物与世界**并**提议用一条方法论深化；有推荐信号时按其推荐说，无信号时挑 2-3 条适配的）+ 动态信号行（状态注记「方法论提议信号」）。
- **时机门（冷启动/筹备期专属，可重燃）** = `isProjectInColdStartPhase(pipelineStage, { chapterCount })`（已进入正式写作或已有大纲/场结构/集纲的成熟项目直接跳过，零额外 `review-judge` LLM 消耗、零忽略 `userText` 的过时推荐噪音）∧ `hasInspirationRecorded`（computePipelineStage 单源）∧ 候选非空（listConsistentMethodologies 全量）∧ `readLatestMethodologyActivation(messages).status !== 'active-methodology'`（'other-skill' 门照开——「方法论未在跑」字面成立，分寸归 leader）∧ `session.methodologyRecFingerprint !== 当前指纹`（克制门：同语境不重提，session meta 持久跨重启；判定成功且推荐行进 snapshot 即写）。end 后事实变更（如方法论写进世界设定）→ 可再荐下一条；婉拒克制纯措辞级（机械检测拒绝 = 假信心门）。
- **信号行两态（冷启动期）**：成功态 = 判定产物（排序 1-3 + 理由 + leader 纪律：若本轮意图明确匹配可直接 `skill({ name })` 查阅，尚未明确方向时向作者提议 / 推荐是优先不是限制 / 不说明理由不推翻）；降级态（判定失败 / 判定门关〔judge 档网关不可服务，见下〕）= 措辞级行文，候选名封顶 3（name 码点排序后取前 3；全量清单在能力段）。首句事实级单档（「灵感已记下，当前没有方法论在跑」）——勿断言「语境有了新变化」（克制指纹 undefined 时该断言不真）。
- **单源策略**：判定产物（成功 items / 降级标记 / 不发）作数据传入 `buildSessionStateSnapshot`，渲染门只判在场——不重复评激活态，防双门漂移。

## 方法论判定（E9.5 动态选，`runtime/methodologyRecommendation.ts`）

- **判定调用**：代码侧装配考卷（灵感原文 rawRequirement 截 4000 字符 + 类型语境〔genreTags 逐 tag `findGenreValueOfTag` 归轴 + playbook 提示，零过滤〕+ PipelineStageFacts 事实清单 + 全量候选 name/description/appliesTo/produces〔name 码点排序；commitments 合计截 4000〕）→ review-judge 档单发 generate → JSON 解析（items 1-3、name ∈ 候选集、reason trim 非空 ≤200）→ 失败重试一次（失败 assistant 输出先进上下文再发分类错误反馈；错误原文只进日志不进 prompt）→ 仍败降级。HTTP 缺省 **8s 总预算**；main 的 `resolveExternalTurnMode(ref,false)` 确认 CLI 时缺省 **120s 总预算**，包括启动、首次输出和 schema 重试；模型名/目录标签不作协议判据。显式 `timeoutMs` 只能缩短协议上限。两站（方法论/真实性）共用 `recommendationDeadline`，零工具循环（B1：输入代码侧装配，非教 LLM 调工具）。
- **取消与接纳**：当前 leader 的 abort signal 贯穿两站；超时/作者 Stop 不采用迟到输出，不启动后继重试。native source/admission/budget 拒绝及 `pi one-shot: unanswered: aborted` 属控制失败，不作为网络错误重试；HTTP native carrier 的精确 `unanswered: faulted: model request admission denied: ` 包装须先解开再识别同一 typed 拒绝，普通 provider fault 仍保留一次重试。native 权威与真实用量账本仍由 main 校验/保留。inflight 订阅者的更短等待/取消不终止另一调用方仍在使用的共享 producer；被取消的订阅者不落成功产物。无可信协议解析器的独立调用保持8s。
- **调用缝**：两个 leader 调用点（sendMessage / streamMessage）把 `generateImpl`（`options.generate ?? 模块级 generate`）作参数传入 `appendSessionStateNote`——直接用模块级 generate 会绕过 options.generate mock 测试缝；opts 带 sessionId + `taskType:'methodology-judge'`（全调用面计量惯例）。
- **指纹与缓存**：指纹 = sha256(装配输入归一 JSON)，输入全量决定；同指纹零重算（LRU cap 32；failed 条目 15 分钟 TTL 过期可重试）；inflight Map 同指纹共享 promise；跨指纹晚到覆盖防护 = per-project 记账按判定发起时戳排序（慢归来的旧语境结果不覆盖新语境）。
- **判定门（`judgmentServable` 单源）**：session-bound native 车道装配了 main 的 `resolveExternalTurnMode` 时，两站零工具判定允许进入；AGY 对话工具同意（granted/declined/rejected）不作为零工具判断的许可门。main 仍按捕获的 review-judge ref 解析协议、验证当前源/预算并拒绝不可服务模型；期限策略只读 `resolveExternalTurnMode(ref,false)`，不开放工具面。未装配该 native 缝的旧调用点保留 `!probeAgyBridgePossible(judgeRef ?? fallbackRef)`（HTTP/off/declined 放行、AGY bridge/rejected 拦，缺档用 dialogue 代理）。turn 入口 captured judgeModelRef 贯穿两站，零模型名判断、零追加用户同意。
- **per-project 记账**：内存 LRU cap16 + 原子持久化 `<project>/.closure/methodology-recommendation.json`（兼容旧 `.orison` 工作区目录），重启读回。IPC `'agent:get-methodology-recommendation'` 只呈现成功态，未判定/降级返null；陈旧结果先返，补算异步，不变为事件推送。项目单参/readonly检视仅读保存结果；正常Picker带当前business session locator。main验证注册sender→项目、精确session归属、idle/lease及源快照，再签发fresh `methodology-maintenance` operation（review-judge角色、空工具面、独立current budget）；旧conversation仅内容关联，旧cancel/failed/unknown hold不复活、不清除。key含main action UUID、session、输入及源hash；同一次JSON修复保留有序原考卷/失败assistant/反馈user历史，用不同attempt，不能回放同一个坏结果。main同步复核项目/session/settings快照；producer在I/O前后重算完整输入指纹，并在共享/缓存成功写入前复核源。Stop、源变、项目解绑拒绝采用迟到结果，旧保存产物继续服务，实际用量/hold按native事实保留。HTTP仍8s且遵守原严格边界，可信CLI120s。无selected locator不得从display history或“最新session”猜授权。
- **红线**：候选集恒 = listConsistentMethodologies 全量，零 genre_tags 参与（候选数恒等机械可测）；appliesTo 只进考卷文本与展示（语义消费归 LLM，无 string-match/过滤用法）；推荐是优先而非门禁，冷启动尚未明确方向时由作者挑选或点头，但用户意图已明确命中某条 Skill 时允许主模型当轮直接调用 `skill({ name })` 读取指引。

## 类型分类库（genre-taxonomy，E9.4）

- **单源**：`packages/shared-contracts/src/contracts/genre-taxonomy.ts`——五轴常量（domain 题材域 / orientation 取向 / creation 创作性质 / trope 流派 / style 风格强调），值 = `{value, aliases?, playbookRef?}`；mirror craft-type-vocab 形态（纯常量+类型，非 Zod 非 enum）。UI 快选（总览页轴分组 chips）、leader 感知面（radar 题材先验行 + 题材提议站信号行）、9.5 动态选共用此源；**组件/段内禁硬编码策展清单副本**（平行清单必漂移）。
- **红线**：类型 = 强调先验非门禁——按 genre_tags 过滤/收窄方法论面的任何逻辑（含隐性）禁止；先验行措辞须许可式 + 「永不禁」兜底；aliases/playbookRef 是归位与检索路由锚，禁作机械过滤键。
- **匹配语义**：`findGenreAxisOfValue` = trim 后精确匹配（双侧 toLowerCase），aliases 同规则；同轴值族可共享 alias（玄幻/仙侠 同指 playbook-xianxia）；跨轴重复由数据测试钉死。
- **craft 检索扩张**：按 genre_tags 查 craft KB（query_craft tags 精确匹配 frontmatter）前先经 findGenreAxisOfValue 扩张 value∪aliases（玄幻 → 并入复合 tag 玄幻仙侠 才命中 playbook）；tags 去重封顶；注入有 k 与字符双界。
- **动态事实行落点**：radar 类先验/信号行必须加在 `buildSessionStateSnapshot` 的 pipelineStage 块内——snapshot 之外的追加既不进 note 也不进 hash（genre_tags 变更不 diverge = 旧值滞留）。

## Wrong vs Correct

```yaml
# ❌ 驼峰字段——allowedTools 被静默丢弃（白名单收窄失效 + 校验报「无交集」）
allowedTools: [scene_graph_update]
# ✅
allowed-tools: [scene_graph_update]
```

## 强制选择回路（E9.3，ask_author）

- 提问纪律段运行时注入 buildMainRunConfig（leader 专属，child 不背义务）；触发 = 最新 activeSkill.kind==='methodology' 且其后无 end 标记。SKILL.md 不写「怎么问」。
- ask_author 契约：question + candidates? [2..5]{headline ≤40, detail?, axisTag?}（省略=开放必答态）；挂起 promise 阻塞 runLoop；abort 必 resolve `{kind:'aborted'}`。
- 写门两规则（runLoop 派发段，先于 assertToolAllowed）：①pending 或本轮历史存在未答 ask_author → 写类 + spawn 派发工具拦（含重启后 meta 卡在场面——卡在即未答）；②produces 词表命中时写工具须 ∈ 路由表（空路由 fail-open；自由值放行）。
- end_methodology 出口：tool result 带 `activeSkillEnd: true`（独立布尔标记，非 activeSkill 形态——防 loadSkill 重建复活）；反扫遇标记即无 activeSkill。现已泛化为任意 active skill 的通用退场工具（非 methodology 受限 skill 除显式调用外亦在回合末自动归位）。
- 断点恢复：pendingQuestion 三写点落 session meta；重载重发 question_pending；meta 兜底 resolve = 答案 append 进会话历史（可见消息）+ fallback 标记（UI 不翻 running，用户发下一条消息续跑）——不自动复活 run。
