// Narrative enum vocab seeds — 叙事枚举策展词表 + prompt 指引格式化。
// Story 1.9 + Wave 7 M5/M10（《写作思维原理》全量正典词表与拆书-写书单源共享）：
// 所有词表均为开放语义先验（schema 侧保持自由 string，词表通过 formatNarrativeEnumGuide 注入规划/设定/执导层，
// 允许 LLM 按词表起步或在需要时自造更精确的值，遵守 ADR-3 反假信心门原则）。

export interface NarrativeVocabEntry {
  readonly value: string;
  readonly gloss: string;
}

// ── 场·结果类型（SceneNode.outcomeType）──
export const OUTCOME_TYPE_VOCAB = [
  { value: '达成', gloss: '得到欲望目标，爽点/满足感' },
  { value: '惨胜', gloss: '得到，但付代价或埋下新隐患' },
  { value: '受挫', gloss: '没得到，情绪下行（压抑/落差/绝望）' },
  { value: '反转', gloss: '突破读者预期，局面逆转' },
  { value: '无冲突', gloss: '非对抗场（铺垫/日常/信息场），无主动尝试结果' },
  { value: '被动', gloss: '主角被动承受，未主动尝试' },
] as const;

// ── 场·张弛角色（SceneNode.pacingRole）──
export const PACING_ROLE_VOCAB = [
  { value: '铺垫', gloss: '建场、埋线、蓄势' },
  { value: '推进', gloss: '矛盾递进、节奏加快' },
  { value: '高潮', gloss: '冲突顶点、情绪最高' },
  { value: '喘息', gloss: '支线/日常放缓节奏、调节张力' },
  { value: '收束', gloss: '结局反馈、满足情绪、承上启下' },
] as const;

// ── 线·叙事单元（SceneLine.mice_type）──
export const MICE_TYPE_VOCAB = [
  { value: '世界', gloss: 'Milieu；游历一个世界/环境，收束=离开或回归那个世界' },
  { value: '观念', gloss: 'Idea；一个悬而未决的观念或谜，收束=真相揭晓/论点落定' },
  { value: '角色', gloss: 'Character；一个人的转变，收束=自我认知达成/身份转化' },
  { value: '事件', gloss: 'Event；一次打破秩序的事件，收束=新平衡成立' },
] as const;

// ── 九大情节模式（creative_brief.primary_plot_modes / phase & story_unit.plot_mode，写作思维原理 :562-574）──
export const PLOT_MODE_VOCAB = [
  {
    value: '冲突对抗',
    gloss: '个人利益、势力战争、争夺对抗、权力斗争等，以不可避免的正面或生死对抗为主的情节模式',
  },
  {
    value: '竞争排名',
    gloss:
      '考试、大比、赛事、名额与资源争夺、试炼考核等，以限制规则下的竞争比赛与排名对比为主的情节模式',
  },
  {
    value: '情感关系',
    gloss:
      '恋爱、救赎、误会、爱恨纠缠、师徒传承、家族恩怨等，以人物情感拉扯与关系推进为主的情节模式',
  },
  {
    value: '身份职业',
    gloss: '锻造、炼丹、医术、艺术、学生、佣兵、执法者等，以特定职业生态或身份遭遇为主的情节模式',
  },
  {
    value: '建设养成',
    gloss: '基建、种植、研发、培养、御兽、领地、创业等，以从无到有、经营养成发展壮大为主的情节模式',
  },
  {
    value: '冒险奇遇',
    gloss: '探索、寻人寻物、秘境奇遇、狩猎寻宝、任务远征等，以进入全新场景未知冒险为主的情节模式',
  },
  {
    value: '生存副本',
    gloss:
      '生死游戏、末日求生、秘境副本、密室逃脱、规则怪谈等，以极端绝境下的生存博弈为主的情节模式',
  },
  {
    value: '悬疑解谜',
    gloss: '案件、遗迹、谜题、规则反常、追查真相、揭破阴谋等，以未知悬疑与线索拼图为主的情节模式',
  },
  {
    value: '博弈谋略',
    gloss: '朝堂权谋、商战智斗、战争布局、宫宅心计、心理博弈等，以脑力算计与布局反转为主的情节模式',
  },
] as const;

