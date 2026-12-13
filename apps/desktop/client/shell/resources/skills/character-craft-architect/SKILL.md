---
name: character-craft-architect
description: 角色魂骨与白描架构师（单轮叠加层）：专攻S/A核心角色去脸谱化——风土生人16选1与原型错位转职、三层剥洋葱人格与三次剥壳弧、150字三锚点白描、三态待机微动作、创伤异能同构及主角镜像防撞味。遇人物扁平、颜值套话、异能割裂或配角撞味时主动叠加；C级龙套与轻松日常禁重套。
appliesTo: S或A核心角色去脸谱化/三层剥洋葱人格与三次剥壳弧/150字三锚点白描去颜值套话/三态待机微动作/创伤异能同构/主角镜像防撞味与双人对照组（C级龙套与轻松日常禁重套）
allowed-tools: [asset_cards_update, growth_curve_update, relationship_graph_update, workbench_write_draft, present_result]
---

# character-craft-architect · 角色魂骨与白描架构师

> 核心公理：**先有水土长出来的活人，再有推着大纲走的戏。** 用“风土生人 + 原型错位”破除大纲工具人症，用“外显钩 → 社交假面 → 创伤内核”三层剥洋葱立住角色纵深，用“非对称服饰 + 解剖学印记 + 反讽私物”150 字三锚点白描与三态待机微动作消灭颜值套话，再用创伤异能同构与主角镜像折射防多配角撞味。本技能为**非方法论单轮叠加层**：可在任意方法论（如 `character-architect`、`desire-emotion-method`、`six-step-method`）或冷启动/连载写章期随时单轮调用，回合结束自动恢复底层方法论与原问答进度，绝不打断原回路。

---

## 一、主动触发时机与四条严禁误触发红线

### 必须主动调用本 Skill 的时机（不等作者点名）
1. **S/A 核心角色去脸谱化精雕**：新建或抢救主角、重要搭档、核心对手时，发现人设停在“高冷剑修/温柔医女/霸道总裁”等单一扁平标签，需要升格为三层剥洋葱与三次剥壳弧。
2. **角色初登场白描与动作保鲜**：准备描写重要角色初登场或修稿清零“剑眉星目/绝美/邪魅一笑”等颜值套话，或连载期人物只剩“冷笑/叹气”缺乏三态待机微动作。
3. **超凡能力 / 极端专精与心理创伤同构**：需要把异能、功法、奇技或职业绝活焊死在角色偏执执念上，并立住失控侵蚀红线，杜绝“能力与性格各写各的”。
4. **多配角群像防撞味与阵营批建**：新卷引入 3 名及以上高戏份配角/情感线对象，需要用风土生人 16 选 1、原型错位转职、主角镜像折射矩阵与双人对照组（Foil Pairs）拉开差异化火花。

### 严禁误触发的四条硬红线（宁缺毋滥）
1. **C 级龙套与轻量 B 级功能配角禁重套**：严守 S/A/B/C 细节预算——绝不给店小二、一次性炮灰或轻量过场配角强套三层洋葱、三次剥壳或解剖伤痕（仅用于 S/A 级及重点常驻 B 级）。
2. **轻松日常 / 种田萌宠 / 搞笑吐槽 / 无脑爽推流禁强塞苦大仇深**：严禁往轻松解压题材里硬塞“奴隶编号烙印、慢性绝症、重度创伤、疯狂失控红线”破坏基调（此类题材至多轻取“非对称服饰小细节 + 松弛态微动作 + 喜剧双人对照组”）。
3. **`AuthorLock` 锁定卡与同人原作 Canon 既有设定 100% 尊重不魔改**：作者已锁定或同人原作既定的外貌、性格、出身与能力**严禁覆写篡改**，仅可在未锁定空白处做相容增补。
4. **四象限职责清晰分流，绝不抢触发**：实体起名/改名与隐藏真名语源交 `character-naming`；3000 字单章四步立人设、复调去 AI 味对白润色与主角去摄像头化体检交 `scene-storycraft-director`；宏观创世同源悖论与 S/A 救世大反派 80/20 压测交 `narrative-depth-architect`。

---

## 二、按需参考手册路由表（每次仅调 `skill_resource_read` 读 1–2 份）

**严禁一次全读 3 份参考文件浪费上下文！** 按当前痛点锁定 1–2 份（每份文首均带 `## 速查摘要`）：

