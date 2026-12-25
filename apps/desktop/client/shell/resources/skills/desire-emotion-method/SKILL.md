---
name: desire-emotion-method
description: 角色欲望与情绪旅程（九类欲望轴 × 双轴情绪振荡蓄压反弹 × 弧线转折）：一问一停把工具人写活，配合 S/A/B/C 分级预算与 3 种人设法，落盘 asset_cards_update 与 growth_curve_update。
kind: methodology
appliesTo: 角色设计/角色扁平诊断/弧规划/欲望驱动缺失
produces: character-design
allowed-tools: [asset_cards_update, growth_curve_update]
---

# 角色欲望与情绪旅程（九类欲望轴 × 双轴压缩反弹规律）

> **沟通纪律**：本技能里的方法论术语只作你的内部思考框架；和作者沟通时请用日常白话与具体场景说清楚，不要把内部术语（如“尸检四问”“三骨相”“五阶剥洋葱”“全员向日葵”“主角摄像头化”“非理性人性毛边”“箱书”“甲提乙附”“活棋手”“落盘”“拍板”“总阀门”）原样甩给作者。

> 核心心法：角色扁平通常只有两个病因——**① 想要的东西太虚太大（没有具象私欲和底线）**，或者 **② 情绪只有平铺直叙一条线，不懂先抑后扬的“压缩-反弹”势能**。完整九类欲望轴、双轴情绪震荡模型、S/A/B/C 分流与四重结算法则，见同目录 `references/principles-excerpt.md`。

---

## 基本执行原则

1. **一问一停**：每轮只抛一个问题，全部经 ask_author 工具发出；作者未确认前禁止脑补往下写。
2. **提问期不碰工具**：欲望底线、人设反差和成长弧转折还没问完前，禁止调任何写入/修改工具。
3. **追问不超过两轮 & 拒收套话**：作者答“就想变强/为了正义/看作者心情”时，用「两三个真方向，别同义换皮」的具象私欲冲突追问；**已答内容自动带入**后续问题，禁止重复发问。
4. **候选策略：给作者的候选沿具体私利、痛点与人设反差走**，不给圣母套话。
5. **只给 S/A 核心建完整弧线**：如发现诊断对象只是 B/C 级龙套或需要建全书关系网，可建议作者用极简 3 锚点收尾，或直接调用 `skill({ name: "character-architect" })` 平滑切换至 `character-architect` 一体化建班底（换用其他 skill 无需先调 `end_methodology`；中途临时调用调研/自定义单轮 skill 结束后也会自动回到本方法论）。
6. **禁止古典文学腔**：只讲网文人设爽点、私欲纠缠与读者的情绪代入，禁用任何古典文学作品或学究名词。

---

## 一、三根主梁（欲望驱动 + 双轴情绪 + 分级预算）

### 1. 九类欲望轴（落进 `desireAndBottomline`）
角色做任何事必须出自真私欲，按九类欲望轴锁定主轴与辅轴：
1. **生存与安全底线**（活命、脱困、护住命根子）
2. **财富与稀缺资源占有**（灵石、矿脉、版权、家业）
3. **阶层跃迁与权威掌控**（话语权、宗门地位、摆脱炮灰宿命）
4. **雪耻复仇与因果讨债**（退婚打脸、灭门算账、连本带利讨回）
5. **尊严认同与偏爱渴求**（证明不是废物、争夺唯一信任与偏爱）
6. **真相执念与秘密掌控**（查清身世惨案、握住上位者常见问题）
7. **护短守护与羁绊维系**（死保妹妹/残魂师父/手下班底）
8. **突破极限与登顶成就**（突破禁锢境界、刷新全服唯一纪录）
9. **摆烂自由与反被绑定**（只想摸鱼躺平却屡屡被推上风口浪尖）

### 2. 双轴情绪振荡规律（拒绝平推一条线）
不能只把情绪想成“越来越高”，必须用**情绪张力强弱 × 正负愉悦掌控效价**双轴排节拍：
- **下行蓄压段（负效价 + 高张力）**：反派步步紧逼、规则封锁、众人踩低、退路被掐断——但**必须藏进一丝微弱希望火光或暗留筹码**（绝不能纯虐无望把读者劝退）。
- **上行反弹段（正效价 + 高爆发）**：压到极致后突然亮牌反杀，从**四重结算可选工具箱**（实质收获落袋 / 内心压抑翻盘 / 有真实利益牵连的分层反应 / 按需承接的新钩子）中**精选最对味的 1–2 项**写透（**严禁机械四选全满或硬塞僵硬钩子**，同等尊重惨胜、余味留白与 `freeform_override`），切忌前面只轻飘飘憋了半句就急着打脸收工。
- **错峰调息段（低张力）**：大高潮结束后给半章清点战利品、修整关系日常，把张力降下来，下一轮蓄势才有弹性。

