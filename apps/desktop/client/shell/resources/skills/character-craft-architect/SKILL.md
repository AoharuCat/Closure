---
name: character-craft-architect
description: 角色魂骨与白描架构师（单轮叠加层）：内置6大角色设计学派自适应路由（日常微光/命运诅咒/社会伤疤/反差高光/心理手术/经典王道），融合尸检四问、一杯水法则、非理性人性毛边、六大翻车避坑、三层剥洋葱与L1–L5 revealLayer、150字三锚点白描、三态待机微动作、创伤异能同构及主角镜像防撞味。遇人物扁平、颜值套话、异能割裂或配角撞味时主动叠加；C级龙套禁重套。
appliesTo: 6大角色设计学派路由与魂骨建模/S或A核心角色去脸谱化/尸检四问与人性毛边/L1-L5五阶剥洋葱与soulCraft落盘/150字三锚点白描/三态待机微动作/创伤异能同构/主角镜像防撞味与双人对照组（C级龙套禁重套）
allowed-tools: [dispatch_asset_architect, asset_cards_update, growth_curve_update, relationship_graph_update, workbench_write_draft, present_result]
---

# character-craft-architect · 角色核心立体感与白描架构师

> **沟通纪律**：本技能里的方法论术语只作你的内部思考框架；和作者沟通时请用日常白话与具体场景说清楚，不要把内部术语（如“尸检四问”“三骨相”“五阶剥洋葱”“全员向日葵”“主角摄像头化”“非理性人性毛边”“箱书”“甲提乙附”“活棋手”“落盘”“拍板”“总阀门”）原样甩给作者。

> 核心公理：**好看≠讨喜，设定厚≠角色活。先定这本书靠哪种学派“卖角色”，再用具体动作、代价抉择和小毛病与怪癖把人演活。** 本技能为**非方法论单轮叠加层**：可在任意方法论（如 `character-architect`、`desire-emotion-method`、`six-step-method`）或冷启动/连载写章期随时单轮调用，回合结束自动恢复底层方法论与原问答进度，绝不打断原回路。

---

## 一、6 大角色设计学派自适应路由（1 主 + 至多 1 副，单角色可覆盖）

**严禁把“苦大仇深创伤模板”硬套进所有小说！** 按本书真实题材先验与作者确认路由（仅推荐，绝不锁死）：
- **全书基准**：`creative_brief.creative_philosophy.characterDesignSchools`（1 主 + 至多 1 副，冷启动/创作简报环节保存）；
- **单角色覆盖**：`character.designSchoolOverride`（仅异质角色按需覆盖，优先级：`单角色覆盖 > 全书基准`）。

