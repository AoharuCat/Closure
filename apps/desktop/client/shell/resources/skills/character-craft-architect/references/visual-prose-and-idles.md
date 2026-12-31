# 150 字三锚点白描、三态待机微动作与 21 字段原生保存手册

## 速查摘要
- **150 字三锚点白描**：删除“剑眉星目、绝美、冰山、邪魅一笑”等套话，将初登场外貌锚定三处具体细节——非对称服饰磨损（`attireAndDemeanor`）、精准解剖学印记与感官代价（`visualSignature`）、唯一反讽私物（`ironicProp`）。
- **三态待机微动作库**：为 S/A 角色固定 `relaxed`（松弛）、`tenseOrLying`（防御撒谎破绽）、`combatResolve`（战斗决断起手式），写入 `appearance.idleActions`，根治连载期只剩“冷笑/叹气”的动作贫乏。
- **不另建外部 YAML 原则**：严禁另建独立 YAML；原 21 项字段按文末总表全量写入原生工具（`asset_cards_update` / `growth_curve_update` / `relationship_graph_update`），讨论态写 `workbench_write_draft`。

---

## 一、角色初登场“150 字三锚点白描公式”

小说没有立绘画面，“五官精致如画、气质出尘脱俗、眼底寒光一闪”这类抽象套话读完即忘。顶级人物白描把**剪影识别、非对称磨损与材质叙事**转译成三把精准手术刀，在 **150–200 字** 内直接写出人物的阶层、职业与伤痛：

### 锚点 1：非对称服饰与职业磨损（写入 `appearance.attireAndDemeanor`）
不要写左右完全工整的礼服或长袍，点出**一处打破对称的剪裁、尺寸差或长期劳作/战斗留下的磨损**：
- 左肩被枪托常年磨亮发白的巴洛克短礼服，搭配沾着泥点的高筒军靴；
- 大了整整两号、空荡荡遮住手腕显得身形极单薄的灰色旧拘束袍；
- 浆洗笔挺却在裙摆内侧沾着机油与铁屑的家政制服；
- 古风/现实迁移：右袖口永远比左袖多一道暗线补丁的官袍；常年攥算盘磨出亮釉的左手护腕、袖扣却扣错半格的西装。

### 锚点 2：精准解剖学印记与感官代价（写入 `appearance.visualSignature`）
不要笼统写“身受重伤”或“天生异象”，必须**精确到具体器官部位**，并顺手交代它带来的日常感官限制或代偿：
- 超凡印记长在**舌尖**，导致角色平时发声含混或无法说出直白真话；
- 结晶病灶侵蚀**内耳**，使其丧失部分听力、交谈时总不自觉死盯对方嘴唇靠读唇辨意；
- 锁骨下或后颈一侧隐约露出被衣物半遮的**编号灼痕**，衣领永远比旁人扣高一颗纽扣；
- 旧伤夺走**右眼视力**却练出惊人的听风辨位，或右手虎口有一道被烫平指纹的陈年旧疤。
- *轻日常题材降级*：不强塞血腥伤疤，改写为无害生活印记（如中指常年握画笔留下的厚茧、总蹭在耳廓边擦不干净的一点淡墨或面粉）。

### 锚点 3：唯一反讽性随身私物（写入 `appearance.ironicProp`）
给残酷、冷硬或危险的角色配**唯一一件**极度温柔、笨拙或琐碎的私人物件——反差越尖锐，人物越让人过目不忘：
- 能力是具现恐怖噩梦的沉默实验体，胸前却挂着自己笨拙编织、本应驱散噩梦的破旧捕梦网；
- 驾驶重型杀戮装甲的冷酷战士，卸下头盔后脸颊上贴着一张卷了边的便宜卡通创可贴；
- 铁面无私的拷问官/教官，大衣内袋里总揣着一只装满双倍方糖的旧铁皮糖盒；
- 杀伐决断的江湖恶客，腰间刀柄坠着半枚用红绳反复续接、早被盘秃了角的木雕小鱼。