### 3. S / A / B / C 档位动作边界
- **S 级核心（主角/大反派/一号搭档）**：必须补齐 6 大核心锚点（含 `desireAndBottomline`、`personaApproach`、过往创伤、声音动作、外貌记忆点 `appearance`）+ 完整 `growth_curve`（起/伤/欲/需/转折/终态）+ 分段演进 `evolutionStages`；作为自主行动角色接入 `WorldClockEngine` 时，也可附带只读 `npcAutonomy` 种子与 `dramaticMisalignment`。
- **A 级重要配角/单元对手（自主行动主力）**：补齐 4 锚点 + 独立私利议程 `npcAutonomy`（`independentAgenda` / `localSuperiority` / `resourceCeiling` / `flipPrerequisites`），无需强配全书大成长弧。
- **B/C 级**：停手极简建档（B 级 3 锚点，C 级 `{ roleTag, speechTic, oneLineAnchor }`），不浪费正文篇幅强加煽情回忆，也**不启动离线时钟计算**。

### 4. 三大人设体系 × 戏剧错位（`dramaticMisalignment`）× 认知盲区与晋升配合
1. **三大人设体系与欲望情绪联动**：
   - **`刻板极端人设`**：单一执念推到极致且行动 100% 兑现，靠高频一致性制造笑点或压迫感，再在关键节点深挖其合理底色。
   - **`表里反差人设`**：用 `surface` 表层伪装误导他人预期，在情绪蓄压到顶点或底线遭触碰时撕开同一伤口支撑的 `innerTruth`，完成情绪大反弹。
   - **`戏剧错位人设`（可选结构化 `dramaticMisalignment`）**：利用人物与场景/身份/伪装的天然错位制造持续张力，对应三类子型（`kind`）：
     - **`skill_scene_mismatch`（技能-场景错位）**：专业技能或奇特天赋恰恰撞进最能大放异彩或产生荒诞反差的场景；
     - **`identity_value_mismatch`（身份-三观错位）**：人物内在真实三观与他占着的外在位置天然对抗；
     - **`forced_persona_contrast`（伪装-本性反差）**：为自保/任务被迫戴上假面，遇特定线索被迫破功显露真性情。
     写入 `dramaticMisalignment`（`kind`, `innerTraitOrSkill`, `outerRoleOrContext`, `triggerSceneCues` 1–6 词, `expectedIronyPayoff`）后，写前简报会在匹配场景自动亮出戏剧错位提醒。
2. **角色自主行动 `npcAutonomy` × `CognitionGraph` 认知盲区约束**：
   - S/A 级角色在 `npcAutonomy` 里写清的独立算计与优势筹码，是其在场交锋与幕后暗流推进的只读蓝图种子（严禁覆写原卡，带 `AuthorLock` 卡片受保护；倒戈压力 `>= 80` 触发临近倒戈预警）；
   - 所有角色判断与情绪反转严格受限于 **`CognitionGraph` 认知盲区**：物理裁切其 `unaware` 的主角底牌、他人密谋与在途延迟情报，把 `false_belief` / `deceived` 误判直接当成情绪拉扯与误会翻转的燃料，**严禁反派隔空全知读心**。
3. **B→A 自然晋升探测配合**：
   - 写后 `mention-ledger-node` 会综合出场章数、提及/状态变化与 `CharacterGraph`（`derived + undercurrent`）S 级因果边权重（如 `sTierCausalEdgeCount >= 2 && presentChapters >= 2`）探测 B→A 候选（跳过 `AuthorLock` 卡）；经作者点击确认 `[✨ 升为 A 级独立角色]` 后，再走本方法论**增量补齐** `coreDesire`、`oocAnchors` 与 `npcAutonomy` 四要素，完整保留原姓名、口癖与标志性特征。

---

## 二、提问流水线（一次一问，4 步成型）