| 学派 ID | 通用学派名（灵感原型参考） | 适合题材（先验推荐） | 核心打法（白话网文版） |
| :--- | :--- | :--- | :--- |
| `daily_bond_charm` | 日常微光·喜剧蓄水派（参考：《蔚蓝档案》） | 日常甜宠、轻喜剧、校园、群像轻松流 | 喜剧循环立人设；1 个极简记忆符号降读者记忆门槛；发刀或交心前必须先攒日常蓄水；主角靠**兜底扛事**赢得信任而非龙傲天光环 |
| `mythic_curse_bond` | 命运愿望·史诗诅咒派（参考：型月 / FGO） | 史诗奇幻、神话/仙侠大格局、非卖感情主线 | 分清“概念功能起手”还是“私人欲望起手”；英雄 = **生前愿望 × 历史诅咒**；把神拉回成会脆弱犯错的“人”；终局给体面的羁绊句号 |
| `structural_wound_dossier` | 社会伤疤·克制侧写派（参考：《明日方舟》） | 权谋、现实/都市群像、冷峻科幻/废土、行业剧 | 角色是**社会结构矛盾长出来的肉身**（拒绝真空贴萌点）；战斗机制/职业绝活与性格创伤同构；用多方冷静侧写留白，让读者自己拼真相 |
| `catharsis_contrast_stage` | 反差落差·个人高光派（参考：米哈游 / 烧鸡） | 强情绪长篇、都市/幻想大男主女主、卖单推高光 | 表里双重外观与反差（同一心理逻辑驱动）；按 L1–L5 节奏滴灌信息防前三章掀光底牌；高光靠**个人绝境豪赌与自我和解**锁死依恋 |
| `toxic_defense_surgery` | 心理防御·暗黑手术派（参考：Limbus Company） | 暗黑悬疑、心理惊悚、残酷求生、反英雄文学 | 角色是**带着有毒防御机制的活人（优点即牢笼）**；初见允许不讨喜、自私、互相刺痛；每卷像手术刀切开防御逼他直面病灶 |
| `classic_dramatic_web` | 经典编剧·王道群像派（参考：Sanderson / Truby / Weiland / 日漫） | 王道热血、升级流、传统长篇、硬派群像 | 桑德森三滑块代偿（主动性/能力/讨喜度压一项拉爆另两项）；**缺陷 Flaw / 永久限制 Handicap / 外部规则 Limitation** 三分；Truby 主题角色网（反派共享创伤选不同解法）；Weiland 正/负/**动态稳态 Flat Arc** |

> 常见混搭：`daily_bond_charm` 主 + `catharsis_contrast_stage` 副（先喜剧蓄水再爆个人高光）；`structural_wound_dossier` 主 + `mythic_curse_bond` 副（冷峻社会群像+史诗宿命）。

---

## 二、主动触发时机与四条严禁误触发边界

### 必须主动调用本 Skill 的时机（不等作者点名）
1. **S/A 核心角色去脸谱化与 `soulCraft` 建骨**：新建或抢救主角、重要搭档、核心对手时，需定学派、跑角色深挖四问、补 `soulCraft`（钩子/小毛病/误信牢笼/永久限制/弧光/招牌高光）并排好 L1–L5 `revealLayer`。
2. **角色初登场白描与动作保鲜**：准备描写重要角色初登场或修稿清零“剑眉星目/绝美/邪魅一笑”等颜值套话，或连载期人物只剩“冷笑/叹气”缺乏三态待机微动作。
3. **超凡能力 / 极端专精与心理创伤同构**：需要把异能、功法、奇技或职业绝活紧密绑定在角色偏执执念上，并立住失控侵蚀边界，杜绝“能力与性格各写各的”。
4. **多配角群像防撞味与消灭工具人**：新卷引入 3 名及以上高戏份配角/情感线对象，需要用风土生人 16 选 1、小人物私心原则、原型错位转职、主角镜像折射矩阵与双人对照组（Foil Pairs）拉开火花。

### 避免误触发的四个边界
1. **C 级龙套与轻量 B 级功能配角禁重套**：严守 S/A/B/C 细节预算——C 级龙套绝不强套三层洋葱或三次剥壳，仅保留一句极简「一杯水」当下小私心防止像递话筒木偶。
2. **轻松日常 / 种田萌宠 / 搞笑吐槽 / 无脑爽推流禁强塞苦大仇深**：严禁往轻松解压题材里硬塞“奴隶烙印、绝症、重度创伤、疯狂失控边界”（此类题材走 `daily_bond_charm` 路由，轻取“记忆符号 + 松弛态微动作 + 小毛病与怪癖 + 喜剧双人对照组”）。
3. **`AuthorLock` 锁定卡与同人原作 Canon 既有设定 100% 尊重不魔改**：作者已锁定或同人原作既定的外貌、性格、出身与能力**严禁覆写篡改**，仅可在未锁定空白处做相容增补。
4. **四象限职责清晰分流，绝不抢触发**：实体起名/改名与隐藏真名语源交 `character-naming`；3000 字单章四步立人设、复调去 AI 味对白润色与让主角保持主动参与体检交 `scene-storycraft-director`；宏观创世资源与危机同源与 S/A 救世大反派 80/20 压测交 `narrative-depth-architect`。

---

## 三、按需参考手册路由表（每次仅调 `skill_resource_read` 读 1–2 份）

**严禁一次全读 3 份参考文件浪费上下文！** 按当前痛点锁定 1–2 份（每份文首均带 `## 速查摘要`）：

| 参考文件（相对路径） | 适用场景 | 内置核心算子 |
| :--- | :--- | :--- |
| `references/three-layer-persona-and-power.md` | 核心角色扁平、假面层次浅、弧光乏力、异能像白捡外挂 | 6 学派人格映射、**角色深挖四问**、三层渐进结构人格（外显钩→社交假面 `socialMask`→创伤内核）、桑德森三滑块与 Flaw/Handicap 二分、Weiland 弧光矩阵（含 Flat Arc 动态稳态）、**五阶段渐进揭露 `revealLayer`（L1–L5）**、三次剥壳弧、创伤即异能同构 |
| `references/visual-prose-and-idles.md` | 初登场空洞颜值套话、AI 味完美人、翻车避坑、需核对原生保存字段 | 150 字三锚点出场白描（非对称服饰磨损 + 解剖学印记 + 反讽私物 `ironicProp`）、**生活小毛病与怪癖**、三态待机微动作库（`idleActions`）、**六大二游翻车避坑清单**、21 项要素 + Wave 新字段（`soulCraft`/`designSchoolOverride`/`revealLayer`）保存总表 |
| `references/mirror-matrix-and-archetype-mashup.md` | 新卷批建阵营配角、工具人/配角都只围着主角转、3+ 配角撞味、群像发闷 | **小人物私心原则**、风土生人 16 选 1 淘汰法、Truby 主题角色网、类型片原型错位转职表（衔接 `dramaticMisalignment`）、5 维主角镜像折射矩阵、双人对照组（Foil Pairs）、遮名辨声四维分化 |

> 常见双文件组合：单人 S 级深雕读 `three-layer-persona-and-power.md` + `visual-prose-and-idles.md`；新卷阵营群像批建读 `mirror-matrix-and-archetype-mashup.md` + `visual-prose-and-idles.md`。**单轮上限严格 ≤ 2 份。**

---

## 四、五步流程执行协议（对接 Closure 原生工具与双态保存）

### Step 1：静默只读探测 + 锁定学派 + 按需挂手册
并行使用系统永久保底的统一只读门面摸底（**严禁调用任何已退役旧读工具**）：
1. `inspect_world({ mode: "writing_rules" })` / `inspect_world({ mode: "bundle" })`：核查题材基调、`creative_brief.creative_philosophy.characterDesignSchools` 与世界规则（先核验是否落入轻松日常边界！）。若全书尚未设定学派，先按题材先验推荐 2–3 个供作者确认（提示在简报/冷启动中写入 `characterDesignSchools`）。
2. `recall_story({ mode: "catalog" })` / `recall_story({ mode: "relationship_graph" })`：确认已有角色档位（S/A/B/C）、`designSchoolOverride`、`AuthorLock` 锁范围与既有关系网。
3. `inspect_plot({ mode: "growth_curve" })`（若改写既有正文则加调 `read_chapters({ mode: "full_text" })`）：核对已有成长弧与 `revealLayer` 进度。
4. 按路由表仅调 `skill_resource_read` 读取 **1–2 份**对应参考手册。

### Step 2：角色深挖四问 + 风土生人 + `soulCraft` 建骨
- **别填百项户籍表，改用「角色深挖四问」撕开活人**：① 他绝不原谅别人、却轻易原谅自己的事？② 他每晚用来哄自己入睡的谎言（Lie）？③ 他极度渴望却羞于启齿的东西？④ 他宁可亲手毁掉一段友情也要守住的秘密？（轻松题材降级为嘴硬心软/丢脸小心思）
- **先风土与工种，再谈性格**：按“区域生态与偏见 → 具体谋生工种 → 原型错位”淘汰单句扁平标签；如涉及超凡能力/核心绝活，按“偏执放大律 + 理智越界侵蚀代价”明确同构链（`abilities.core` + `abilities.cost`）。
- **落位 `soulCraft` 6 字段（严守 S/A 最小必填核）**：
  - `readerHook`（**S/A 必填**）：读者到底为什么爱上/心疼 TA，附专属偏爱或脆弱裂隙；
  - `arcType`（**S/A 必填**）：`'positive' | 'flat_impact' | 'disillusionment' | 'fall' | 'corruption'`；
  - `humanNoise`（**S 级至少与下项二选一必填**）：生活小毛病与怪癖/世俗小怪癖（去 AI 味完美人，比如大英雄买菜计较几毛钱、嘴硬迁怒后偷偷懊恼）；
  - `beliefLieAndCage`（**S 级至少与上项二选一必填**）：核心误信 Lie 与「优点即牢笼」防御机制；
  - `permanentHandicap`（选填）：非自身过错的永久限制（残障/誓言/诅咒/体制/贫困），拉高共情；
  - `signatureMomentAndFinale`（选填）：缺陷-高光紧扣的招牌抉择 + 终局羁绊句号。
- **规划五阶段渐进揭露 `revealLayer`**：严禁前三章倒光底牌！在 `growth_curve.turning_points[]` 标清推进节点：`L1_hook`（首眼钩子）→ `L2_daily`（日常蓄水）→ `L3_vulnerability`（脆弱/专属感）→ `L4_pressure_choice`（重压代价抉择）→ `L5_resonance`（弧光句号/长线回响）。

### Step 3：150 字三锚点白描与三态待机微动作
- **彻底清零抽象颜值形容词**：把出场外貌压缩在三处具体锚点——① 非对称服饰与职业磨损（`appearance.attireAndDemeanor`）；② 精准身体部位印记或感官限制（`appearance.visualSignature`）；③ 唯一反讽性随身私物（`appearance.ironicProp`）。
- **配置三态待机微动作**：为 S/A 角色锁定 `appearance.idleActions`——`relaxed`（松弛独处）、`tenseOrLying`（防御撒谎言行撕裂破绽）、`combatResolve`（战斗/谈判决断起手式）。

### Step 4：小人物私心原则 + 主角镜像折射 + 双人对照组
- **消灭工具人（小人物私心原则）**：哪怕酒保或路人，在当前场次也必须想要点什么（哪怕只是一杯水），天然卡住主角计划而非递话筒 NPC。
- **防配角都只围着主角转**：凡同卷核心配角 ≥ 3 人，按 5 维主角镜像折射矩阵分配互不重叠的切面，并在群像内部成对设计理念互补、日常互怼的双人对照组（Foil Pairs），确保抽掉主角后配角彼此仍有独立恩怨网。

### Step 5：六大翻车避坑质检 + 双态精准保存（零外部独立 YAML）
通过下方质检后，严格按权限保存，**严禁创建或读写任何外部独立 YAML 人物档案**：
- **讨论态（`discussion`）或方案未确认**：绝不强写正式角色卡；暂存 `workbench_write_draft`，通过 `present_result` 呈交作者确认。
- **执行态（`execution`）且作者已确认**：
  - **成块创建/批建多张核心角色卡、核心立体感设定、成长弧与对照组关系网**：必须派发无头专职规划 Agent **`dispatch_asset_architect`** 执行保存，保证上下文纯净与零人设串味；
  - **Leader 仅在单卡微调或小字段修改时**按 `references/visual-prose-and-idles.md` 保存总表直调细粒度工具：
  - `asset_cards_update`：写入 `basics.faction/occupation`、`designSchoolOverride`（仅异质角色按需写）、`soulCraft`（6 字段按需，满足 S/A 最小必填核）、`personality.{surface,socialMask,innerTruth,personaApproach}`、`dramaticMisalignment`、`appearance.{attireAndDemeanor,visualSignature,ironicProp,habitualGesture,idleActions}`、`abilities.{core,cost}`、`voice.{speechStyle,behaviorStyle}`、`background.keyPastEvents`、`desireAndBottomline`（严禁把关系写进卡内旧数组；严禁覆盖 `AuthorLock` 字段）；
  - `growth_curve_update`：将剥壳节点写入 `turning_points[]`，并逐项标注 `revealLayer`（`L1_hook`..`L5_resonance`）；
  - `relationship_graph_update`：用 `add_edge` 写入主角镜像折射边与 Foil 双人对照组边。

---

## 五、六大二游翻车避坑清单 & 定稿质检

### 六大翻车雷区（建卡 / 写前 / 审稿逐条排雷）
1. **罪罚错位洗白**：大罪累累却靠删记忆/卖惨跳过受害者愤怒与对等代价直接入队 → 要么认罪付代价持续赎罪，要么保持人格纯度绝不洗白。
2. **空心智将降智**：顶着“智将/统帅/强敌”标签却做蠢事或问失忆主角要战策 → 靠当下具体抉择与能力同构兑现标签，别靠旁白硬夸。
3. **未蓄水工业糖精**：跳过共患难与 `L2_daily` 蓄水，开局无条件满好感贴脸 → 先攒日常微光或生死托付，再解锁偏爱与称呼改口。
4. **情感契约违约**：开书承诺单推/纯爱/专属感，中途背刺式插入破坏预期的暧昧线 → 开书即锁清情感契约，绝不中途撕毁承诺。
5. **人设割裂（为了反差硬拗 OOC）**：苦大仇深正剧突塞出戏造型，或用“失忆谜语人”掩盖弧光空白 → 反差必须共用同一套底层心理逻辑，重大切换须绑定剧情蜕变。
6. **踩一捧一垫脚石**：为捧新角色强行降智老角色、剥夺其主体性 → 保持老角色底线与智商守恒，用**理念对撞**衬托新角色。

### 交付前五项硬质检
- [ ] **1. 学派一致与最小 `soulCraft` 达标**：已明确全书学派（或 `designSchoolOverride`）；S/A 必填 `readerHook` + `arcType`，S 级另含 `humanNoise` 或 `beliefLieAndCage` 其一，且无“面试式伪缺陷（如太善良/工作狂）”。
- [ ] **2. 外貌零颜值套话 & 三态微动作齐备**：出场 150–200 字由非对称服饰磨损、解剖印记与反讽私物承载；S/A 具 `relaxed`/`tenseOrLying`/`combatResolve` 与初登场假面裂隙。
- [ ] **3. `revealLayer` 节奏 & 能力同构**：`turning_points[]` 已标 L1–L5（防前三章掀光底牌）；超凡能力/核心专精与执念及越界代价咬合。
- [ ] **4. 小毛病与怪癖 & 遮名辨声**：非理性小毛病到位（去 AI 味完美人），删掉“他说/她问”仍能分辨是谁说话；通过六大翻车避坑清单核查。
- [ ] **5. 小人物私心原则 & 关系独立性**：配角抽掉主角后仍有独立小目标与非主角关系边，零配角都只围着主角转、零越界篡改 `AuthorLock` / Canon。

---

## 六、四象限智库分工与跨技能衔接（绝不重复造轮子）

- **起名与隐藏真名**：角色定名、文化语源、过往编号、称谓矩阵与隐藏真名揭晓设计，统一交 `character-naming`（写入 `namingProfile` 与 `masqueradeIdentities`）。
- **单章演出与复调对白**：3000 字单章立人设四步弧光、遮名识人专属隐喻词库深修、让主角保持主动参与与泛用羁绊漏斗体检，统一交 `scene-storycraft-director`。
- **宏观创世与救世大反派**：世界观资源与危机同源设计、S/A 救世型大反派 80/20 方案压测与跨卷拓扑，统一交 `narrative-depth-architect`。
- **班底搭建与欲望情绪**：全书 S/A/B/C 建班底问答与角色自主行动时钟走 `character-architect`；九类欲望轴与双轴情绪蓄压反弹走 `desire-emotion-method`（二者运行期均可随时单轮叠加本技能）。