### 正反改写速照（150 字实操）
- **废稿（颜值套话）**：“他生得剑眉星目，俊美非凡，一袭黑衣衬得身姿挺拔，周身散发着生人勿近的冰冷气息，嘴角挂着一抹邪魅的冷笑。”（读完大脑一片空白）
- **合格白描（三锚点落地）**：“他左肩的军礼服被长年挎枪磨出一片暗亮毛边，右袖却叠得一丝不苟。偏头点烟时，高竖的领口漏出半截斜切过颈侧动脉的旧编号烫痕，左耳廓发白失聪，只能微微侧过右脸听人说话。他把卷边的货运签收单拍在桌上，从内袋摸出一只磕掉漆的旧铁盒，捻出一颗柠檬硬糖剥开，慢条斯理丢进刚拧开的保温杯盖里。”（136 字，阶层、创伤、反差一次立住）

---

## 二、“三态待机微动作库”人物保鲜术（写入 `appearance.idleActions`）

长篇写到三十章以后，很多角色全靠“他冷笑一声”“她叹了口气”撑场。为每个 S/A 级核心角色固定 **3 个专属待机微动作**（对应三种高频叙事状态），在 `asset_cards_update` 写入 `appearance.idleActions`，同时可摘要同步到 `appearance.habitualGesture` / `voice.behaviorStyle`：

| 待机状态字段 | 触发场景 | 设计原则 | 示例库（全题材可迁移） |
| :--- | :--- | :--- | :--- |
| **`relaxed`**（松弛态） | 独处、休息、安心或短暂开心时 | 卸下防备的小癖好，暴露人物底色里柔软、孩子气或真实的一面 | 悬空荡起藤蔓秋千轻轻晃腿；趁旁人不备往红茶连丢三块方糖；用指节无声敲着窗台打三拍老调；蹲下来把散落的零钱按年份排齐 |
| **`tenseOrLying`**（防御/撒谎态） | 掩饰恐惧、强装镇定、设局撒谎或心虚试探时 | **言行反向撕裂**——嘴上越松弛从容，身体死角越漏出紧绷破绽 | 语调愈发温柔体面，藏在身后的左手却死死攥紧冰冷筹码指节发白；笑着把宽大帽檐往下按半寸遮住眼底阴影；话尾多停半拍、食指反复摩挲袖口暗补丁 |
| **`combatResolve`**（战斗/决断态） | 准备掀桌、动真格、拔刀或决定豁出底牌前 | 瞬间做足气场的仪式感起手式，读者一看此动作就知道“要出大事” | 慢条斯理摘下单片镜擦净折好；用牙咬开右手手套系带甩在地上；“咔哒”合上停摆怀表的铜盖；把那只随身旧茶杯倒扣在桌面上 |

> **声线边界分工**：本手册负责三态微动作与基础语速口癖（`voice.speechStyle` / `voice.behaviorStyle`）；若需深化同场多角色**专属隐喻词库隔离、复调微转折打破全员机械附和或称谓改口杀招**，单轮衔接 `scene-storycraft-director`（读 `polyphonic-dialogue-and-climax.md`），绝不重复造轮子。

---

## 三、全量 21 项角色核心立体感要素 → Closure 原生工具保存总表

> **架构边界（不要另建外部档案）**：Closure 以原生结构化资产库为唯一真源，**严禁创建、维护或指示读写任何外部独立 `character-bible-schema.yaml` 文件**。讨论态将下列要点整理为精炼方案存入 `workbench_write_draft` 并用 `present_result` 呈请确认；**执行态或作者明确确认后**，按以下总表精准保存（严禁覆盖 `AuthorLock` 锁定字段，严禁在角色卡写入非空 `relationships` 数组）：

