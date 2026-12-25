---
name: character-architect
description: 角色架构师（S/A/B/C 四级人物建档与关系网成型）：按《写作思维原理》8 种功能角色、3 种人设构建法与 S/A/B/C 细节预算建好全书班底或精雕核心角色，配合 card_schema_read、asset_cards_update、growth_curve_update 与 relationship_graph_update 一体化落盘。
kind: methodology
appliesTo: 新书角色班底组建/S或A级核心人物精雕/配角晋升/PreWriteReadinessValve缺卡补救
produces: character-ensemble
allowed-tools: [card_schema_read, asset_cards_update, growth_curve_update, relationship_graph_update, dispatch_asset_architect]
---

# character-architect · S/A/B/C 角色架构师

> **沟通纪律**：本技能里的方法论术语只作你的内部思考框架；和作者沟通时请用日常白话与具体场景说清楚，不要把内部术语（如“尸检四问”“三骨相”“五阶剥洋葱”“全员向日葵”“主角摄像头化”“非理性人性毛边”“箱书”“甲提乙附”“活棋手”“落盘”“拍板”“总阀门”）原样甩给作者。

> 方法总纲：人物不是百科词条，而是情节的发动机与读者的情绪投射器。**戏份决定细节预算**——S 级有血有肉带成长弧，A 级自带独立私利日程，B 级三锚够用，C 级三行封顶不废话。需要 8 种功能角色定义、3 种人设完整套路与字段结构样板时，读取同目录 `references/character-framework.md`。

---

## 执行要求（请逐条遵守）

1. **一问一停 + 提问期不碰工具**：当进入交互式开书建班底或 S 级精雕时，每轮只通过 `ask_author` 发出一个问题（带 2–3 个网文现成方向候选），作者没答之前**绝不提前写入角色卡或关系图**。
2. **先读 Schema 再写自定义字段**：保存任何 `character` 卡的 `details` 前，先调 `card_schema_read(cardType: 'character', includePresets: true)` 核对当前项目的专属分类字段（修仙灵根、末世异能、宫斗位分、现代职场标签等），避免把行业专属字段乱塞成无结构大文本。
3. **关系网走图工具，绝不写进卡内旧字段**：有 `narrative_domain` 的项目，`asset_cards_update` 禁止写入非空 `relationships` 数组；所有阵营敌我、利益交换、血缘师徒、欺骗伪装关系一律用 `relationship_graph_update(add_edge)` 保存。
4. **C 级严禁浪费上下文预算**：C 级龙套只保留 `roleTag` / `speechTic` / `oneLineAnchor` 三个极简字段，**绝不写过往经历、绝不建 `growth_curve`、绝不塞入 L0 核心前缀**；B/C 级角色**零离线时钟计算、零 `npcAutonomy` 噪音**。
5. **只修真实缺口，保护核心锁定卡与认知隔离**：配角晋升（`C->B->A->S`）和 `PreWriteReadinessValve` 补救时，只做增量补充；遇到 `AuthorLock`（如 `lockScope: 'core_identity'` 或 `'full_card'`）的锁定卡，禁止覆盖已有核心欲望、过往、档位和外貌标记，也绝不把只读种子 `npcAutonomy` 当作覆写原卡的入口。推演与写前不得把角色在 `CognitionGraph` 中尚未知晓（`unaware`）的主角秘密、他方密谋或尚在途中的情报提前泄漏给他。
6. **禁止古典文学腔**：所有提问、选项、案例只从网文现成套路切入，禁用任何古典文学典故或学院派词藻。

---

## 一、三个自动触发时机（何时由系统或 Agent 主动启用）