// ── 八大剧情推动功能人物（character.basics.functionalRole / story_unit.functional_cast，写作思维原理 :262-270）──
export const FUNCTIONAL_CHARACTER_ROLE_VOCAB = [
  {
    value: '情绪人物',
    gloss: '正面主动付出制造拉扯，或反面迫害制造挤压，点燃主角与读者情绪共鸣及欲望目标',
  },
  {
    value: '困境人物',
    gloss: '制造当前无法立解但持续恶化的阻碍（不入死绝），压低情绪、放大破局渴望',
  },
  { value: '方法人物', gloss: '送破局途径、关键情报或工具帮手，拉起第一次情绪上行与后续破局期待' },
  { value: '冲突人物', gloss: '事件/单元最终对决的压轴对手，越强压得越狠，击败后情绪反弹爽感越烈' },
  {
    value: '背景人物',
    gloss: '正反派围观群众与同门舆论，前段嘲讽质疑叠加压抑，结局震惊敬畏释放爽感',
  },
  {
    value: '伪装人物',
    gloss: '为自身目的伪装误导局势的操控者或双面棋手，构建反转与再转折的核心枢轴',
  },
  {
    value: '任务人物',
    gloss: '宗门长老、上司或突发委托，无需深仇即可强制派发新支线欲望目标与丰厚奖励',
  },
  { value: '全局人物', gloss: '暗势力首领、战略执棋者或阶段大Boss，锚定并推动分卷大阶段走向' },
] as const;

/** M5 兼容别名：与 FUNCTIONAL_CHARACTER_ROLE_VOCAB 保持单源引用。 */
export const CHARACTER_FUNCTION_VOCAB = FUNCTIONAL_CHARACTER_ROLE_VOCAB;

// ── 人物刻画深度四级（character.characterTier，写作思维原理 :441-451）──
export const CHARACTER_DEPTH_TIER_VOCAB = [
  {
    value: 'S',
    gloss:
      'S级立体圆形人物；全书核心投入，具6大立体锚点、表里双层信息与独立成长曲线，行为不可预期但高度自洽',
  },
  {
    value: 'A',
    gloss: 'A级重磅配角/对手；鲜明记忆点与4大结构锚点（含独立生存线 npcAutonomy），持续跨单元博弈',
  },
  {
    value: 'B',
    gloss:
      'B级点状功能人物；3项精炼锚点（功能定位+鲜明特征+当前立场），平时归 micro 按需唤醒，推完剧情即走',
  },
  {
    value: 'C',
    gloss:
      'C级具名龙套/群体代表；极简三项（姓名+功能身份+一句特征立场），充当场景推进或背景舆论支点',
  },
] as const;

// ── 三大人设打造抓手（character.personality.personaApproach，写作思维原理 :598-618）──
export const PERSONA_APPROACH_VOCAB = [
  {
    value: '刻板极端人设',
    gloss: '将某一性格、癖好或原则推向痴迷极端，三句话内秒立鲜明记忆锚点与行为预期',
  },
  {
    value: '表里反差人设',
    gloss: '因过往创伤或隐秘目的导致外在伪装与内在底色相反，兼具真实厚度与揭面张力',
  },
  {
    value: '戏剧错位人设',
    gloss: '特长技能、前世身份或性格与当前场景严重错位却精准克制，碰撞出天然戏剧火花',
  },
] as const;

