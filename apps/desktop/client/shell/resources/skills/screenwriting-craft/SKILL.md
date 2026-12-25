---
name: screenwriting-craft
description: 通用对话式编剧思维方法论：将创作观定锚、人物三骨相与四格弧、箱书双重点预算、场次极性反转、同题三景演出与去剧本腔转译融入自然讨论与执笔；非强制锁死，按需加载参考手册。
appliesTo: 新书立项与灵感分诊/卷纲箱书与详略卡文/关键场次极性与同题三景/人物三骨相与潜台词/对白演出与去剧本腔/卡文急救与编剧室改稿（纯直觉随笔或轻松日常可随时退出）
allowed-tools: [dispatch_story_planner, dispatch_episode_planner, dispatch_asset_architect, screenwriting_blueprint_commit, record_author_opinion, creative_brief_update, outline_update, episode_outlines_update, scene_graph_update, asset_cards_update, growth_curve_update, relationship_graph_update, info_release_map_update, promise_ledger_update, story_decisions_update, configure_writing_style_and_rules, workbench_write_draft, present_result, draw_variants]
---

# screenwriting-craft · 通用对话式编剧思维方法论

> **沟通纪律**：本技能里的方法论术语只作你的内部思考框架；和作者沟通时请用日常白话与具体场景说清楚，不要把内部术语（如“尸检四问”“三骨相”“五阶剥洋葱”“全员向日葵”“主角摄像头化”“非理性人性毛边”“箱书”“甲提乙附”“活棋手”“落盘”“拍板”“总阀门”）原样甩给作者。

> 核心定位：将全球职业编剧体系（McKee / Egri / Snyder / Arndt / 北电中戏 / 日剧分场规划 / 美剧编剧室）与《你真练啊》实战方法熔炼为**随时可用、随用随退的对话式创作脚手架**，同时通过「去剧本腔五条硬转译协议」保证成稿始终是地道、富有感官与心理厚度的小说。
> 本技能不设 `kind: methodology`，不会触发机械问卷或工具冻结——Leader、策划、导演与写手均可按需读取。

---

## 一、对话式「先提议·后按需加载」协作协议（Propose-Then-Load）

1. **自然切入，严禁教条盘问**：
   - 当作者聊到新书灵感/立项、分卷节奏与换地图、单场戏平淡、人物动机单薄、对白干巴直给、文笔校准或卡文时，先自然提议切入对应编剧视角（如：「这场戏可以试试用编剧的『价值极性反转 + 同题三景』挑一个最有戏的物理场景，要一起过一遍吗？」）。
   - **每轮只聚焦 1 个戏剧核心决策分支**（附推荐案与取舍），**严禁一次甩出 10 项填空问卷**。
2. **即时退出权与体裁豁免**：
   - 若作者表示只想凭直觉自由发挥、写轻松日常/萌宠治愈/纯文学散文体（`literary_freeform`），**立刻退出编剧框架**，绝不强塞强冲突、苦大仇深旧伤或机械节拍。
3. **只读探路纪律**：
   - 加载手册前按需调用统一只读门面（`inspect_plot`、`inspect_world`、`recall_story`、`read_chapters`、`inspect_atlas`、`search_craft`）摸清项目现状，严禁反问代码/文档里已有的设定。

---

## 二、按需参考手册路由表（每次仅读 1–2 份，严禁一次全读）

按当前讨论焦点用 `skill_resource_read` **仅读取 1–2 份**对应模块：