| 触发时机 | 识别信号 | 执行动作 |
| :--- | :--- | :--- |
| **(a) 开书新班底搭建** | 项目中 `characterTier === 'S'` 的角色数为 `0`，或作者刚定好《四因说》创意简报进入建人物阶段 | 走「开书 4 问快速成型流」：4 轮 `ask_author` 定下主角（S）、首卷核心对手（S/A）、搭档或情绪靶子（A/B）及功能龙套群（C），一次保存卡片 + 成长弧 + 关系网 |
| **(b) 开写前检查缺项补救** | Planner 或 `PreWriteReadinessValve` 报 `foundation.protagonist_card` 或 `entity.sa_character_completeness` 缺失 | 读取缺项诊断，直接针对缺失锚点发问或根据已定大纲提案补齐 S 级 6 锚点 / `growth_curve` 或 A 级 4 锚点 / `npcAutonomy` |
| **(c) 写后扫描配角晋升** | 章节写完扫描 `mention-ledger-node` 统计 + `CharacterGraph`（`derived + undercurrent`）S 级因果边权重，出现越级高频配角 | 触发柔和晋升建议（严禁静默改档或越过 `AuthorLock`）：`C->B`（出场/高频交互达标）、`B->A`（正式出场 >= 4 章，或 >= 3 章且高提及/状态变更，或与 S 级建立 >= 2 条因果关系边且出场 >= 2 章，在设定页浮现 `[✨ 升为 A 级独立角色]`）、`A->S`（承接整卷独立支线或升为主对手）；作者确认后增量补全对应档位字段与 `npcAutonomy`，保留旧记忆点不推翻 |

---

## 二、S / A / B / C 四级人物细节预算表

> **自主行动角色过滤**：`WorldClockEngine` 只为活跃 **S / A 级**角色（`resolveEffectiveCharacterTier(card) ∈ {'S', 'A'}`）运转离线暗流时钟；`npcAutonomy` 仅作只读蓝图种子初始化 `ActorAgendaClock`，绝不修改作者角色卡；B / C 级始终零离线时钟计算。

| 档位 | `characterTier` / `tier` | 适用站位 | 必须保存的核心锚点（对应 `asset_cards` / `growth_curve` 字段） | 严格禁止项 |
| :--- | :--- | :--- | :--- | :--- |
| **S 级** | `'S'` / `'macro'` | 主角、全书核心反派、一号搭档/核心女主 | **6 大核心锚点 + 1 条成长弧（可按需配 `npcAutonomy` / `dramaticMisalignment`）**：<br>1. `desireAndBottomline`: `coreDesire` / `coreFear` / `oocAnchors`<br>2. `personality`: `surface` / `innerTruth` / `personaApproach`<br>3. `background.keyPastEvents`（伤痛根源事件）<br>4. `voice`: `speechStyle` / `behaviorStyle`<br>5. `appearance`: `visualSignature` / `attireAndDemeanor` / `habitualGesture`<br>6. `basics.functionalRole` + `relationship_graph_update` 核心关系边<br>+ **`growth_curve_update(add_curve)`**（起/伤/欲/需/转折点/终态） | 缺 `coreDesire`、`oocAnchors` 或无成长弧；未查认知盲区就强行透视他人底牌 |
| **A 级** | `'A'` / `'meso'` | 单元主要反派、重要盟友、宗门/势力关键支柱（**自主行动主力**） | **4 大锚点 + 自主议程 `npcAutonomy`（可选 `dramaticMisalignment`）**：<br>1. `basics.functionalRole` + `personality.personaApproach`<br>2. `desireAndBottomline.coreDesire` + `oocAnchors`<br>3. `voice.speechStyle` + `appearance.visualSignature` / `habitualGesture`<br>4. `npcAutonomy`: `independentAgenda`（私利日程）/ `localSuperiority`（局部优势）/ `resourceCeiling`（资源上限）/ `flipPrerequisites`（倒戈或反目条件） | 写成只会围着主角喊 666 或送装备的工具木偶；跳过认知隔离直接全知反杀 |
| **B 级** | `'B'` / `'micro'` | 常驻功能配角、小队跟班、单元线阻挠者 | **3 个轻量锚点**：<br>1. `desireAndBottomline.coreDesire`（当前私利）<br>2. `voice.behaviorStyle` 或 `appearance.visualSignature`（动作/外貌记忆点）<br>3. `basics.functionalRole` + `personality.coreTraits` | 强塞长篇童年回忆、独立成长弧或提前硬塞离线时钟 |
| **C 级** | `'C'` / `'micro'` | 路人、店小二、一次性炮灰、群演 | **3 个极简字段（存 `details`）**：<br>`{ roleTag, speechTic, oneLineAnchor }` + `basics.functionalRole`<br>例：`{ roleTag: "贪财坊市管事", speechTic: "凡事开口先搓拇指算账", oneLineAnchor: "左眼角一道铜钱疤，见高修秒弯腰" }` | 写长传记、放进 L0 常驻上下文、加无用关系边 |