// ── 七大社会权力生存规则原型（world_setting.society_and_ecology.power_regime，写作思维原理 :426-428）──
export const POWER_REGIME_VOCAB = [
  {
    value: '原始无序强者为王式',
    gloss: '丛林法则、弱肉强食、强取豪夺，无公共秩序兜底（如妖兽山脉、废土荒野、黑市死斗区）',
  },
  {
    value: '神话信仰集体规则式',
    gloss: '神明教义或宗族禁忌主宰一切，表面集体虔诚和平，掌握信仰解释权者即正义',
  },
  {
    value: '领主城邦个人强权式',
    gloss: '城主、宗主或寡头一言九鼎，强制维持局部秩序但允许特权阶层以权谋私',
  },
  {
    value: '封建联邦集体法制式',
    gloss: '多大家族、宗门盟约或议会共治，明面严守律法契约，暗地利用规则漏洞博弈',
  },
  {
    value: '帝国神权绝对统治式',
    gloss: '中央皇权或至高神庭绝对碾压，等级森严，越界反抗即触犯天条国法',
  },
  {
    value: '军阀官僚割据混乱式',
    gloss: '旧秩序崩塌、派系盘根错节，表面官样文章、实则灰色交易与站队横行',
  },
  {
    value: '现代文明公平竞争式',
    gloss: '法律底线健全、严禁私刑暴力，冲突全面转向商业、学业、职场、舆论与专业竞技',
  },
] as const;

// ── 五类势力叙事功能生态位（organization.narrativeRole，写作思维原理 :251-253, :428-429）──
export const ORGANIZATION_NARRATIVE_ROLE_VOCAB = [
  {
    value: '正派势力',
    gloss: '有助于主角成长、提供庇护或同盟均衡的友方/守序阵营（按对主角叙事功能定义）',
  },
  { value: '反派势力', gloss: '持续迫害、围剿或以暴力和特权压迫主角的敌对阵营' },
  { value: '弱派势力', gloss: '与主角处于同一生态位、围绕有限名额或资源展开竞争与自保的同阶势力' },
  {
    value: '中立势力',
    gloss: '唯利益、规矩或实力说话，可通过筹码交易、声望折服加以拉拢的摇摆阵营',
  },
  {
    value: '工具势力',
    gloss: '掌握炼丹、铸器、商会、情报、拍卖等稀缺功能节点，供各方争夺借力的产粮势力',
  },
] as const;

