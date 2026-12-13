---
id: wave7-sabc-character-tiers
title: "S/A/B/C四级角色预算、活棋手边界与配角晋升规范"
craft_type: character
rating_scope: general
source: closure-wave7-core-theory-2026
summary: "按戏份实行S/A/B/C四级角色建档预算：S级需齐备6锚点+成长弧，A级需4锚点+只读npcAutonomy种子，B级限3轻量锚点，C级仅留roleTag/speechTic/oneLineAnchor三极简字段且禁入L0与离线时钟。规范dramaticMisalignment戏剧错位三子型、CognitionGraph认知盲区物理裁切与B->A写后晋升确认流程。"
tags: [character, SABC分级, 细节预算, 配角晋升, 防OOC, 上下文优化, 活棋手, 戏剧错位, 认知隔离]
---

# S/A/B/C 四级角色细节预算、活棋手边界与配角晋升规范

> 写长篇网文最忌“平均用力”：给出场三行的茶馆掌柜写五百字悲惨童年，把上下文窗口全喂了废料；却给核心反派只留“阴险狡诈”四个字。**戏份决定建档深度，预算锁死记忆密度；只有活跃 S/A 级作为“活棋手”进入后台世界时钟推演，B/C 级零时钟计算、零界面噪音。**

---

## 一、四档建档硬指标对照

| 档位 | `characterTier` | 对应人物地位 | 必填结构锚点（缺一即不达标） | 严禁浪费区 |
| :--- | :--- | :--- | :--- | :--- |
| **S 级** | `S` (`macro`) | 主角、全书终极对手、一号搭档/核心女主（**核心活棋手**） | **6 大核心锚点 + 1 条成长弧 (`growth_curve`)，按需附 `npcAutonomy` / `dramaticMisalignment`**：<br>1. 欲望与底线（`coreDesire` / `coreFear` / `oocAnchors`）<br>2. 表里人设与方法（`surface` / `innerTruth` / `personaApproach`）<br>3. 关键过往创伤事件（`keyPastEvents`）<br>4. 声线与行为习惯（`speechStyle` / `behaviorStyle` / `catchphrases`）<br>5. 外貌与标志性记忆点（`visualSignature` / `attireAndDemeanor` / `habitualGesture`）<br>6. 功能角色定位 + 实体关系图强边 | 缺 `oocAnchors` 导致遇到困境随意双标降智；忽视 `CognitionGraph` 认知盲区 |
| **A 级** | `A` (`meso`) | 单元大反派、势力支柱、强力盟友/竞争者（**活棋手主力**） | **4 大核心锚点 + 自主议程 `npcAutonomy`（可选 `dramaticMisalignment`）**：<br>1. 功能角色 + 人设构建法<br>2. 当前核心私利欲望 + 底线<br>3. 声线/外貌标志点<br>4. `npcAutonomy`（独立离线目标 `independentAgenda`、局部优势 `localSuperiority`、资源上限 `resourceCeiling`、倒戈/翻转门槛 `flipPrerequisites`） | 站在原地等主角来踢馆、离线期间时间静止的工具人；让后台推演直接覆写角色卡 |
| **B 级** | `B` (`micro`) | 单元常驻助手、黑市情报贩、反复碰面的对手下属 | **3 个轻量锚点**：<br>1. 当前切身私欲（贪财/保命/升职）<br>2. 一个标志性小动作或外貌特征<br>3. 一句核心特质 + 功能定位 | 强行编造无关主线的过往创伤、独立成长弧或离线时钟计算 |
| **C 级** | `C` (`micro`) | 路人、门卫、店小二、一章退场炮灰 | **3 个极简字段（`details` 内联）**：<br>- `roleTag`（身份短签）<br>- `speechTic`（一句话口癖）<br>- `oneLineAnchor`（一个动作/外观挂钩点） | **严禁放进 L0 核心记忆前缀**，严禁写长传记和无用关系边 |

---

## 二、配角写后晋升梯（C → B → A → S）与 B→A 探测配合