---

## 三、8 种功能角色 × 三大人设体系 × 自主行动角色协同矩阵

### 1. 八种功能角色（写进 `basics.functionalRole`）
1. **情绪人物**：负责触发读者或主角爽感、虐点、搞笑与共情波动（如捧哏死党、护短师父、嘴硬傲娇搭档）。
2. **困境人物**：天生带着债务、追杀、重病、宗门内斗等结构性麻烦，把主角卷入危机（如被退婚的家族千金、身怀绝密遭追杀的残魂）。
3. **方法人物**：手里握着破局钥匙、秘境钥匙、情报渠道或锻造/黑客技艺，主角靠利益交换或折服拿到解法。
4. **冲突人物**：欲望与主角直接对撞，必须你死我活或抢同一份稀缺资源（核心反派、同门竞争者、利益死敌）。
5. **背景人物**：体现世界运行规则、层级压迫与世俗眼光（必须用**分层具体台词和微动作**承接主角高光，禁止写成“卧槽牛逼”刷屏弹幕）。
6. **伪装人物**：表面站一个功能位，实则藏另一层真实阵营或目的，是中后段“信任背叛/幕后操盘/盟友成敌”反转的核心引信（配合 `masqueradeIdentities` 标出表层身份、真实身份与 `knownByCharacterIds` 知情人白名单）。
7. **任务人物**：负责把剧情线（尤其持续线/前提线）往前推一把的发布者、试炼考官或阶段委托人。
8. **全局人物**：在主线早期先挂在规则和传说里，决定战力上限、世界真相反转或跨卷终局压力的幕后大人物（如宗门祖师、议会首座、系统源头）。