1. **前置核查**：确认该角色在故事里占哪个功能位（情绪/困境/方法/冲突/背景/伪装/任务/全局）以及属于 S 级还是 A 级；若是旧卡诊断，先读清已有设定、是否带 `AuthorLock` 及在 `CognitionGraph` 的认知盲区，避免推翻记忆点或让角色全知穿帮。
2. **第一问（九类欲望轴 + `oocAnchors` 底线边界 + 自主行动角色私利）**：用最世俗直白的话问出“他最想要什么具体东西？为了这个欲望敢豁出什么、又死活不肯越过哪条边界？（若是 S/A 对手或盟友，主角不在场时他自己最紧迫在盘算哪一件事、`npcAutonomy` 筹码与倒戈底线是什么？）”。
3. **第二问（三大人设体系 + `dramaticMisalignment` + 外貌声音钩）**：在**`刻板极端人设` / `表里反差人设` / `戏剧错位人设`**中选定一条（带 2–3 个网文反差方向；若选`戏剧错位人设`，顺势明确属于**技能-场景错位 / 身份-三观错位 / 伪装-本性反差**哪一类，以及哪 1–6 个场景触发线索词会引爆反转效果），并敲定一句最抓人的外貌/习惯动作记忆点（`appearance` + `voice`）。
   - **角色核心立体感与白描深度叠加钩子（仅 S/A 核心角色按需触发）**：当发现角色表里反差浮于表面、外貌落入颜值套话、超凡能力与心理创伤脱节，或需要补齐三层渐进结构假面（`personality.socialMask`）、150 字三锚点白描（`appearance.ironicProp`）、三态待机微动作（`appearance.idleActions`）与三次剥壳蜕变弧时，可按需单轮叠加 `skill({ name: "character-craft-architect" })`（回合末自动回到本方法论，不中断问答；轻松日常与 C 级龙套严禁重套）。
4. **第三问（情绪起落曲线 + `growth_curve` 转折节拍）**：如果角色进场，他要先吃什么憋屈/被谁踩进泥里蓄压（`start_state` + `wound_or_lack`），经历哪几道把人逼疯的十字路口（`turning_points`），最后反扑成什么样子（`end_state`）或如何从四重结算工具箱精选 1–2 项立住余味与爽感？
   - **高阶价值十字路口（非纯轻松爽推流可选）**：除世俗利益受挫外，支持在 `turning_points` 引入**「被反派 80% 合理救世方案动摇 → 信念崩塌 → 直面拷问并重构立场」**的深层弧光（如“接受无痛乌托邦 vs 带着裂痕清醒活下去”）；编排决战前的**高潮前日常铺垫与具体微物/称谓引爆**时按需单轮叠加 `skill({ name: "scene-storycraft-director" })`（读 `polyphonic-dialogue-and-climax.md`），打磨反派 80/20 辩证方案或思想实验内生隐喻时按需单轮叠加 `skill({ name: "narrative-depth-architect" })`（读 `antagonist-dialectic-and-mirror.md` / `philosophical-crucible-metaphors.md`）。

---

## 三、终章：汇编与保存

所有答案收敛且与既有大纲冲突/爽点互证无误后，按创建或修补分流写入：
1. **新建或修订角色卡（`asset_cards_update`）**：
   - 新角色用 `add_card` 写入完整 `characterTier`、`basics.functionalRole`、`personality`（含 `surface`/`innerTruth`/`personaApproach`）、`desireAndBottomline`（含 `coreDesire`/`coreFear`/`oocAnchors`）、`voice`、`appearance`，A 级（及有幕后议程的 S 级）附带只读蓝图 `npcAutonomy`，选了戏剧错位时附带 `dramaticMisalignment`（`kind` / `innerTraitOrSkill` / `outerRoleOrContext` / `triggerSceneCues` / `expectedIronyPayoff`）；
   - 已有角色（或确认 B→A 晋升的配角）用 `update_card` 只增量补全缺失的欲望、底线、`npcAutonomy` 或 `evolutionStages`，**保留原有姓名、口癖与标志性特征**，严禁突破 `AuthorLock`。
2. **保存角色弧线（`growth_curve_update`）**：
   - 使用 `add_curve`（或已有弧线增量更新）明确写进 `start_state`、`wound_or_lack`、`desire`、`need`、`turning_points`（对应双轴情绪蓄压与爆发转折）与 `end_state`。
3. **调用 `end_methodology`** 退出角色欲望与情绪方法论模式；如需同步把新卡连进关系网，在退出后配合 `relationship_graph_update` 补画阵营与仇恨/利益边。