| # | 原角色圣经要素 | Closure 原生保存工具 | 精确目标字段 | 写入要点与跨技能衔接 |
| :---: | :--- | :--- | :--- | :--- |
| 1 | 通用名 / 代号 | `asset_cards_update` | 卡片顶层 `name` / `basics.aliases` | 未定名 S/A/B 角色先交 `character-naming` 定名 |
| 2 | 隐藏真名 / 过往编号 | `asset_cards_update` | `namingProfile` + `masqueradeIdentities` | 语源考据与真名揭晓设计交 `character-naming` |
| 3 | 所属阵营与具体谋生工种 | `asset_cards_update` | `basics.faction` + `basics.occupation` | 拒绝悬浮无业游民，写明领谁薪水/靠何谋生 |
| 4 | 经典原型 × 反差职业嫁接 | `asset_cards_update` | `personality.personaApproach` + `dramaticMisalignment` | 选戏剧错位时填 `kind`/`triggerSceneCues`/`expectedIronyPayoff` |
| 5 | 第 1 层：外显初印象钩子 | `asset_cards_update` | `personality.surface` | 前 300 字一眼抓人的外显标签与生活反差 |
| 6 | 第 2 层：中层社交假面与手腕 | `asset_cards_update` | `personality.socialMask` | **Wave 9 新增结构字段**；涉及多马甲可协同 `masqueradeIdentities[].publicMask` 与 `npcAutonomy` |
| 7 | 第 3 层：底层创伤真核与病灶 | `asset_cards_update` | `personality.innerTruth` + `background.keyPastEvents` + `desireAndBottomline.coreFear` | 拆清内在真相、过往创伤事件与核心恐惧（轻日常降级为小心愿） |
| 8 | 非对称服饰剪裁与磨损 | `asset_cards_update` | `appearance.attireAndDemeanor` | 落位一处打破对称的服饰/职业磨损细节 |
| 9 | 精准解剖学印记与感官代价 | `asset_cards_update` | `appearance.visualSignature` | 精确到具体身体部位与日常感官限制 |
| 10 | 唯一反讽性随身私物 | `asset_cards_update` | `appearance.ironicProp` | **Wave 9 新增结构字段**；写清与凶悍外表/能力的刺眼反差 |
| 11 | 核心异能或极端专精表现 | `asset_cards_update` | `abilities.core` | 明确异能机制或写实职业绝活 |
| 12 | 催生能力的心理偏执源头 | `asset_cards_update` | `abilities.core` + `desireAndBottomline.coreDesire` | 明确“偏执放大律”同构因果，不留孤立技能书 |
| 13 | 越界动用的生理/理智侵蚀代价 | `asset_cards_update` | `abilities.cost` + `desireAndBottomline.oocAnchors` | 明确失控侵蚀边界与不可逆代价 |
| 14 | 专属比喻词库母题 | `asset_cards_update` | `voice.speechStyle` | 标明词汇域（如赌桌/外科/剧场）；深修遮名识人交 `scene-storycraft-director` |
| 15 | 句式节奏、反讽习惯与行为惯性 | `asset_cards_update` | `voice.speechStyle` + `voice.behaviorStyle` | 口癖与行为习惯统一归入上述两字段，严禁捏造未定义声线子字段 |
| 16 | 待机微动作 · 松弛态 | `asset_cards_update` | `appearance.idleActions.relaxed` | **Wave 9 新增结构字段**（可同步简要锚点入 `appearance.habitualGesture`） |
| 17 | 待机微动作 · 防御/撒谎态 | `asset_cards_update` | `appearance.idleActions.tenseOrLying` | **Wave 9 新增结构字段**；必带言行撕裂破绽 |
| 18 | 待机微动作 · 战斗/决断态 | `asset_cards_update` | `appearance.idleActions.combatResolve` | **Wave 9 新增结构字段**；动真格前的标志起手式 |
| 19 | 激发的主角专属切面 | `relationship_graph_update` | `add_edge`（主角 ↔ 配角边 `label`） | 边标签显式标明“折射主角哪一独特切面” |
| 20 | 群像双人对照组（Foil 搭档） | `relationship_graph_update` | `add_edge`（配角 ↔ 配角边 `label`） | 标明理念对撞点与日常互怼火花（绝不写进卡内 `relationships`） |
| 21 | 三次剥壳蜕变节点 | `growth_curve_update` | `turning_points`（+ `start_state`/`wound_or_lack`/`end_state`） | 按「被动受创 → 主动献祭 → 剥壳新生」三阶段落弧，逐点标注 `revealLayer` |

---

## 四、去 AI 味「生活小毛病与怪癖」、六大翻车避坑与新增管线字段