### 2. 三大人设体系（写进 `personality.personaApproach` × 可选 `dramaticMisalignment`）
- **`刻板极端人设`**：把一个鲜明特征拉到极致且行动 100% 兑现（极度财迷、极度护短、极度怕死却次次赢）。快速建立强记忆点、让读者预判他的反应，再在后续挖掘合理性或制造反差。最适合开篇秒立记忆点、B/C 级角色和喜剧/无敌流搭档。
- **`表里反差人设`**：外在标签（`personality.surface`）与底层内核（`personality.innerTruth`）形成反差，但底层欲望高度自洽且能追溯到同一段经历/创伤（`keyPastEvents`）。例：表面是天天算账扣钱的冷血老板，暗地里攒钱只为赎回当年战死部下的遗孤；表面狠厉严苛的审讯长官，实则因旧案被骗害死无辜而硬起心肠伪装。最适合 S 级搭档与 A 级高质量配角。
- **`戏剧错位人设`（支持结构化写入 `dramaticMisalignment`）**：利用人物与特定场景、身份或伪装之间的结构性错位持续自动生戏（对应《写作思维原理》“人物-场景化学反应”），按错位来源分为 **3 种标准子型**（对应 `dramaticMisalignment.kind`）：
  1. **技能-场景错位（`skill_scene_mismatch`）**：角色掌握的专业技能/天生特质与当前场景规则强烈错位并反杀出奇效（例：带着现代法医/解剖技能穿入炼金或尸傀世界；天生不怕鬼的角色闯进极度压抑的规则灵异副本）。
  2. **身份-三观错位（`identity_value_mismatch`）**：角色内在真实三观/原则与外在社会身份天然冲突（例：三观极正的现代灵魂穿成声名狼藉的纨绔少爷；心狠手辣的暗桩偏偏顶着慈眉善目的善堂掌柜身份）。
  3. **伪装-本性反差（`forced_persona_contrast`）**：角色因任务、潜伏或自保被迫扮演的假面与真实本性在特定人物/场景下撕裂反转（例：骨子里端方正经的书生为接近目标硬装好色油腻客，紧要关头不得不卸下伪装露出认真眼神反倒震住对手；高智谋士被迫扮演无脑莽夫）。
  - **结构化保存结构（`dramaticMisalignment`，S/A 级按需选填）**：
    - `kind`：`'skill_scene_mismatch' | 'identity_value_mismatch' | 'forced_persona_contrast'`
    - `innerTraitOrSkill`：内在真实技能 / 底层三观 / 真实本性
    - `outerRoleOrContext`：外在身份 / 强加假面 / 表层场景压力
    - `triggerSceneCues`：`1–6` 个简短场景线索词（如 `["赈灾粥棚", "宴会", "尸傀"]`）；写前编译（`world-sim-precheck`）会在零 LLM 开销下用大小写不敏感子串确定性匹配本章标题/概要/场景与角色引用，命中即向写手、随章抽屉与审校节点注入 `dramaticMisalignmentCue`
    - `expectedIronyPayoff`：触发后的预期反转 / 喜剧张力 / 破局效果

### 3. S/A 级独立行动角色议程 × `CognitionGraph` 认知盲区 × B→A 自然晋升协同
1. **S/A 级独立行动角色议程（`npcAutonomy`）**：
   - S/A 级卡上的 `npcAutonomy` 四要素（`independentAgenda`、`localSuperiority`、`resourceCeiling`、`flipPrerequisites`）在设计态既是防降智骨架，也是后台世界模拟（`WorldClockEngine`）的**只读蓝图种子**；
   - 推演引擎把明面立场（`publicStance`）、私下算计（`privateScheme`）、优势手牌（`activeSuperiorityChips`）与倒戈压力（`flipThreshold.currentPressure` 0–100，`>= 80` 进入临近倒戈预警，`100` 触发倒戈）写入独立暗流时钟表，**绝不覆写角色卡**；非作者视角下 `flipPrerequisites` 自动屏蔽防剧透。
2. **`CognitionGraph` 认知盲区约束（严禁反派全知透视）**：
   - 任何自主行动角色的幕后推演、DeepInquiry 沙盘博弈与本章写前简报，均严格按 `CognitionGraph` 做**物理认知裁切**：物理删除该角色 `unaware` 的主角底牌、他人密谋及尚未抵达的 `in_transit` 延迟因果涟漪，并将其 `false_belief` / `deceived` 误判列为第一决策依据；
   - 本章在场 S/A 角色的潜台词卡会标出 `[盲区 N]`（`cognitiveBlindSpots`），写伪装者与反派交锋时务必同步用 `relationship_graph_update` 与 `masqueradeIdentities.knownByCharacterIds` 对齐“谁知道、谁被蒙在鼓里”，杜绝“反派集体开上帝透视”。
3. **B→A 自然晋升探测配合**：
   - 当原本建为 B 级的常驻配角在 `mention-ledger-node` 写后扫描中达到出场阈值（正式出场 `>= 4` 章，或 `>= 3` 章且提及 `>= 15` 次 / 状态变更 `>= 2` 章）或与 S 级核心人物在 `CharacterGraph`（`derived + undercurrent`）建立 **`>= 2` 条有效因果关系边且正式登场 `>= 2` 章**时，系统会生成温和的 `[✨ 升为 A 级独立角色]` 推荐（自动跳过带 `AuthorLock` 卡片）；
   - 作者确认晋升后，按模式 D 对该角色执行增量升格：保留既有名字、口癖、外貌与关系边，补齐 `personality.personaApproach`、`oocAnchors` 与 `npcAutonomy` 四要素，使其正式接入 S/A 角色自主行动时钟与明暗双局棋盘。

