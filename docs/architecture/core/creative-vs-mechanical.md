# 创造性目标禁纯代码外推（范式判据）

> ADR-3 核心不变式：**凡需「理解意义」的归 LLM agent；纯代码只做「不理解意义」的事**（KB/检索/统计 stylometry/确定性计算）。创造性目标（质量/策略/方向本身）不得由纯代码从物化状态拷贝或按情节位置机械外推。
> 关联 0.5.0 创作主循环硬契约：[creation-loop-and-tools-contract.md](../agent/creation-loop-and-tools-contract.md)。

```ts
// ❌ 把情绪目标质量从状态标签拷贝 / 按情节位置机械映射
const quality = compileFromStateLabel(stateLabel);
const quality = scenePosition === 'climax' ? 'high' : 'medium';
// ✅ 目标"质量/策略/方向"由 LLM 生成或人 authored，喂 Writer slot；
//    纯代码只做它周围的机械数学（衰减/插值/状态追踪）
const target = await llm.generateEmotionTarget({ setpoint, peak, tau, narrativeContext });
const trajectory = decayTrajectory(setpoint, peak, tau, t);
```

两种合法归宿：**人 authored**（UI 事件 codify 成 schema，纯代码编译 per-scene 约束）/ **LLM 生成**（Director per-scene 产指令喂 Writer slot）。纯代码只做状态追踪 + 禁制 + 确定性传播。

## 允许纯代码的边界（机械数学/状态追踪，非目标本身）