// ── 五族二十二子型剧情线功能（sceneLine.line_function / story_unit.line_role，写作思维原理 :902-933）──
export const PLOT_LINE_FUNCTION_VOCAB = [
  // 一、持续剧情线（4 子型）
  {
    value: '持续线·递进连续',
    gloss: '解决当前问题后牵出更强背景或更大阴谋，危机与欲望目标顺势升阶延续',
  },
  {
    value: '持续线·目标转续',
    gloss: '解决当前问题后发现真相与预期相反，顺理成章将核心目标转向新方向',
  },
  {
    value: '持续线·搁置断续',
    gloss: '完成阶段性事件后撞上远超当前实力的巨大阻碍，被迫暂搁目标转向蓄力',
  },
  {
    value: '持续线·悬疑拼续',
    gloss: '完成阶段性事件后拾获未知线索或反常遗物，因暂无头绪挂起长线追查',
  },
  // 二、前提剧情线（5 子型——占长篇主篇幅大头）
  {
    value: '前提线·信息前提',
    gloss: '主线目标情报未知，先开探索调查线摸清底细与弱点以支撑主线破局',
  },
  { value: '前提线·能力前提', gloss: '当前实力不足以撼动主线强敌，先开历练突破线升阶补齐战力门槛' },
  {
    value: '前提线·工具前提',
    gloss: '破局急需特定法宝、解药、功法或神器，先开夺宝造物线获取关键外力',
  },
  {
    value: '前提线·任务前提',
    gloss: '求助关键人物或势力时，先替对方解决困境或完成委托以换取主线助力',
  },
  {
    value: '前提线·条件前提',
    gloss: '受天时、名额、资格或契机限制，先满足前置准入条件再开启主线决战',
  },
  // 三、延时剧情线（5 子型）
  {
    value: '延时线·信息延迟',
    gloss: '提前遭遇暂无法理解的神秘线索，挂起悬念待后续时机成熟再揭秘续接',
  },
  {
    value: '延时线·前提延迟',
    gloss: '因能力或条件未齐将支线目标先行挂起，填补主线大高潮后的节奏空档',
  },
  {
    value: '延时线·任务延迟',
    gloss: '接下约定时日或特定场合才开启的远期委托，形成跨单元倒计时牵引',
  },
  {
    value: '延时线·阶梯延迟',
    gloss: '开局立下榜单、品阶、试炼塔或联赛等分级标尺，驱动长程对比攀升',
  },
  {
    value: '延时线·拼图延迟',
    gloss: '围绕身世、古史或幕后黑手设计碎片化线索，每推进一程揭开一层真容',
  },
  // 四、伏笔剧情线（3 子型）
  {
    value: '伏笔线·信息解决',
    gloss: '转折前借反常细节暗埋敌方弱点或真凶破绽，绝境反转时串联线索一击破局',
  },
  {
    value: '伏笔线·规则解决',
    gloss: '前期展现规则表象与认知盲区，落入陷阱后跳出思维定势反向利用规则翻盘',
  },
  {
    value: '伏笔线·工具解决',
    gloss: '反转前借看似无关的奇遇闲棋埋下冷门道具、技能或人情，绝境时恰好克制破局',
  },
  // 五、支线剧情线（5 子型）
  {
    value: '支线·情感支线',
    gloss: '展开爱情、亲情、师徒或挚友间的付出与羁绊纠葛，丰满人物温度与情绪筹码',
  },
  {
    value: '支线·职业支线',
    gloss: '围绕炼丹、制器、种田、赚钱、研究等副业养成展开，调剂主线高压并产粮反哺',
  },
  {
    value: '支线·日常支线',
    gloss: '以轻松互动、身份巧合或生活趣味放缓紧绷节奏，营造松弛感与反差魅力',
  },
  {
    value: '支线·成长支线',
    gloss: '专写功法领悟、技能打磨或心境蜕变，夯实主角长线实力跃升的合理性',
  },
  {
    value: '支线·工具支线',
    gloss: '围绕寻觅灵宠、经营人脉、打造基地或收集资源展开独立小单元，扩充外在底牌',
  },
] as const;

// ── 三族九类转折机制（episode.conflict_chain.twist_type / brief.climaxAndTwistPlan，写作思维原理 :483-525）──
export const TWIST_MECHANISM_VOCAB = [
  // 一、阻碍递进类（3 类）
  {
    value: '阻碍递进·阻碍转折',
    gloss: '对抗中发现敌方实力、装备或援军远超预估，阻碍陡增带来短促压抑与情绪下行',
  },
  {
    value: '阻碍递进·方法转折',
    gloss: '精心制定的破局计划早被敌方看穿反制，解法彻底失效造成强烈落差与危机恶化',
  },
  {
    value: '阻碍递进·误导转折',
    gloss: '一路追查行动却发现从头到尾皆在敌方圈套之中，误判入绝境引爆极致绝望下行',
  },
  // 二、目标颠覆类（3 类）
  {
    value: '目标颠覆·偏差转折',
    gloss: '追寻目标途中揭开更大隐秘或陷入道德利益两难抉择，迫使目标升维重构',
  },
  {
    value: '目标颠覆·反差转折',
    gloss: '追查到底发现原定目标完全错误甚至正邪颠倒（如恩人即真凶），彻底颠覆读者预期',
  },
  {
    value: '目标颠覆·规则转折',
    gloss: '发现自身只是上位者棋子或受困残酷底层规则，唯有打破命运桎梏方能冲顶爆发',
  },
  // 三、人物反差类（3 类）
  {
    value: '人物反差·目的转折',
    gloss: '伪装者在关键节点撕下假面亮出真实目的背刺或双面反水，瞬间逆转战局',
  },
  {
    value: '人物反差·人物转折',
    gloss: '未伪装行为但隐瞒过往伤痛动因，爆发时刻揭露表里反差（如恶徒实为护短救人）',
  },
  {
    value: '人物反差·动态转折',
    gloss: '读者已知其卧底或怯懦底色并预判其背叛退缩，却因共同经历内心质变反转为舍命相护',
  },
] as const;