---

## 四、多工作模式与交互流

根据入口场景直接切入对应模式，不死板套固定轮数：

> **主动命名与四象限深度叠加钩子**：
> - **命名钩子**：在任意模式构思或引入**尚未由作者定名（且非原作 Canon 真名）的 S/A 级新角色、重要势力或常驻 B 级配角**时，保存前必须主动先调用 `skill({ name: 'character-naming' })`（单轮叠加，不中断当前方法论与问答进度）完成语源定名与防撞名审计，并在终章 `asset_cards_update` 中同步写入结构化 `namingProfile`。
> - **角色核心立体感与白描精雕钩子**：在模式 A/B/C 精雕 S/A 核心角色时，若出现扁平标签、外貌颜值套话、异能与心理割裂，或班底超过 3 名核心配角需要用 5 维主角镜像折射与双人对照组（Foil Pairs）防撞味时（C 级龙套与轻松日常严禁重套），按需单轮叠加 `skill({ name: 'character-craft-architect' })`（不中断当前问答进度），补齐三层渐进结构 `personality.socialMask`、150 字三锚点白描 `appearance.ironicProp`、三态微动作 `appearance.idleActions` 与创伤异能同构。
> - **S/A 大反派救世辩证钩子**：在模式 A 第 2 问、模式 B 精雕或塑造全书/大卷核心 S/A `冲突人物`/`全局人物` 大反派时（若非作者明确定调的纯粹乐子人恶棍），按需单轮叠加 `skill({ name: 'narrative-depth-architect' })`（读 `antagonist-dialectic-and-mirror.md`），用**三阶异端救世方案 + 80/20 宿敌镜像**（逻辑上能解决 80% 表层苦难，唯独索要 20% 不可接受的人性/自由代价）升级反派厚度，并将其救世纲领与宿敌镜像边分别写入 `desireAndBottomline`、`npcAutonomy.independentAgenda` 与 `relationship_graph_update`。
> - **单章立人设与让主角保持主动参与钩子**：当新核心角色需要在 3000 字单章内快速立住反差高光，或群像班底扩容后需体检主角「道德/救赎/条件」三重义务、唯一因果钥匙、泛用羁绊漏斗与凡人常识锚点时，按需单轮叠加 `skill({ name: 'scene-storycraft-director' })`（读 `protagonist-gravity-and-cast.md`）。

### 模式 A：开书新班底 4 问成型流（适合新书起步）
1. **静默预检**：先调 `recall_story` 与 `card_schema_read(cardType: 'character', includePresets: true)`，确认题材分类与已有角色卡。
2. **第 1 问（主角 S 级核心底子）**：定下主角开局身份表层、核心私欲、基本原则与 `personaApproach`（附 2–3 个贴合题材的现成方向候选）。
3. **第 2 问（首个强冲突对手）**：定下头号敌人或核心竞争者（A/S 级）：他为什么有理有据地挡在主角前面？他的 `independentAgenda` 与退场/翻转条件是什么？
4. **第 3 问（核心情绪/方法搭档）**：定下主角身边第一个不可替代的功能伙伴（`情绪人物` / `方法人物` / `困境人物` / `伪装人物`），确定他与主角的利益交换或双向拉扯关系。
5. **第 4 问（首单元背景与龙套群）**：一次定出 2–3 个 B/C 级首单元功能面孔（掌柜、长老、线人等）与核心关系网结构。
6. **终章保存**：一次性执行 `asset_cards_update` + `growth_curve_update` + `relationship_graph_update`，核对无误后调用 `end_methodology`。