| 参考文件（相对路径） | 适用场景 | 内置核心算子 |
| :--- | :--- | :--- |
| `references/three-layer-persona-and-power.md` | 核心角色扁平、假面层次浅、弧光乏力、异能像白捡外挂 | 三层剥洋葱人格（外显钩→社交假面 `socialMask`→创伤内核）、初登场违和裂隙、三次剥壳蜕变弧、创伤即异能同构（偏执放大律 + 理智越界代价） |
| `references/visual-prose-and-idles.md` | 初登场空洞颜值套话、连载期动作干瘪、需核对原生落盘字段 | 150 字三锚点出场白描（非对称服饰磨损 + 解剖学印记 + 反讽私物 `ironicProp`）、三态待机微动作库（`idleActions`）、全量 21 项要素 → Closure 原生工具落盘总表 |
| `references/mirror-matrix-and-archetype-mashup.md` | 新卷批建阵营配角、大纲工具人症、3+ 配角撞味、群像日常发闷 | 风土生人 16 选 1 淘汰法、类型片原型错位转职表（衔接 `dramaticMisalignment`）、5 维主角镜像折射矩阵、高火花双人对照组（Foil Pairs） |

> 常见双文件组合：单人 S 级深雕读 `three-layer-persona-and-power.md` + `visual-prose-and-idles.md`；新卷阵营群像批建读 `mirror-matrix-and-archetype-mashup.md` + `visual-prose-and-idles.md`。**单轮上限严格 ≤ 2 份。**

---

## 三、五步闭环执行协议（对接 Closure 原生工具与双态落盘）

### Step 1：静默只读探测 + 严核红线 + 按需挂手册
并行使用系统永久保底的统一只读门面摸底（**严禁调用任何已退役旧读工具**）：
1. `inspect_world({ mode: "writing_rules" })` / `inspect_world({ mode: "bundle" })`：核查题材基调、文风禁忌与世界规则（先核验是否落入轻松日常/爽推红线！）。
2. `recall_story({ mode: "catalog" })` / `recall_story({ mode: "relationship_graph" })`：确认已有角色档位（S/A/B/C）、`AuthorLock` 锁范围与既有关系网，防重复与魔改。
3. `inspect_plot({ mode: "growth_curve" })`（若改写既有正文则加调 `read_chapters({ mode: "full_text" })`）：核对已有成长弧与初登场写法。
4. 按路由表仅调 `skill_resource_read` 读取 **1–2 份**对应参考手册。

### Step 2：风土生人与三层魂骨建构
- **先风土与工种，再谈性格**：按“区域生态与偏见 → 具体谋生工种 → 原型错位”淘汰单句扁平标签（16 选 1 标准：内部若无尖锐张力即重写）。
- **三层反向嵌套 + 初登场裂隙**：拆出第 1 层外显钩（`personality.surface`）、第 2 层社交假面与手腕（`personality.socialMask`）、第 3 层创伤内核（`personality.innerTruth` + `background.keyPastEvents` + `desireAndBottomline.coreFear`），并在初登场预埋至少 1 处违和裂隙；如涉及超凡能力/核心绝活，按“偏执放大律 + 理智越界侵蚀代价”写死同构链（`abilities.core` + `abilities.cost`）。

### Step 3：150 字三锚点白描与三态待机微动作
- **彻底清零抽象颜值形容词**：把出场外貌描写压缩落位在三个可感知的具体锚点上——① 非对称服饰与职业磨损（`appearance.attireAndDemeanor`）；② 精准身体部位印记或感官限制（`appearance.visualSignature`）；③ 唯一反讽性随身私物（`appearance.ironicProp`）。
- **配置三态待机微动作**：为每个 S/A 核心角色锁定 `appearance.idleActions` 三态——`relaxed`（松弛独处）、`tenseOrLying`（防御撒谎破绽）、`combatResolve`（战斗/谈判决断起手式），根治连载期动作贫乏。

### Step 4：主角镜像折射与双人对照组校验
- 凡同卷核心配角达到 3 人及以上，按 5 维主角镜像折射矩阵为每人分配**互不重叠的主角性格切面**，并在群像内部成对设计理念互补、日常互怼的双人对照组（Foil Pairs），防止沦为同质化夸夸群。
- 涉及配角终局心结收口或主角边缘化时，单句衔接 `scene-storycraft-director` 的泛用羁绊漏斗与主角去摄像头化法则，不在本轮重复展开。