// ── 高潮整体反推三范式（写作思维原理 :581-596）──
export const CLIMAX_BUILD_MODE_VOCAB = [
  {
    value: '完美结局反推',
    gloss: '先锚定终局大目标再逆向叠加重重阻碍与外界质疑，退无可退之下以下克上圆满兑现',
  },
  {
    value: '转折颠覆布局',
    gloss: '提前安插左右局势的伪装者与认知误导伏笔，在高潮顶点揭穿真相完成惊艳反转',
  },
  {
    value: '层层递进拔高',
    gloss: '借排行榜、战力阶梯或突发强敌不断突破预期抬升竞争层级，由小见大推向终极爆发',
  },
] as const;

// ── 结局反馈四重奏（爽点结算清单，写作思维原理 :528-532）──
export const PAYOFF_SETTLEMENT_VOCAB = [
  {
    value: '直接收益',
    gloss: '物质战利品、核心资源、境界突破、地位晋升或关键关系确立等硬核收获清点',
  },
  {
    value: '精神反馈',
    gloss: '正面回击前文嘲讽、打破外界质疑、证明自身价值与执念得偿的心理爽感释放',
  },
  {
    value: '人物反应',
    gloss: '敌方不可置信破防、友方崇拜安心、旁观路人失态敬畏与高位大佬侧目的分层烘托',
  },
  {
    value: '伏笔延续',
    gloss: '收获盘点中浮现新隐秘线索、上界阴影或未解之谜，无缝牵引下一单元阅读期待',
  },
] as const;

/** 高潮四重爽点结算结构化键位映射（Wave 8 V3：与 episode.climax_stakes_card.payoff_settlement 对齐；高潮按味型精选 1–2 项写透，避免套路化四选全满）。 */
export const PAYOFF_SETTLEMENT_DIMENSIONS = [
  { key: 'direct_gain', value: '直接收益', gloss: PAYOFF_SETTLEMENT_VOCAB[0].gloss },
  { key: 'psychological_release', value: '精神反馈', gloss: PAYOFF_SETTLEMENT_VOCAB[1].gloss },
  { key: 'layered_reactions', value: '人物反应', gloss: PAYOFF_SETTLEMENT_VOCAB[2].gloss },
  { key: 'next_hook', value: '伏笔延续', gloss: PAYOFF_SETTLEMENT_VOCAB[3].gloss },
] as const;

export type PayoffSettlementDimensionKey = (typeof PAYOFF_SETTLEMENT_DIMENSIONS)[number]['key'];

/** 高潮反推三法 / 三族九类转折 / 四重爽点结算值只读目录（开放词表参考值，不硬锁自定义文案）。 */
export const CLIMAX_BUILD_MODE_VALUES = [
  CLIMAX_BUILD_MODE_VOCAB[0].value,
  CLIMAX_BUILD_MODE_VOCAB[1].value,
  CLIMAX_BUILD_MODE_VOCAB[2].value,
] as const;

export const TWIST_MECHANISM_VALUES = [
  TWIST_MECHANISM_VOCAB[0].value,
  TWIST_MECHANISM_VOCAB[1].value,
  TWIST_MECHANISM_VOCAB[2].value,
  TWIST_MECHANISM_VOCAB[3].value,
  TWIST_MECHANISM_VOCAB[4].value,
  TWIST_MECHANISM_VOCAB[5].value,
  TWIST_MECHANISM_VOCAB[6].value,
  TWIST_MECHANISM_VOCAB[7].value,
  TWIST_MECHANISM_VOCAB[8].value,
] as const;

