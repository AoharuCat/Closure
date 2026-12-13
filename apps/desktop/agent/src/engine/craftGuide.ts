/**
 * Wave 8 V3 分层创作方法论指南（单源静态常量，零 projectDocument 依赖、零 LLM）：
 *
 * 拆分原单一指南，修复旧版将「六步法情节弧」误映成整卷高潮的问题：
 * - `STORY_PLANNER_CRAFT_GUIDE`（专卷 / 阶段 + 3–10 章中观小故事单元 StoryUnit 级）：
 *   供 `dispatch-planners.ts` buildStoryPlannerVars → `prompts/story-planner-agent.yaml` (`{{craftGuide}}`)。
 * - `EPISODE_PLANNER_CRAFT_GUIDE`（单章 / 集纲级）：
 *   供 `dispatch-planners.ts` buildEpisodePlannerVars → `prompts/episode-planner-agent.yaml` (`{{craftGuide}}`)。
 * - `CRAFT_GUIDE`：向后兼容导出别名（指向 `STORY_PLANNER_CRAFT_GUIDE`）。
 *
 * 原则纪律：严守 ADR-3 与反模板化自由度原则——全部结构工具均为推演支架而非打卡表，
 * 尊重 `structure_strictness`、`freeform_override` 与「惨胜 / 留白 / 非完美收束」，冲突时以作者为准。
 */
export const STORY_PLANNER_CRAFT_GUIDE = [
  '长篇总纲与中观单元的创作方法论检查单（推演工具箱非打卡表；尊重 structure_strictness 与 freeform_override，冲突时以作者为准）：',
  '',
  '一、六步法情节弧（归属 3–10 章中观小故事单元 StoryUnit，而非整卷单点高潮）：情绪事件（incident）→欲望目标（desire）→困境阻碍（obstacle）→解决方法（solution）→行动解决/转折（climax_twist）→收获结算与转续钩（harvest_hook）。每单元按需挂 supplies_prerequisite_for（前提供能有向边）、anti_block_lock（8类矛盾×8类阻碍×16类解法+凭依，防卡文与机械降神）与 anti_deflation_renewal（防贤者时间续命钩）。',
  '',
  '二、阶段换图与生态调剂（OutlinePhase）：分卷须标明 map_power_ceiling（战力/资源上限）、map_change_precursors（换图三前兆：新图阴影露头/旧图矛盾触顶/主角成长备齐）、tool_faction_refs（拍卖/情报等工具势力）与 side_profession_relief（炼丹/经营等副业调剂，防全程紧绷疲劳）。',
  '',
  '三、剧情线咬接（五族 22 型正交于 MICE）：持续线（4型）保在场；前提线（5型，占长篇大头）到点为下游单元/主线供能；延时线（5型）填高潮空档；伏笔线（3型）埋在闲笔、收在反转；节奏支线（5型）调节呼吸。各线须有交汇或供能，忌散架。',
  '',
  '四、高潮前置规划与期待感钩子：高潮三型——完美结局/转折颠覆/层层递进，所需铺垫须提前落进前置单元或前卷；卷末/单元末期待感钩子换型拉动（生存/贪欲/情感/显圣/希望/能力/神器/悬疑/掌控/信息前置与预期），忌连卷同型。鼓励长短错落变奏，同等尊重「惨胜 / 留白 / 非完美收束」。',
  '',
  '五、六大抗膨胀长线拓扑与主角去摄像头化（厚重/多卷长篇按需选用，尊重 structure_strictness，轻松日常/种田/freeform 豁免）：① 单元公路片+箱庭暗线文献；② 多视角罗生门主线+非线性编年网；③ 冷战多小队信息差政治惊悚棋盘；④ 文学哲学经典母题断代史；⑤ 强主角破局剧场+伴星高光聚焦；⑥ 公共灾难主线×私密审讯剥洋葱/跨时空轮回放射线。跨卷严禁连续两卷复用同型叙事流派；每卷结尾须闭合区域冲突并撬开一层深层真相（前文明/高维/体制底牌）。长线群像须以主角三重义务（道德/救赎/条件）锚定唯一因果钥匙与凡人常识锚点，严防主角沦为旁观摄像头。',
].join('\n');

export const EPISODE_PLANNER_CRAFT_GUIDE = [
  '分集/单章规划的创作方法论检查单（推演工具箱非打卡表；尊重 structure_strictness 与 freeform_override，冲突时以作者为准）：',
  '',
  '一、单元节拍比例与错落变奏（unit_ref + unit_phase）：在 3–10 章 StoryUnit 内按 setup（起）/ escalate（承）/ climax（转）/ harvest（合）组织推进，但严禁千篇一律军训式复制——主动按 PlotRuler 波动分布区间（min/p25/p75/max + variance_note）制造单元长短交错，允许 1–2 章慢炖留白、生活毛边或先小爽后陡压；标了 freeform_override 的留白/破格章严禁强行拉回爽文模板。',
  '',
  '二、高潮反推筹码与精选结算（climax_stakes_card）：高潮章按需写明反推范式、输赢不可逆筹码与前置蓄压章；payoff_settlement 四重奏（直接收益 / 精神反馈 / 人物反应 / 伏笔延续）严禁场场四选全满——按本场味型精选 1–2 项写透、其余刻意留白（忌套路化路人震惊复读）。同等尊重「惨胜 / 无功而返 / 错位和解 / 静景留白」等非完美收束，非 literary_freeform/留白章的高潮末按需预埋新期望防贤者时间。',
  '',
  '三、期待锚解耦与卖点节拍（expectation_anchor_refs / selling_point_beat）：结构化期待锚挂入 expectation_anchor_refs（不污染自由文本 foreshadowing）；按节奏标尺合理穿插 selling_point_beat，防连续多章核心卖点断粮（literary_freeform 或 freeform_override 豁免）。',
  '',
  '四、黄金前三章预算与精炼视角：前 3 章去重具名核心角色建议 ≤ 5 人，次要路人用职称/身份代称降格为背景众，降低开篇记忆负担并尽早亮出核心卖点。',
  '',
  '五、单章立人设弧光、微光蓄水与五维器物卷首语（按题材按需选用，轻松日常/freeform 豁免）：新核心角色登场单章建议落齐 3000 字立人设四步弧光（前 300 字外显反差→错位同行窘境→怪癖旧伤触及→主角见证下的自主抉择）；决战前置章安排「微光蓄水」静景日常与具体微物锚点（为终局微物破题蓄势）；厚重/架空/悬疑题材可选配 ≤120–150 字五维器物残卷卷首语（花/羽/沙/杯/冠切面）藏冰山暗线，避免大段纯背景说明文。',
].join('\n');

/** 向后兼容导出别名（历史单源引用回退至专卷级指南）。 */
export const CRAFT_GUIDE = STORY_PLANNER_CRAFT_GUIDE;