- 机械插值/衰减数学（`setpoint+(peak-setpoint)·e^{-t/τ}`）；CognitionGraph 状态追踪与纯函数投影；五轴事件溯源 reduce（patch 叠加确定性）。
- perspective gap **检测**（三视角结构比较报方向，`detectPerspectiveGap`）——**叙事工具命名**（伏笔/反讽/悬念/误导）+ Promise 登记归 LLM（dramatic_irony 与 suspense 纯结构重叠，纯代码不可区分，只报分歧方向不命名）。
- Promise ledger 派生（`derivePromiseStage`/`resolvePromiseFulfillment`）/ projector / 迁移 / `beats`+`arrangements` 合流去重 / 授权落盘 = 纯代码；**涌现登记**（读 gap + 正文判 Promise + 命名工具，并在 E4 兑现时同步关联 `occurrences`）= LLM。双落盘范式：emergence 自动落盘（实际轨涌现）/ 人 authoring 走 PatchReview。
- BeliefStatus 投影 + cognition snapshot（自由 JSON → typed 视图，path key→status 结构映射，subjectCap 12）= 纯代码投影；**「是否真表现知情」（KNOWLEDGE_VIOLATION）/「后文是否写成不知情」（FORGOTTEN_REVEAL）= L2 Reader-Audit**。不可靠叙述者 = fact 级主观误导（InfoReleaseMap `subjective_mislead` + 认知轴分层覆盖，非独立机制）。
- InfoRelease/Emotion **三段不混**：Director 产 `ManipulationDirective`/情绪目标（leader 侧子 agent，`runAgentWithExplicitSystem`，不进 CONTRACTS[]）= LLM 语义；brief-compiler mode→字段结构映射 + nonEmpty merge（leader 非空优先）/ bounded action 投影 = 纯代码；**forbiddenMoves 违规裁判 = L2 LLM**（「正文是否泄露禁信息」= 读者感知语义，字符串命中假信心门；L1 合法 = POS-gram/cliché 密度等**统计计数**）。落盘权限遵循五态模型单一真源：`execution`（已获本轮工作台授权）与 `auto` 对等授权落盘，`suggest` 走 `field_patch` 人审，`readonly`/`discussion` 禁直写。
- EmotionArc：**语义情绪词一等**（`emotion`/`emotionEnd` LLM 产），VAD 三轴降为**可选投影**（VAD 非情绪真相——丢语义/语境依赖/不符作者心智；缺失降级语义趋势比对）。verify-loop 的 setpoint 衰减 + topology 节奏 + DTW 形状距离 + plateau 检测 = 纯代码数学（`emotion-verify.ts`），VAD 缺失 → degraded 不推语义方向。章级 emotionTarget 独立产非机械 rollup（rollup 选「代表情绪」= 暗藏语义判断）。
- Reader-Audit 情绪维双层：`Emotion.unlanded`（目标情绪是否真落地 draftText）= L2；`pacing-breath`（连续高强度 pacingRole 计数，封闭词表 + unknown 保守不计）= 纯代码 hint，是否真致麻木归 L2。
- Cross-arc 完整性维：L1 纯代码候选汇编（5 类 collect*：枚举/计数/派生，**不做「挣得度」伪量化评分**——假信心门）+ L2 语义挣得裁判。反馈经 `completeness_verify_result` artifact 透传 Director 作参考，非实写重规划。L2 parse 失败 → findings=[] + degraded=true，永不假 pass。
- 选区锚点构造 = 纯代码（IPC 层 `buildSelectionAnchor`：quote/prefix/suffix/rangeHint 四件全机械零语义）；revision-optimizer LLM 只编译意图，输出契约不含 scope。**通用判据**：凡「LLM 产某字段但所需输入信息（draft body/编辑器坐标/既有数据）LLM 拿不到」→ 该字段必归纯代码构造。
- 设定覆盖缺口检测 = 纯代码 id 存在性比对（`dangling_ref`/`scene_no_refs`）；「设定够不够用/缺哪个该补」= LLM 对话。单源双消费（leader 注入段与就绪门共用同一纯函数）。
- 正文→设定反哺（story-sync）三段：提取 = LLM（track-conflation：状态变化归五轴）；机械门 = 纯代码（白名单/merge-only/版本锁/cap/per-field 再校验）；语义采信 = 人审（`suggest` 档）/ 授权落盘（`execution` 与 `auto` 对等授权）。「状态 vs 结构性」是语义判断，无机械断言可实现，防线 = prompt 契约测试 + 机械门 + belt。
- 关系图遍历召回臂 = 纯代码（`query_relations` BFS 沿 `closure_relation` 图召回「结构关联但语义不相似」条目——这类条目只有结构召回臂能产出，语义检索会淹没它；同时写前由 `loadChainProjectInput` 注入 `relationship_graph` → `compileSettingContext` / `character_graph_edges`）；「该不该用」归 retrieval LLM。
- 弧生命周期三段：弧闭合节拍 = 写手侧链上 LLM（创作意图在写作那一刻的写手视角，结构数据机械反推判不了）；关口/停滞/span 判定 = 纯代码（集合查询/计数）；弧审（挣得裁判 + 三档分类 + 通读摘要）= `macro-prose-reader-judge`（L2–L4 宏审引擎 LLM）。存储分家：beats 住 creative field（重跑不复现）；弧审产物住 DERIVED 表（可 drop 重建）。契约文件 `contracts/arc-registry.ts` 头注释。
- 两级摘要：**章级 = 纯代码汇编**（六字段 over 既有结构化数据，每章都跑必须便宜）；**卷/弧级 = LLM 通读正文撰写 + 宽松预算**（机械折叠跨几十章丢细节找不出盲区）。章摘要可作弧 agent 的导航地图，弧摘要语义内容由通读产出。

## 0.5.0 写前规划环、裁决与审校抢救的机械 vs 语义红线（已落地：2026-11-24）

1. **规划环诚实门禁（禁止纯代码伪造场景绕阀）**：
   - 纯代码 `brief-compiler` 仅负责确定性机械装配（按 `readContext.pov` / `povCharacterIds` / 主角卡回填 `pov`，合并消费 `beats`+`arrangements` 产 `promiseTasks`，编译已持久化分场约束）。
   - **严禁纯代码合成内存瞬态伪场 `auto-ep-scene-*` 暗中绕过 `PreWriteReadinessValve`**（写完即弃且污染下游时间窗/伏笔/Atlas 绑定）。
   - 当 `brief-reviewer` 指出确定性编译器无法自愈的结构硬伤（缺分场、大纲红线冲突等）且 Pass 2 结构指纹无变化时，**纯代码必须立即停损早退**，直出结构化缺口清单交回 Leader（LLM）先调 `scene_graph_update` / 修大纲再写章，严禁空转重试消耗轮次。