export const PAYOFF_SETTLEMENT_VALUES = [
  PAYOFF_SETTLEMENT_VOCAB[0].value,
  PAYOFF_SETTLEMENT_VOCAB[1].value,
  PAYOFF_SETTLEMENT_VOCAB[2].value,
  PAYOFF_SETTLEMENT_VOCAB[3].value,
] as const;

// ── 八类矛盾事件（story_unit.anti_block_lock.conflict_category，写作思维原理 :157-172）──
export const CONFLICT_CATEGORY_VOCAB = [
  {
    value: '情感关系类矛盾',
    gloss: '付出与回报不平等、血缘家族规则束缚、亲朋陷入困境等由情感羁绊引发的矛盾',
  },
  { value: '资源利益类矛盾', gloss: '金钱、宝物、知识、名额、稀缺资源等利益争夺与觊觎引发的矛盾' },
  {
    value: '权力地位类矛盾',
    gloss: '权力斗争、服从性测试、以权谋利、领导权争夺或阵营排斥引发的矛盾',
  },
  {
    value: '生存竞争类矛盾',
    gloss: '规则限制下的竞赛排名、名额争夺、情敌对抗或末日求生竞争引发的矛盾',
  },
  { value: '虚荣恩怨类矛盾', gloss: '误会蒙羞、旧怨新仇、面子争胜或嫉妒陷害引发的矛盾' },
  { value: '阵营观念类矛盾', gloss: '正邪对立、三观分歧、派系立场或核心理念针锋相对引发的矛盾' },
  { value: '阶级社会类矛盾', gloss: '身份、种族、阶层、血统与实力不平等导致的剥削压迫与反抗矛盾' },
  { value: '现实道德类矛盾', gloss: '背叛欺骗、分配不公、滥用私权或违背信任与伦理底线引发的矛盾' },
] as const;

// ── 八类阻碍困境（story_unit.anti_block_lock.obstacle_category，写作思维原理 :188-202）──
export const OBSTACLE_CATEGORY_VOCAB = [
  {
    value: '人为暴力阻碍',
    gloss: '敌方动用武力或强权手段（追杀、围堵、压迫、绑架等）迫使主角陷入绝境',
  },
  {
    value: '人为谋略阻碍',
    gloss: '敌方设局下套（栽赃、收买、内奸、离间等）在既有规则下精准卡死主角',
  },
  {
    value: '规则限制阻碍',
    gloss: '敌方凭强权或超凡能力施加硬性规则限制（倒计时、领域封锁、禁制条件等）',
  },
  {
    value: '自然场景阻碍',
    gloss: '极端天气、险恶地形、灾疫或气候时令等自然环境阻碍（宜提前埋伏笔）',
  },
  { value: '社会规则阻碍', gloss: '习俗约束、资源垄断、丛林法则或群体歧视等隐性社会潜规则阻碍' },
  {
    value: '阶层规则阻碍',
    gloss: '上级、长老、组织纪律或强制命令与主角个人目标/自由意志冲突的束缚',
  },
  {
    value: '前提不足阻碍',
    gloss: '已有破局思路但实力、情报、道具、证据或时间准备尚不充分导致的卡点',
  },
  {
    value: '内心自身阻碍',
    gloss: '心理阴影、心灵创伤、旧伤复发或自我怀疑等源自自身状态的内在阻碍',
  },
] as const;