网文连载中常有“原本随手写的龙套意外讨喜或戏份自然拉长”的情况。写后统计节点（`mention-ledger-node`）与晋升建议（`PromotionRecommendation`）协同执行**增量升级**，严格遵守 `AuthorLock`（锁卡不推荐、绝不静默改写 `characterTier`）：
1. **C → B 晋升**：同一 C 级人物连续或累计出场 **>= 3 章**（或单章高频提及且发生有效交易/状态变化）。保留旧名字、口癖与外形记忆点，补一条当下私欲与稳定行为特征即可。
2. **B → A 晋升（自然晋升探测主力）**：满足下列任一信号即在设定页浮现柔和建议条 **`[✨ 升为 A 级活棋手]`**：
   - 正式出场 **>= 4 章**，或出场 **>= 3 章**且累计粗略提及 **>= 15 次** / 状态变化 **>= 2 章**；
   - **或与 S 级核心人物在 `CharacterGraph`（`derived + undercurrent`）建立 `>= 2` 条有效因果关系边且正式登场 `>= 2` 章**（C 级若建立 `>= 2` 条 S 级因果边且伴随状态变更/高频提及亦触发评估）。
   - **作者点击确认后**方才升为 `'A'` 级并增量补足 `npcAutonomy` 四要素，使其正式作为活棋手入局暗流时钟；先前名字、口癖、外貌与因果边全部无损保留。
3. **A → S 晋升**：跨卷常驻（如出场 `>= 8` 章且高权重）并承接主线关键情绪线或升格为核心对手。补全 6 大锚点与独立 `growth_curve`，若此前已设 `AuthorLock`（如 `lockScope: 'core_identity'`），只扩写新变化，严禁吃书篡改旧设定。

---

## 三、开书与写前质检红线

- **主角开书即齐**：正文动笔前至少有 1 个完整 S 级主角卡（带 `growth_curve`）与 1 个 S/A 级首单元核心对手。
- **关系只进图不塞卡**：敌友、师徒、伪装秘密、债务全写进实体关系图边，不在卡片正文里堆冗长文字总结“他俩曾经如何”。
- **`npcAutonomy` 只读蓝图原则**：S/A 级卡片里的 `npcAutonomy` 只作为 `WorldClockEngine` 运转离线棋步（`ActorAgendaClock`）的只读种子，任何后台推演都写进独立暗流表，**永不反向覆写角色卡正文**（尤防破坏 `AuthorLock`）；倒戈压力 `currentPressure` 达到 `80+` 时触发临近倒戈预警，`100` 触发翻脸。

---

## 四、三大人设体系 × 戏剧错位（`dramaticMisalignment`）× `CognitionGraph` 认知盲区

### 1. 三大人设体系（`personality.personaApproach`）
- **`刻板极端人设`**：单特征拉到极致并 100% 行动兑现，开篇秒抓记忆点（后续可按需挖出合理性或反差，不能只停留在浅层脸谱）。
- **`表里反差人设`**：`surface`（外在表层）与 `innerTruth`（内在真实）相反，但由同一过往创伤与核心私欲统一驱动，反转有骨血不割裂。
- **`戏剧错位人设`（结构化字段 `dramaticMisalignment`）**：利用人物内在特质/技能与外在场景/身份/假面之间的错位催化天然戏剧反应，分为三类枚举（`kind`）：
  1. **`skill_scene_mismatch`（技能-场景错位）**：专业技能/特殊体质与当下场景强反差（例：现代解剖知识遇炼金尸傀、天生不怕鬼遇灵异压抑场）；
  2. **`identity_value_mismatch`（身份-三观错位）**：真实三观/原则与外在社会地位冲撞（例：三观极正者穿成纨绔子弟）；
  3. **`forced_persona_contrast`（伪装-本性反差）**：被迫扮演的假面与真实本性在触发条件下撕裂反转（例：端方正经人为任务装好色油腻客，紧要关头不得不显露真面反杀）。
  - 落盘字段：`kind`、`innerTraitOrSkill`（内里特质/技能）、`outerRoleOrContext`（外在身份/场景/假面）、`triggerSceneCues`（1–6 个场景线索词）、`expectedIronyPayoff`（预期反讽/反转收益）。写前编译（`world-sim-precheck`）与审校节点（`multi-review-node`）确定性匹配 `triggerSceneCues`，命中即自动注入 `dramaticMisalignmentCue`。

### 2. `CognitionGraph` 认知盲区约束（严禁反派全知透视）
- **物理裁切硬门禁**：每次运行 `WorldClockEngine` 活棋手推演或 `DeepInquiry` 世界沙盘棋手 Sister 前，系统调用 `CognitionGraph` 物理删除该角色处于 `unaware` 的主角秘密、他方密谋及尚未抵达目标节点的 `in_transit` 因果涟漪，并将其 `false_belief` / `deceived` 误判列为第一决策依据。
- **防“读心”与防“瞬间传信”**：反派只能基于自己已知情报做最优计算；写作页随章抽屉与写前潜台词卡会标出 `[盲区 N]`（`cognitiveBlindSpots`），配合地图扩散延迟，彻底杜绝“刚在边城暗算完、下一章万里外宗主当场知情震怒”的全知失真。