### Step 5：五项硬质检 + 双态精准落盘（零外部独立 YAML）
通过下方五项定稿硬质检后，严格按当前会话权限落盘，**严禁创建或读写任何外部独立 YAML 人物账本**：
- **讨论态（`discussion`）或方案未拍板**：绝不强写正式角色卡；将方案暂存 `workbench_write_draft`，通过 `present_result` 呈交作者拍板。
- **执行态（`execution`）且作者已确认**：严格按 `references/visual-prose-and-idles.md` 的 **21 项要素 → Closure 原生工具落盘总表**精准写入：
  - `asset_cards_update`：写入 `basics.faction/occupation`、`personality.{surface,socialMask,innerTruth,personaApproach}`、`dramaticMisalignment`、`appearance.{attireAndDemeanor,visualSignature,ironicProp,habitualGesture,idleActions}`、`abilities.{core,cost}`、`voice.{speechStyle,behaviorStyle}`、`background.keyPastEvents`、`desireAndBottomline`（严禁把关系写进卡内旧数组；严禁覆盖 `AuthorLock` 字段）；
  - `growth_curve_update`：将「被动受创 → 主动献祭 → 剥壳新生」三阶蜕变写入 `turning_points`；
  - `relationship_graph_update`：用 `add_edge` 写入主角镜像折射边与 Foil 双人对照组边。

---

## 四、定稿五项硬质检清单 & 三类废稿陷阱

### 交付前五项硬质检（统一口径，逐条核验）
- [ ] **1. 外貌零颜值套话（150 字三锚点达标）**：出场前 150–200 字不含“绝美、妖孽、剑眉星目、冰山、邪魅一笑”等抽象套话，全部由非对称服饰磨损、精准解剖学印记与唯一反讽私物承载。
- [ ] **2. 三态微动作与假面裂隙齐备**：S/A 角色具备可复用的 `relaxed` / `tenseOrLying` / `combatResolve` 三态待机微动作，且初登场即埋有表里违和裂隙，防后期突兀黑化或洗白。
- [ ] **3. 能力即创伤同构（含越界代价）**：超凡能力或核心专精直接源自心理偏执或生理残缺，并明确写死过度动用的生理/理智侵蚀红线（无超凡日常文校验“核心专精与执念挂钩”）。
- [ ] **4. 不讨喜灰度合法性与遮名可辨识**：允许偏执、脆弱或道德灰暗，但极端行为严密锚定在早期创伤与自洽逻辑链上；遮住人名仍能凭语感与微动作辨识说话人（深修复调对白交 `scene-storycraft-director`）。
- [ ] **5. 关系非同质化与预算/锁定合规**：核心配角各自折射主角不同切面或构成双人对照组，绝无同质夸夸群；严守 S/A/B/C 预算且零越界篡改 `AuthorLock` / Canon 设定。

### 三类常见废稿陷阱（见即拦截）
1. **设定集词条堆砌症**：给角色塞满八种喜好、五重头衔，却没有任何两项设定互相撕扯 → 砍掉冗余修饰，只保留能产生内部尖锐矛盾的三锚点与三层反差。
2. **前后割裂式黑化或洗白**：前期十恶不赦，后期突然靠一段回忆强行洗白 → 必须在初登场就通过反讽私物、撒谎态微动作或违和彩蛋埋下表里裂隙。
3. **同质化夸夸群配角**：所有配角对主角只有崇拜顺从一种态度 → 用主角镜像折射矩阵重分切面，并拉出至少一组自带互怼火花的 Foil 双人对照组。

---

## 五、四象限智库分工与跨技能衔接（绝不重复造轮子）

- **起名与隐藏真名**：角色定名、文化语源、过往编号、称谓矩阵与隐藏真名揭晓设计，统一交 `character-naming`（落盘 `namingProfile` 与 `masqueradeIdentities`）。
- **单章演出与复调对白**：3000 字单章立人设四步弧光、遮名识人专属隐喻词库深修、主角去摄像头化与泛用羁绊漏斗体检，统一交 `scene-storycraft-director`。
- **宏观创世与救世大反派**：世界观同源灾变悖论、S/A 救世型大反派 80/20 方案压测与跨卷拓扑，统一交 `narrative-depth-architect`。
- **班底搭建与欲望情绪**：全书 S/A/B/C 建班底问答与活棋手时钟走 `character-architect`；九类欲望轴与双轴情绪蓄压反弹走 `desire-emotion-method`（二者运行期均可随时单轮叠加本技能）。