// ── 十六类破局解法来源（12 能力解法 + 4 信息解法，story_unit.anti_block_lock.solution_source，写作思维原理 :208-242）──
export const CAPABILITY_SOLUTION_SOURCE_VOCAB = [
  { value: '能力·元素控制', gloss: '金木水火土、风雷冰光暗等属性异能与招式正面压制或属性克制破局' },
  {
    value: '能力·精神控制',
    gloss: '时空、精神意念、读心、预知、位移或精神干扰等隐蔽/非常规手段破局',
  },
  { value: '能力·自身加强', gloss: '炼体防御、免疫抗性、极速回复或属性暴涨正面硬撼危机破局' },
  { value: '能力·技能功法', gloss: '武技、身法、瞳术、剑诀等专精招式以巧破力击败强敌' },
  { value: '能力·装备工具', gloss: '武器、法宝、阵法、符箓、丹药或精良器具等外物装备手段破局' },
  { value: '能力·异体控制', gloss: '神兽灵宠、分身、傀儡、机甲、召唤物或受控单位协同破局' },
  {
    value: '能力·万能系统',
    gloss: '面板系统、附身导师、重生预知或轮回先知等万能型金手指打开捷径破局',
  },
  {
    value: '能力·外挂技能',
    gloss: '针对特定职业/赛道的专精外挂（如加速培育、透视鉴定、极速学习）精准破局',
  },
  { value: '能力·成长神器', gloss: '可吞噬进化、持续升阶的本命神器或成长型底牌蓄力越级翻盘' },
  { value: '能力·潜力人物', gloss: '提前结交或扶持低谷期天才/潜力盟友，在关键时刻回报破局' },
  { value: '能力·合作势力', gloss: '借稀缺交易、互利结盟或解围人情调动友好势力资源破局' },
  { value: '能力·高位人物', gloss: '因潜力、价值或渊源赢得上位强者/大人物侧目并获得关键援手' },
] as const;

export const INFO_SOLUTION_SOURCE_VOCAB = [
  {
    value: '信息·目标信息',
    gloss: '摸清对手弱点、癖好、地位把柄或虚弱期等关键底细，以弱胜强精准打击',
  },
  { value: '信息·线索信息', gloss: '搜集遗留物品、异常痕迹、证据或关键证人，串联伏笔当众揭穿破局' },
  { value: '信息·行动信息', gloss: '查明行动者与参与方的真实动向和路线，截胡破坏敌方关键行动' },
  {
    value: '信息·主谋信息',
    gloss: '洞察幕后主谋的真实目的、人脉布局与实时轨迹，反客为主设局智斗反杀',
  },
] as const;

export const SOLUTION_SOURCE_VOCAB = [
  ...CAPABILITY_SOLUTION_SOURCE_VOCAB,
  ...INFO_SOLUTION_SOURCE_VOCAB,
] as const;

// ── 九类读者高频代入欲望快选（creative_brief.reader_desire_substitute 灵感先验，写作思维原理 :135-148）──
export const READER_DESIRE_SUBSTITUTE_PRESETS = [
  {
    value: '生存欲望',
    gloss: '生理需求——身处追杀、陷害、绝境或倒计时危机时绝境求生、化险为夷的紧张代入',
  },
  {
    value: '需求贪欲',
    gloss: '安全需求——获取稀缺宝物、财富、庇护所、核心资源或更高地位的占有与安全感满足',
  },
  {
    value: '情感欲望',
    gloss: '爱与归属——守护挚爱亲友、兑现羁绊承诺、双向奔赴或弥补遗憾的情感共鸣',
  },
  {
    value: '个人价值表现欲',
    gloss: '尊重需求——打破轻视质疑，做到「别人不会我会、别人不行我行」的人前显圣与扬眉吐气',
  },
  {
    value: '社会价值表现欲',
    gloss: '自我实现——力挽狂澜带领集体翻盘、成为领袖希望或觉醒真理的宏大认同感',
  },
  {
    value: '工具欲',
    gloss: '外在工具——面临难关时寻获精妙装备、秘术、帮手或破局巧器的筹备与解题快感',
  },
  {
    value: '神器欲',
    gloss: '超凡力量——执掌逆天外挂、法则权柄或奇思妙想超凡能力横扫阻碍的幻想掌控感',
  },
  {
    value: '求知欲',
    gloss: '未知渴望——遭遇反常行为、诡异规则或惊天谜团时层层剥茧追查真相的好奇驱动',
  },
  {
    value: '掌控欲',
    gloss: '符合预期——在智斗博弈、商战权谋或战争布局中算无遗策、步步兑现预期的运筹快感',
  },
] as const;