| 参考手册（相对路径） | 适用讨论与创作痛点 | 核心方法与硬标尺 |
| :--- | :--- | :--- |
| `references/01-conception-and-premise.md` | 立项构思 / 灵感落笔难 / 主题空洞 / 事前文笔定调 | 六大非互斥创作观（剧情/情绪/画靶/设定/人性旅程/学院派立意 + 题材≠创作观 + 主动识别/作者选择 + 灵活切镜）、EP11 口语草稿与三问分诊、EP15 意短情长（1词–1句）与反文青病、EP21 灵感早加工 4 步（≤3 设定词/包装后置/第二角色锚/往前找动机）、Premise / Controlling Idea 与表达光源七问 |
| `references/02-character-bone-and-arc.md` | 角色扁平 / 详略卡文 / 反派降智 / 称呼同质化 | Ghost→Lie→Want vs Need、Egri 外在、社会与心理三层特征、人性四格旅程轴（起点→过渡→转折→终点）、强反派镜像、戏剧缺陷与习惯动作/称呼矩阵 |
| `references/03-box-script-and-pacing.md` | 卷纲散架 / 节奏平推 / 换地图掉追订 / 后期写崩 | 分场卡片（Box-Script）分场、先落后起、双重点详略预算、多尺度 `activePhilosophyLens` 切镜、EP12 设定流（多极碰撞→奥卡姆剃刀/禁雪花/单题舞台）、EP13 画靶流（就近原则±1步/零单一用途整合）、EP14 人性旅程波×折（1/3 奇折律与长篇网文多波预警）、换地图人物因果桥与容量标尺 |
| `references/04-scene-polarity-and-scenario.md` | 单场没戏 / 过场注水 / 选景贴图化 / 不知怎么写这场 | Goal × Obstacle × Tactic Shift、单场 `activePhilosophyLens` 覆写、价值极性翻转（`+→-` / `-→+`）、晚进早出、3×3 功能→物理取景、同题三景比选、EP13 零单一用途伏笔整合与 EP21 往前找动机、仆人周本反面三问体检 |
| `references/05-staging-subtext-and-rhythm.md` | 检讨书/论文腔 / 台词直给 / 节奏单调 / 礼貌问答枯燥 | 舞台×表演×形象、EP19 表演动机 4 策源（服从故事动机+括号占位草稿技）、EP18 书面条理 4 维（脱字看形/对话集中/不对称长短反转/5 拍小句波含 0–2 节点无氧特写/5 情绪标点）、EP20 字面布局 4 法与「以垫为主」反差垫底、EP22 三感段落节奏（开始感/进展感/结束感 · 仪式×新鲜，禁伪转折旁白） |
| `references/06-three-pass-and-anti-script-flavor.md` | 写稿过载 / 剧本腔干瘪 / 四类卡文 / 偏离原纲自检 | 三遍分轨写作、编剧→小说「去剧本腔」五条硬转译协议、EP22 审稿完整三感单元边界核心原则、EP19/20 改稿自检（礼貌问答过场 `flat_polite_exchange`、无垫底情绪漫灌 `unprimedEmotionFlood`、先调字面布局与反差垫底再删形容词）、四大卡文急救与五信号有机升华自检 |

---

## 三、下游共识保存地图（严禁让已达成的共识困在聊天记录里！）

每轮讨论形成明确共识后，必须按当前会话权限把结构化蓝图落入项目资产，绝不只留在对话文本中：

| 会话模式 | 推荐保存路径 | 写入目标（`project.yaml` 四层蓝图） |
| :--- | :--- | :--- |
| **`discussion`（讨论态）** | `workbench_write_draft(draftType='scene_blueprint')` + `present_result` | 以候选草稿留档创作观、人物底子、分场预算或场次执行单；作者确认授权后再正式入库，绝不越权直写。 |
| **`execution` / `auto`（执行态）** | **成块起草与批量创建必须派发无头专职规划 Agent**（保上下文纯净与零人设串味）；**Leader 仅在单条微调/小字段修改时**直调 `screenwriting_blueprint_commit` 或细粒度 `*_update` | ① 总纲/分卷分场规划/多线场骨架成块保存 → **`dispatch_story_planner`**<br>② 集纲/黄金三章细纲成块保存 → **`dispatch_episode_planner`**<br>③ 人物班底/批量设定卡/世界观/关系网/成长弧成块保存 → **`dispatch_asset_architect`**<br>④ 单条微调/小字段修改与构思/文风/信息差/ADR 局部更新 → `screenwriting_blueprint_commit` / `creative_brief_update` / `configure_writing_style_and_rules` / `outline_update` / `episode_outlines_update` / `scene_graph_update` / `asset_cards_update` / `growth_curve_update` / `relationship_graph_update` / `info_release_map_update` / `story_decisions_update` |

> 协同提示：需要做「同题三景」或「开篇多方案比选」时，可直接调用 `draw_variants` 生成多版情景/开篇变体供作者像导演一样盲选或混拼。