2. **裁决者零工具单轮纯文本裁决**：
   - `adjudicator-agent` 的职责是对既有规划/审核证据做语义裁决，严格限定为**零工具、单轮纯文本裁决**，**严禁列入 `M2_SPECIALIST_LOOP_ROLES`**（防止自由工具循环膨胀为数十步失控调用）。
3. **只读子代理统一收敛机制（机械护栏托底语义总结）**：
   - 所有只读子代理统一经 `childAndBgRuntime` 注入三件套机械收敛护栏：`N-2`/`N-1` 收敛提示 + 末轮剥离工具强制纯文本总结 + 超限按已获真实工具返回组装实证兜底，防止无限探索撞步数上限。
4. **审校抢救（`auditRescue`）去硬编码套话**：
   - 纯代码仅做合规红线扫描与良性语境白名单过滤（如 `isBenignBreathContext` 下沉后端 `auditRescue.ts`），**严禁在后端保留硬编码言情套话替换模板冒充重写**；合规语义转译归 LLM 或作者手改。

## Pattern: 候选行约束式 LLM 缝——语义判断产位置/ID 时禁幻觉

LLM 判语义（如「裸 txt 章界在哪」）但自由输出位置/ID 会幻觉——**约束式输出**：纯代码先抽候选集（`extractHeadingCandidates`），LLM 只能在候选内选择/拒绝，集外 = 整体拒收不部分采纳。配两道纪律：**输入预算**（候选 >300 直接挂 low 走人工，零静默截断——截断即隐性丢候选）；**never-throws**（LLM 失败 → 挂 low-confidence 不硬给）。语义判断权给 LLM、位置记账权留纯代码。先例：materialIngest.ts `runLlmChapterFallback`。

## Pattern: 生成式改写缝截断判定用 finishReason 权威停因

生成式保义改写（输出与输入同量级）的截断判定：seam 透传 provider `finishReason`——`'length'` → 截断降级；非 length → 通过；缺失（旧 mock）→ 回退字符比。字符比双向失准（合法浓缩误杀 / 真截断恰留 >70% 放行）。配套：生成式改写的 `maxTokens` 按**输出量**独立定（中文 ~1.5-2 字/token + 余量），不 mirror 小 JSON 缝的预算。先例：materialIngest.ts `polishSubtitleText`。

## Pattern: LLM 自报置信 = 排序信号非门禁

置信小数禁设数字阈值自动批准（绝对值跨模型漂移，假信心门）；语义判断质量无机械反馈 → 全量人过，置信只驱动**人审队列排序**（低置信排前）。UI 展示三档 chip（低/中/高，分界由语料人工校准），tooltip 藏原值；纯代码测量值（embedding 相似度）不受此限，保留原值——区分「自评」与「测量」。

## Pattern: 显式命令路由 ≠ 关键词语义检测

用户字面命令短语表匹配（「刷新查证推荐」族等）= 合法机械路由——匹配对象是**用户对系统的指令**（意图直述，非推断）；对**创作材料内容**做词面→语义域推断（「押给柜上」匹配「当铺」）= 两轮否决红线。判别法：匹配的是指令还是内容。

## Pattern: 约束式缝的候选集必须分批

候选集大小随语料伸缩（实体数百、裁决对 O(n²)），无界单发 → 合法大书 `finishReason='length'` → 重试 → 整 job failed（缝的形状错了，非坏输入）。分批（每批独立预算门/重试/记账；批大小按「单行输出 token × 批数 < maxTokens × 0.6」定）。溢出计数入 stats（静默丢 = 假信心门家族）；批失败语义随缝（分类批失败=该批挂起可续非全 job 挂）。

## Don't: 召回/词表硬编码题材词汇

召回关键词表写成单一题材词（仙侠/武侠）→ 其他题材书在关键词通道近零分，系统性产出空瘦 canon。召回通道**实体名驱动为主**（材料自身实体命中 ×2）+ 通用中性标记词为辅（「规则/约定/禁令/等级/制度」级 ×1）；题材先验只来自用户输入或材料内证据，不进代码常量。