// ── formatNarrativeEnumGuide（纯函数，静态，零依赖）──
export function formatNarrativeEnumGuide(): string {
  const formatEntries = (vocab: ReadonlyArray<{ value: string; gloss: string }>): string =>
    vocab.map((entry) => `${entry.value}：${entry.gloss}`).join('\n');

  return [
    '【叙事枚举词表（先验，可超出——按词表值起步，也可自造更精确的值）】',
    '',
    '【场·结果类型 outcomeType】本场主角主动尝试的得/失/逆转：',
    formatEntries(OUTCOME_TYPE_VOCAB),
    '',
    '【场·张弛角色 pacingRole】本场在节奏曲线中的张弛角色：',
    formatEntries(PACING_ROLE_VOCAB),
    '',
    '【线·叙事单元 mice_type】该线的叙事单元类型 + 怎样才算收束：',
    formatEntries(MICE_TYPE_VOCAB),
    '',
    '【情节模式 plot_mode（9类主篇幅承载器）】围绕核心卖点换花样展开的交互模式：',
    formatEntries(PLOT_MODE_VOCAB),
    '',
    '【功能人物 functionalRole（8类剧情推动角色）】按剧情功能配置角色职责：',
    formatEntries(FUNCTIONAL_CHARACTER_ROLE_VOCAB),
    '',
    '【人物刻画四级 characterTier】按戏份权重分配刻画预算防前缀膨胀：',
    formatEntries(CHARACTER_DEPTH_TIER_VOCAB),
    '',
    '【人设打造抓手 personaApproach】快速立住鲜明角色记忆与化学反应：',
    formatEntries(PERSONA_APPROACH_VOCAB),
    '',
    '【社会权力生存规则 power_regime】决定当前地图获取目标的合法手段与阻碍形态：',
    formatEntries(POWER_REGIME_VOCAB),
    '',
    '【势力叙事生态位 narrativeRole】按对主角的叙事功能划分势力定位：',
    formatEntries(ORGANIZATION_NARRATIVE_ROLE_VOCAB),
    '',
    '【五族二十二子型剧情线 line_function】控制长篇主副线衔接、前提扩充与节奏喘息：',
    formatEntries(PLOT_LINE_FUNCTION_VOCAB),
    '',
    '【三族九类转折机制 twistMechanism】符合逻辑又突破读者预期的情绪抬升引擎：',
    formatEntries(TWIST_MECHANISM_VOCAB),
    '',
    '【高潮反推范式 climaxBuildMode】从开局逆向蓄势高潮的三大结构方法：',
    formatEntries(CLIMAX_BUILD_MODE_VOCAB),
    '',
    '【结局反馈四重奏 payoffSettlement】高潮解决后的四维收获参考（按本场味型精选 1–2 项写透即可，避免场场四选全满套路化）：',
    formatEntries(PAYOFF_SETTLEMENT_VOCAB),
    '',
    '【八类矛盾事件 conflict_category】点燃主角与读者情绪共鸣及欲望动力的矛盾来源：',
    formatEntries(CONFLICT_CATEGORY_VOCAB),
    '',
    '【八类阻碍困境 obstacle_category】叠加真实阻力与情绪蓄压的阻碍类型：',
    formatEntries(OBSTACLE_CATEGORY_VOCAB),
    '',
    '【十六类破局解法 solution_source（12能力+4信息）】与阻碍配对防卡文、防机械降神的破局来源：',
    formatEntries(SOLUTION_SOURCE_VOCAB),
    '',
    '【九类读者代入欲望 reader_desire_substitute】读者借主角代偿体验的核心欲望灵感快选：',
    formatEntries(READER_DESIRE_SUBSTITUTE_PRESETS),
  ].join('\n');
}