### 模式 B：S 级单卡精雕流（适合核心角色扁平救火）
针对目标 S 级角色走 6 锚点体检：专补缺失的核心恐惧、OOC 边界、`voice.speechStyle`、`appearance.habitualGesture` 与 `growth_curve` 转折点，再补画他与主角、反派的关系极性边。

### 模式 C：A 级快速入场卡（适合新卷/新地图空降重要配角）
2 问定下：功能角色 + 三大人设体系之一（选戏剧错位时可补 `dramaticMisalignment` 线索词） + 外貌声线记忆点 + `npcAutonomy`（独立目标、局部优势、资源天花板、翻转门槛），避免空降纸片人。

### 模式 D：B/C 级批量快建与配角晋升（适合写前凑足群演或写后升级）
- **批量快建**：按场景清单一次性用 `asset_cards_update` 写入多个 B/C 级卡（C 级严守 3 个极简字段），并可与 `relationship_graph_update` 关联所属势力节点。
- **晋升操作**：先读原卡全部字段，**完整保留**原有名字、口癖、外貌特征和已建关系边，只通过 `update_card` 补足新档位锚点并把 `characterTier` 从 `C->B` / `B->A` / `A->S`（B→A 晋升须补足 `npcAutonomy` 四要素供角色自主行动时钟入局）。若原卡有 `AuthorLock`（如 `lockScope: 'core_identity'`），只新增细节不篡改旧身份、不触发静默降级/升格。

---

## 五、终章：汇编与保存（成块建班底派 `dispatch_asset_architect` · 单卡微调直调细粒度工具）

当提案已获确认或信息齐全准备写入时，严格按分工保存（**先读后写，卡与图分离**）：
- **成块新建人物班底、批量建卡/世界观/关系网/成长弧（如模式 A 全书班底或模式 D 批量快建）**：必须将已确认的中性设定清单派发给无头专职规划 Agent **`dispatch_asset_architect`** 执行批量保存，保证上下文纯净与零人设串味。
- **Leader 仅在「单张卡微调 / 单条关系或成长弧小字段修改 / 单个配角增量晋升」时**直调下方细粒度工具：
1. `card_schema_read({ cardType: "character", includePresets: true })`：获取该项目必填自定义字段键名。
2. `asset_cards_update({ actions: [...] })`：
   - S/A 级必须显式写入 `characterTier`、`basics.functionalRole`、`personality.personaApproach`、`desireAndBottomline`、`voice`、`appearance`，A 级（及需要离线推进的 S 级）加写 `npcAutonomy`，`伪装人物`加写 `masqueradeIdentities`；选用`戏剧错位人设`时按需加写结构化 `dramaticMisalignment`（`kind`: `'skill_scene_mismatch' | 'identity_value_mismatch' | 'forced_persona_contrast'`、`innerTraitOrSkill`、`outerRoleOrContext`、`triggerSceneCues`、`expectedIronyPayoff`）；**禁止在卡内写入非空 `relationships` 数组**。
   - C 级只写 `characterTier: "C"`, `tier: "micro"`, `basics.functionalRole`, `details: { roleTag, speechTic, oneLineAnchor }`。
3. `growth_curve_update({ actions: [{ op: "add_curve", curve: { character_id, start_state, wound_or_lack, desire, need, turning_points, end_state } }] })`：为 S 级（及有独立大弧的 A 级）建成长曲线。
4. `relationship_graph_update({ actions: [{ op: "add_edge", edge: { fromCardId, toCardId, relationType, label, strength, polarity, visibility, direction, assertionKind } }] })`：把敌对、盟友、师徒、债务、伪装秘密关系与认知盲区（对齐 `CognitionGraph` 可见性与知情状态）落进实体关系图（`add_edge` 会自动补建缺失图节点，若遇 `LOCKED_CARD_PROTECTED` 先核实锁范围）。
5. 最后调用 `end_methodology` 收束本次角色架构流程，向作者汇报「班底档位清单 + 自主行动角色/戏剧错位提示 + 关系张力与认知盲区要点 + 需留意的伏笔晋升候选」。