### 1. 生活小毛病与怪癖（`soulCraft.humanNoise`，去 AI 味完美人）
AI 写人最大的通病是“永远礼貌、对称对答、理性服务剧情”。给每个 S/A 核心角色塞 **1–2 处不服务主线的世俗小毛病**：
- **反差微算计**：救全城的大英雄买菜非跟摊主较真几毛钱、或偷偷记下谁欠自己一杯茶；
- **情绪迁怒与事后别扭**：嘴硬说不在乎、迁怒旁人一句后，深夜又偷偷把东西放回对方门口；
- **无用小怪癖**：绝不许别人碰自己的杯子、紧张时会把桌面纸巾折成一模一样的方块。
> 原则：小毛病**不能**破坏专业底线（别把智将写成蠢货），但必须让人觉得“这人真活过”。

### 2. 六大二游翻车避坑清单（写前与建卡逐条自查）
| 翻车类型 | 致命病灶 | 正解做法 |
| :--- | :--- | :--- |
| **1. 罪罚错位洗白** | 大罪累累却靠删记忆/卖惨跳过受害者愤怒直接收编 | 要么认罪承罚、持续行动赎罪，要么绝不洗白保持纯度 |
| **2. 空心智将降智** | 顶着“智将/统帅/强敌”标签却轻信蠢计或问主角要战策 | 用当下具体抉择与能力同构兑现，禁用旁白硬夸 |
| **3. 未蓄水工业糖精** | 跳过 `L2_daily` 与共患难，开局无条件满好感贴脸 | 先攒日常微光或生死托付，再解锁偏爱例外与称呼改口 |
| **4. 情感契约违约** | 开书承诺单推/纯爱/专属感，中途背刺式塞入破坏预期的暧昧线 | 开书即锁清情感契约，绝不中途撕毁既有读者预期 |
| **5. 人设割裂** | 苦大仇深正剧突塞出戏造型，或用“失忆谜语人”掩盖弧光空白 | 表里反差共用同一心理逻辑；定位切换严格绑定剧情蜕变 |
| **6. 踩一捧一垫脚石** | 为捧新角色强行降智老角色、剥夺其主体性 | 保持老角色底线与智商守恒，用**理念对撞**衬托新角色 |

### 3. 新增角色管线字段保存速查表（100% 向后兼容）
| 产出要素 | 保存位置 / 工具 | 必填口径与约束 |
| :--- | :--- | :--- |
| 全书角色设计学派 | `creative_brief.creative_philosophy.characterDesignSchools`（冷启动/简报） | 1 主 + 至多 1 副（6 选 1–2）；题材仅先验推荐不锁死 |
| 单角色学派覆盖 | `asset_cards_update` → `designSchoolOverride` | 仅异质角色按需覆盖（`单角色 > 全书`） |
| 厨力/依恋钩子 | `asset_cards_update` → `soulCraft.readerHook` | **S/A 最小必填核** |
| 弧光类型 | `asset_cards_update` → `soulCraft.arcType` | **S/A 最小必填核**（`positive`/`flat_impact`/`disillusionment`/`fall`/`corruption`） |
| 生活小毛病与怪癖 | `asset_cards_update` → `soulCraft.humanNoise` | **S 级与 `beliefLieAndCage` 至少填其一** |
| 核心误信与防御牢笼 | `asset_cards_update` → `soulCraft.beliefLieAndCage` | **S 级与 `humanNoise` 至少填其一** |
| 永久限制（Handicap） | `asset_cards_update` → `soulCraft.permanentHandicap` | 选填；非自身过错的枷锁（残障/誓言/诅咒/体制） |
| 招牌高光与终局句号 | `asset_cards_update` → `soulCraft.signatureMomentAndFinale` | 选填；缺陷-高光紧扣的抉择 + 终局羁绊句号 |
| 五阶段渐进揭露进度 | `growth_curve_update` → `turning_points[].revealLayer` | `L1_hook` → `L2_daily` → `L3_vulnerability` → `L4_pressure_choice` → `L5_resonance` |
| 专属词库与首印象 | `asset_cards_update` → `writingCheatSheet` | 首印象、高频意象与专属动词/形容词/比喻/禁词（别写废话） |
