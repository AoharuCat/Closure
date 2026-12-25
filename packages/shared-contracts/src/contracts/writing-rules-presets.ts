import {
  STYLE_STAGE_SLOTS,
  whiteBoxStyleCardSchema,
  type BookDistributionProfile,
  type FiveStageStyleConfig,
  type StyleStageSlot,
  type WhiteBoxStyleCard,
  type WritingPreset,
  type WritingRulesConfig,
} from './writing-rules';

// ── 五段式白盒文风套件（12 套 × 5 槽）与 9 套章名预设 SSoT；兼容旧项目 suiteId 别名解析。 ──

export interface BuiltInStyleSuite {
  readonly suiteId: string;
  /** Agent 兼容中文名（与 `suiteName` 一致） */
  readonly name: string;
  /** UI 兼容中文名 */
  readonly suiteName: string;
  readonly suiteNameEn: string;
  /** Agent 兼容详细描述 */
  readonly description: string;
  /** UI 兼容一句短签 */
  readonly tagline: string;
  readonly taglineEn: string;
  readonly genreTags: readonly string[];
  readonly isAdultR18Only: boolean;
  /** 与全系统 `adultOnly` 字段口径对齐的同义布尔值 */
  readonly adultOnly: boolean;
  readonly cards: Readonly<Record<StyleStageSlot, WhiteBoxStyleCard>>;
}

/** Agent 侧向后兼容别名 */
export type StyleSuiteDefinition = BuiltInStyleSuite;

export interface CompileStyleSlotOptions {
  /** 当前章节或卷是否允许加载 R18 专属风格卡（纯 R18 项目或 12.5 内部解限章为 true） */
  allowAdult?: boolean;
  /** 正篇章节序号（1-based）；第①开局槽默认仅在总纲规划或前 3 章注入，第 4 章起自动静默为 0 字节 */
  chapterOrdinal?: number;
  /** 是否处于整书总纲规划阶段 */
  isOutlinePlanning?: boolean;
}

export interface BuiltInTitlePreset {
  /** UI 主键（与 `presetCardId` 同值） */
  readonly presetId: string;
  /** Agent / Outline QuickCard 主键（与 `presetId` 同值） */
  readonly presetCardId: string;
  readonly label: string;
  readonly labelEn: string;
  readonly patternHint: string;
  readonly promptDirective: string;
  /** 统一规范样题（与 `sampleTitles` / `defaultSamples` 保持完全一致，消除双源漂移） */
  readonly examples: readonly string[];
  readonly sampleTitles: readonly string[];
  readonly defaultSamples: readonly string[];
  readonly isAdultR18Only: boolean;
  readonly adultOnly: boolean;
}

function makeCard(
  suiteId: string,
  slot: StyleStageSlot,
  label: string,
  isAdultR18Only: boolean,
  actionDirectives: readonly string[],
  antiPatterns: readonly string[],
): WhiteBoxStyleCard {
  return Object.freeze(
    whiteBoxStyleCardSchema.parse({
      cardId: `${suiteId}:${slot}`,
      slot,
      label,
      sourceSuiteId: suiteId,
      isAdultR18Only,
      actionDirectives: [...actionDirectives],
      antiPatterns: [...antiPatterns],
      userCustomized: false,
    }),
  );
}

interface RawSuiteCardInput {
  label: string;
  actionDirectives: readonly string[];
  antiPatterns: readonly string[];
}

function defineSuite(input: {
  suiteId: string;
  suiteName: string;
  suiteNameEn: string;
  description: string;
  tagline: string;
  taglineEn: string;
  genreTags: readonly string[];
  isAdultR18Only: boolean;
  cards: Record<StyleStageSlot, RawSuiteCardInput>;
}): BuiltInStyleSuite {
  const cards = {} as Record<StyleStageSlot, WhiteBoxStyleCard>;
  for (const slot of STYLE_STAGE_SLOTS) {
    const def = input.cards[slot];
    cards[slot] = makeCard(
      input.suiteId,
      slot,
      def.label,
      input.isAdultR18Only,
      def.actionDirectives,
      def.antiPatterns,
    );
  }
  return Object.freeze({
    suiteId: input.suiteId,
    name: input.suiteName,
    suiteName: input.suiteName,
    suiteNameEn: input.suiteNameEn,
    description: input.description,
    tagline: input.tagline,
    taglineEn: input.taglineEn,
    genreTags: Object.freeze([...input.genreTags]),
    isAdultR18Only: input.isAdultR18Only,
    adultOnly: input.isAdultR18Only,
    cards: Object.freeze(cards),
  });
}

/**
 * 唯一权威 12 套五环节白盒风格套件（12 套 × 5 槽 = 60 张具象镜头动作卡）：
 * - 套卡 01–10：全年龄网文核心与精品赛道（`isAdultR18Only: false`）
 * - 套卡 11–12：纯 R18 / 12.5 内部解限章专属套卡（`isAdultR18Only: true`）
 * 单卡编译严格 <= 250 字，纯叙事分镜与感官技法。
 */
export const BUILT_IN_STYLE_SUITES: readonly BuiltInStyleSuite[] = Object.freeze([
  defineSuite({
    suiteId: 'suite-01-urban-power-slap',
    suiteName: '都市强节奏·反差兑现',
    suiteNameEn: 'Urban Fast-Paced Reversal',
    description:
      '聚焦现实利益落差、干脆反击与明确信息差兑现，适合都市逆袭、职场商战、文娱与快节奏爽文。',
    tagline: '三段进冲突 · 利益可视化 · 当场兑现爽感',
    taglineEn: 'Immediate friction · Visible stakes · Crisp payoff',
    genreTags: ['都市', '爽文', '职场', '逆袭', '文娱', '商战', '神豪'],
    isAdultR18Only: false,
    cards: {
      opening: {
        label: '都市开局·利益失衡切入',
        actionDirectives: [
          '首段直接落入具体利益交割或当众轻视现场，300字内亮出主角破局端倪与当前困局。',
          '用价码、合同条款或席位排序等硬细节显影地位差，替代空口解释背景。',
          '前三章每章末尾兑现一次局部认知反转，把更大看点留作下一章钩子。',
        ],
        antiPatterns: ['慢热回忆童年铺垫', '路人排队惊叹吹捧'],
      },
      arcTree: {
        label: '都市卷纲·利益递进台阶',
        actionDirectives: [
          '每卷围绕单一核心资源盘设计「受压试探→暗线布局→公开掀桌→更高维入局」四拍递进。',
          '配角行动必须绑定各自盘算与利益诉求，禁止无动机纯工具人挑衅。',
          '卷末结算须同时刷新主角可调动资源与新对手警戒线。',
        ],
        antiPatterns: ['同质化换地图重复打脸', '反派无逻辑强行降智'],
      },
      chapterTitle: {
        label: '都市章名·直给冲突与反转',
        actionDirectives: [
          '直白亮出本章核心博弈、反转或打脸看点，口语利落。',
          '允许问号或感叹号带出情绪，一眼看懂想点进去。',
          '不提前剧透最终胜负结果，也不硬拼无趣名词串。',
        ],
        antiPatterns: ['第X章：震惊全场', '空洞金融套词与堆砌名词串'],
      },
      proseNarrative: {
        label: '都市正文·利落短句交锋',
        actionDirectives: [
          '交锋场面用短句对白配手部动作（推合同、看表、按灭屏幕）推进压迫感。',
          '旁观者反应只取1至2个利益相关方的细微失态，不写群体弹幕式喧哗。',
          '关键反击前先压半拍沉默或常规客套，让落槌瞬间反差更脆。',
        ],
        antiPatterns: ['长篇大论空谈训话', '连串感叹号渲染震惊'],
      },
      polishRevision: {
        label: '都市润色·删水提速刀法',
        actionDirectives: [
          '删去人物说话前的心理复盘解释，让潜台词直接挂在动作停顿上。',
          '将模糊形容词替换为可感知的现场排场与器物细节。',
          '压缩过渡转场套话，保持段落首句即推进新动作或新信息。',
        ],
        antiPatterns: ['同义词堆砌凑字数', '总结陈词式段尾升华'],
      },
    },
  }),
  defineSuite({
    suiteId: 'suite-02-weird-rules-taboo',
    suiteName: '规则怪谈·民俗异闻冷推演',
    suiteNameEn: 'Weird Rules & Folklore Anomaly',
    description:
      '以日常器物错位、纸人俗谚禁忌与冷静逻辑验证营造脊背发凉感，适合规则怪谈、民俗诡仙与克苏鲁异闻。',
    tagline: '日常裂缝 · 守则悖论 · 民俗烟火冷惊悚',
    taglineEn: 'Everyday uncanny · Rule paradoxes · Deadpan folklore dread',
    genreTags: ['规则怪谈', '民俗', '志怪', '克苏鲁', '灵异', '异闻'],
    isAdultR18Only: false,
    cards: {
      opening: {
        label: '怪谈开局·日常细微违和',
        actionDirectives: [
          '从熟悉日常空间或乡野忌讳切入，第一页抛出清晰却反常识的规则告示或行规。',
          '先写感官捕捉的物理异常（钟表倒跳、纸灰潮气），后写角色冷静核对。',
          '首章结尾停在两条规则互相矛盾或异常露头的抉择瞬刻。',
        ],
        antiPatterns: ['开篇直接跳脸血浆惊吓', '冗长世界观百科导读'],
      },
      arcTree: {
        label: '怪谈卷纲·守则剥笋与因果',
        actionDirectives: [
          '副本按「表层守则试错→发现被篡改条款→逆推污染源→借规则漏洞破局」排布。',
          '每次代价与折损必须源自已知规则误读或盲区，确保事后逻辑可复盘。',
          '通关奖励中埋入连接主世界异变或前情因果的实物线索。',
        ],
        antiPatterns: ['机械套用红衣女鬼模板', '靠机械降神强行免疫规则'],
      },
      chapterTitle: {
        label: '怪谈章名·日常违和与冷惊悚',
        actionDirectives: [
          '用一句平常却让人发毛的话、反常状况或简短禁忌入题。',
          '靠日常里的违和直觉制造寒意，不直接写恐怖形容词。',
          '句式随剧情自然切换，避免每章都像档案编号。',
        ],
        antiPatterns: ['固定门牌号或档案编号模板', '恐怖危机降临类空词'],
      },
      proseNarrative: {
        label: '怪谈正文·零尖叫冷观察',
        actionDirectives: [
          '越接近异常越压低修辞温度，像实验记录一样白描声音、光源与器物触感。',
          '角色推理通过试探动作（划火柴、投硬币、对表）验证，不空转脑内独白。',
          '限制呼吸急促、冷汗直冒等套路生理词，用指节发白等微动作代偿紧张。',
        ],
        antiPatterns: ['一惊一乍连篇感叹号', '全知旁白提前剧透真假规则'],
      },
      polishRevision: {
        label: '怪谈润色·去形容词留冷意',
        actionDirectives: [
          '剔除诡异、阴森、恐怖等直接定性词，还原为具体光线色温与反常静默。',
          '核查角色当前情报边界，删去未获线索却提前猜中真相的上帝视角语句。',
          '收紧句尾节奏，让异常画面在陈述句句号处戛然而止。',
        ],
        antiPatterns: ['强行煽情拔高主题', '直白科普底层原理破坏留白'],
      },
    },
  }),
  defineSuite({
    suiteId: 'suite-03-classical-xianxia-dao',
    suiteName: '硬核玄幻仙侠·问道与因果',
    suiteNameEn: 'Hardcore Xuanhuan & Classical Xianxia',
    description:
      '兼顾山海古雅气韵与硬核修炼因果账，境界压迫靠器物感应与手艺拆解显影，适合玄幻、仙侠、修真与武侠。',
    tagline: '山海气象 · 硬核因果 · 斗法重势与留白',
    taglineEn: 'Mountain-sea grandeur · Karmic stakes · Poised combat craft',
    genreTags: ['玄幻', '仙侠', '修真', '古典', '武侠', '高武'],
    isAdultR18Only: false,
    cards: {
      opening: {
        label: '仙侠开局·风物因果入局',
        actionDirectives: [
          '以山门风雪、残碑孤灯或一桩切肤因果旧债切入人物困局，三百字内立住求道执念。',
          '境界高低通过吐纳节奏、周遭草木器物感应侧面显影，不列境界说明书。',
          '前三章给出一条具象可验证的破境切口与对手压迫倒计时。',
        ],
        antiPatterns: ['开篇罗列十几级境界表', '夹杂现代职场与网络黑话'],
      },
      arcTree: {
        label: '仙侠卷纲·道心破境与跨卷因果',
        actionDirectives: [
          '将修为突破与人物心结、宗门利益盘与过往因果偿还深度咬合，拒绝闭关纯刷数值。',
          '每次越级斗法必依赖机制克制或一次性底牌，战后如实结算伤势与资源消耗。',
          '换地图延续旧人脉与上界投影，重要法器与人物皆有来处与归途。',
        ],
        antiPatterns: ['换地图即清零前卷因果', '斗法写成技能报菜名对轰'],
      },
      chapterTitle: {
        label: '仙侠章名·利落点题与气韵',
        actionDirectives: [
          '用2至8字干脆短语点出修炼事件、交锋或山门境遇。',
          '顺口有劲，兼具画面指向与余韵，保持清隽自然的古风节奏。',
          '不生造拗口伪古风，也不混入违和现代词。',
        ],
        antiPatterns: ['生造矫情伪古风', '空洞战天斗地口号'],
      },
      proseNarrative: {
        label: '仙侠正文·清隽白话配斗法实感',
        actionDirectives: [
          '以干净洗练的浅近白话垫底，点缀精准古典动词，有古意而不晦涩。',
          '斗法重写身法距离、气机牵引、发力代价与胜负分际的一瞬留白。',
          '对白惜字如金，称谓礼数与弦外之音严格贴合身份辈分。',
        ],
        antiPatterns: ['出现概率基因性价比等现代词', '堆砌空洞四字骈文辞藻'],
      },
      polishRevision: {
        label: '仙侠润色·涤除网游味凝气韵',
        actionDirectives: [
          '排查并替换冷却时间、暴击、能量条等网游词与现代流行语，守护古典纯度。',
          '删去喊口号式抒情，把悲喜藏进擦剑、添茶、回望等细微动作。',
          '调匀长短句呼吸节奏，确保大战收尾落于余韵画面。',
        ],
        antiPatterns: ['煽情段落连排排比句', '设定复读打断意境流动'],
      },
    },
  }),
  defineSuite({
    suiteId: 'suite-04-hardboiled-noir-suspense',
    suiteName: '冷硬刑侦·心理悬疑白描',
    suiteNameEn: 'Hardboiled Crime & Psychological Noir',
    description: '克制干练的硬汉派摄影机视点，重物证链条、审讯微反应、时间线咬合与潮湿城市质感。',
    tagline: '冷峻机位 · 潜台词锋刃 · 证物链互证',
    taglineEn: 'Cool camera · Razor subtext · Tight evidence chain',
    genreTags: ['悬疑', '刑侦', '推理', '冷硬', '罪案'],
    isAdultR18Only: false,
    cards: {
      opening: {
        label: '刑侦开局·物证反常切口',
        actionDirectives: [
          '直接降落在案发现场或问询室的反常物证细节上，不写冗长天气抒情开头。',
          '通过老练调查员的职业动作（戴手套、看鞋印泥渍、核对盲区）自然立住专业感。',
          '首章抛出表面闭合却有一处时间线死结的疑点。',
        ],
        antiPatterns: ['侦探开场自我吹嘘智商', '毫无根据灵光一闪破案'],
      },
      arcTree: {
        label: '刑侦卷纲·多线证词交叉锁死',
        actionDirectives: [
          '按「表象嫌疑人→不在场证明崩塌→旧案暗线并案→动机与物证双互证」排布。',
          '每次走访审讯必须产出可验证的新线索或推翻旧假设，信息获取必有博弈。',
          '反转建立在已公平展示给读者的细节重解之上。',
        ],
        antiPatterns: ['凶手临终强行万字自白', '关键线索对读者恶意隐瞒'],
      },
      chapterTitle: {
        label: '刑侦章名·疑点直击与冷悬念',
        actionDirectives: [
          '抓住谎言、反常细节或审讯破绽直戳好奇心，冷峻克制。',
          '绝不提前点名真凶或泄露反转底牌，一句挑起悬念。',
          '长短句自然交替，不写机械清单式的证物编号。',
        ],
        antiPatterns: ['第N枚证物等机械拼盘', '真相大白的一天'],
      },
      proseNarrative: {
        label: '刑侦正文·摄影机零度外显',
        actionDirectives: [
          '坚持外部行为观察：写证人掐烟头力度、视线回避方向，不直接贴心理标签。',
          '环境描写服务于光线、气味、湿度与空间动线，兼具还原与压迫氛围。',
          '审讯交锋以问答节奏错位取胜，答非所问处即为破绽。',
        ],
        antiPatterns: ['大段煽情心理剖析', '上帝视角全知剧透嫌疑人'],
      },
      polishRevision: {
        label: '刑侦润色·削脂去油校物证',
        actionDirectives: [
          '砍掉多余副词与主观抒情句，让准确动词和具象名词直接发力。',
          '复核时间轴、左右手习惯、空间距离与视听边界，消灭逻辑硬伤。',
          '章尾定格在冷硬画面或未响完的电话铃声上。',
        ],
        antiPatterns: ['结尾升华人生哲理', '旁白替读者总结案情'],
      },
    },
  }),
  defineSuite({
    suiteId: 'suite-05-light-novel-ensemble',
    suiteName: '轻小说二次元·群像吐槽互动',
    suiteNameEn: 'Light-Novel Ensemble & Agile Fantasy',
    description:
      '鲜明角色声纹、二次元分镜感与冷热反差吐槽，适合轻小说、综漫同人、恋爱修罗场与幻想群像轻喜剧。',
    tagline: '高辨识声口 · 灵动跳跃感 · 鲜活角色火花',
    taglineEn: 'Distinct character voices · Snappy banter · Vivid chemistry',
    genreTags: ['轻小说', '二次元', '群像', '综漫救赎', '恋爱修罗场', '同人', '轻松搞笑'],
    isAdultR18Only: false,
    cards: {
      opening: {
        label: '轻小开局·鲜活人设碰撞',
        actionDirectives: [
          '开场三句对白加标志性小动作立住核心搭档的性格反差与相处模式。',
          '把世界观设定拆进日常荒诞小事或斗嘴吐槽里，绝不抛设定集讲义。',
          '首章用一场小规模突发闹剧引出真正的主线危机或宿命节点。',
        ],
        antiPatterns: ['沉闷冗长的创世史开篇', '全员声口干瘪如出一辙'],
      },
      arcTree: {
        label: '轻小卷纲·欢脱铺垫与高燃反差',
        actionDirectives: [
          '松紧交替：前半卷靠日常互动埋设怪癖与伏笔道具，危机时化为破局绝杀。',
          '群像戏保证在场伙伴各有独立算盘与高光分工，不沦为主角单口背景板。',
          '高潮切回极度认真的热血或温柔笔触，用冷热反差打出强记忆点。',
        ],
        antiPatterns: ['无主线推进的纯水日常', '危机时刻强行插烂梗'],
      },
      chapterTitle: {
        label: '轻小章名·吐槽反差与活人感',
        actionDirectives: [
          '支持「关于我……」「开局……」、括号玩梗与直球吐槽入题。',
          '可短至2至4字利落点题，也可拉长至20多字整活，活人感优先。',
          '紧扣本章核心乌龙、反差或转折，避免无聊公文梗。',
        ],
        antiPatterns: ['老气横秋的套路四字词', '过时公文梗或陈年老段子'],
      },
      proseNarrative: {
        label: '轻小正文·分镜画面配精准吐槽',
        actionDirectives: [
          '用定格动作与表情错位制造笑点，吐槽精准短促、一击即收。',
          '严格区分每位角色的句长、用词洁癖与口癖，遮名即可辨人。',
          '转入正经战斗或真心剖白时果断收起插科打诨，拉开情绪张力。',
        ],
        antiPatterns: ['不分场合烂梗刷屏', '大段无换行密集文字砖'],
      },
      polishRevision: {
        label: '轻小润色·提纯声纹去油滑',
        actionDirectives: [
          '删去超时效三次元烂梗与旁白括号注水，保留角色原生幽默。',
          '调整对话与动作穿插比例，避免连续十几行裸引号漂浮。',
          '删去解释笑点的多余旁白，让包袱停在最响的一拍。',
        ],
        antiPatterns: ['作者跳出文本唠嗑', '语气助词啊啊啊泛滥'],
      },
    },
  }),
  defineSuite({
    suiteId: 'suite-06-delicate-romance-tension',
    suiteName: '现代甜宠与古言宿命拉扯',
    suiteNameEn: 'Delicate Romance Tension & Court Push-Pull',
    description:
      '拒绝工业糖精，兼顾现代三餐四季细腻心动与古言礼制潜台词宿命博弈，严守情感升温里程碑。',
    tagline: '分寸试探 · 潜台词拉扯 · 细节藏糖不油腻',
    taglineEn: 'Measured push-pull · Unspoken subtext · Grounded affection',
    genreTags: [
      '言情',
      '甜宠',
      '现代言情',
      '古言',
      '宅斗权谋',
      '追妻火葬场',
      '穿书吃瓜',
      '快穿',
      '治愈',
    ],
    isAdultR18Only: false,
    cards: {
      opening: {
        label: '情感开局·近距失衡切入',
        actionDirectives: [
          '从一顿热饭、雨夜屋檐、顺手留下的热饮或打破常规的视线交汇切入自然交集。',
          '立住双方各自独立的生活重心与性格防线，好感或交锋从具体小事生根。',
          '保持清爽边界感，不写一见面就莫名其妙倾家荡产宠溺。',
        ],
        antiPatterns: ['工业糖精强行壁咚开场', '开篇贴标签喊他超爱'],
      },
      arcTree: {
        label: '情感卷纲·防线松动与双线咬合',
        actionDirectives: [
          '按「克制试探→共历风波→防线失守一角→双向确认」层层升温，严守阶段锁。',
          '事业/宅斗博弈与关系演进绑在同一处得失上：每破一局，信任或裂痕必进一寸。',
          '摩擦源自真实性格差异或立场冲突，拒绝强行不长嘴的人工误会。',
        ],
        antiPatterns: ['工具人恶毒配角排队送助攻', '感情进度忽冷忽热跳级'],
      },
      chapterTitle: {
        label: '情感章名·心动拉扯与网感短句',
        actionDirectives: [
          '用活人称呼、直白情绪词或暧昧拉扯瞬间入题，清爽自然。',
          '短促好读，一眼带出双方距离感变化与暗藏偏爱。',
          '拒绝古早文青腔和油腻霸总口号。',
        ],
        antiPatterns: ['霸道王爷狠狠爱', '古早文青腔端着写景'],
      },
      proseNarrative: {
        label: '情感正文·微动作与言行反差',
        actionDirectives: [
          '把心动藏在递伞倾斜角度、顺手添水、衣袖垂落与慢半拍指尖停顿里。',
          '嘴上客套周全、动作却诚实偏向对方，用三分明说七分留白留足张力。',
          '亲近试探写耳根发热、视线错开与呼吸分寸，水到渠成不油腻。',
        ],
        antiPatterns: ['邪魅一笑三分凉薄套话', '空喊好甜好心动无细节'],
      },
      polishRevision: {
        label: '情感润色·去油留温护语境',
        actionDirectives: [
          '剔除油腻自恋台词、夸张外貌套词与说明书式心理剖析，把情绪交给动作。',
          '古言题材排查现代科学词汇，现代题材打磨生活器物的声音与气味质感。',
          '章末留在余温未散的眼神、安静温存画面或未发出的消息上。',
        ],
        antiPatterns: ['排比抒情咏叹调', '旁白按头替读者感动'],
      },
    },
  }),
  defineSuite({
    suiteId: 'suite-07-mundane-slice-of-life-fireworks',
    suiteName: '年代市井·种田基建与严肃质感',
    suiteNameEn: 'Slice-of-Life, Kingdom Building & Literary Grounding',
    description:
      '重柴米油盐器物肌理、四时生计营生与鲜活群像烟火气，适合年代、种田基建、家族经营与现实文学。',
    tagline: '器物食味质感 · 踏实营生日常 · 平淡见真章',
    taglineEn: 'Tactile craft & hearth · Grounded livelihood · Literary restraint',
    genreTags: ['种田', '年代', '现实', '日常', '家族修仙', '基建', '严肃文学'],
    isAdultR18Only: false,
    cards: {
      opening: {
        label: '烟火开局·灶火生计切入',
        actionDirectives: [
          '从一顿热饭、一门手艺工序或一桩紧迫的家计营生切入具体现场。',
          '用院落物件磨损、时令风物与家人说话口吻自然立住时代或乡土肌理。',
          '首章给出小切口可验证目标（盘活摊子、度过春荒、守住灵田），踏实抓人。',
        ],
        antiPatterns: ['悬浮脱离柴米油盐常识', '开篇堆砌大段百科资料'],
      },
      arcTree: {
        label: '烟火卷纲·四时营生稳步兴家',
        actionDirectives: [
          '顺应四时时令、集市买卖、工坊产线与手艺精进节奏稳步拓开版图。',
          '邻里族人各有算盘亦有温情，拒绝非黑即白的极品亲戚连环闹剧。',
          '每一步生活改善皆有实打实的劳作工序与收支来处支撑。',
        ],
        antiPatterns: ['无视生产力条件凭空暴富', '一卷内重复三次同类吵架'],
      },
      chapterTitle: {
        label: '烟火章名·朴实生活与营生短题',
        actionDirectives: [
          '用家常事、具体手艺、时令变化或人物称呼2至6字自然点题。',
          '接地气、读起来有生活温度，不往标题里硬拼冷僻物件。',
          '避免浮夸营销号标题和流水账式对账名目。',
        ],
        antiPatterns: ['震惊全村的操作', '地点时段加数字物品的长拼盘'],
      },
      proseNarrative: {
        label: '烟火正文·五感白描与克制深情',
        actionDirectives: [
          '写活油锅滋啦、面团筋道、木屑松香与蒸汽模糊眼镜等具体五感肌理。',
          '人物情感融在多盛一勺汤、顺手修板凳等举动里，克制而有余韵。',
          '对白带鲜活市井生活气，长短句自然呼吸。',
        ],
        antiPatterns: ['矫情文艺腔俯视普通人', '现代预制概念套写传统手艺'],
      },
      polishRevision: {
        label: '烟火润色·校物价常识留余味',
        actionDirectives: [
          '核验物价、时令作物、器物形制与收支数字前后一致不穿帮。',
          '删去刻意拔高的议论总结句，保留生活本真的余味。',
          '确保每章既有踏实烟火细节，又有清晰的生计或关系微推进。',
        ],
        antiPatterns: ['流水账罗列无焦点琐事', '违背时代语境的现代热词'],
      },
    },
  }),
  defineSuite({
    suiteId: 'suite-08-infinite-tactical-game',
    suiteName: '无限流智斗·游戏竞技与战术博弈',
    suiteNameEn: 'Infinite-Flow Mind Games & Tactical Arena',
    description:
      '高密度信息博弈、倒计时副本、刚体动作分镜与冷却资源约束，适合无限流、系统流、游戏电竞与体育竞技。',
    tagline: '悬念博弈 · 刚体战术分镜 · 绝境资源翻盘',
    taglineEn: 'Hidden-card bluffs · Crisp tactical choreography · Clutch reversals',
    genreTags: ['无限流', '智斗', '生存游戏', '游戏', '体育', '系统流', '烧脑智斗'],
    isAdultR18Only: false,
    cards: {
      opening: {
        label: '博弈开局·倒计时高压入场',
        actionDirectives: [
          '开场直接落入明确时限、胜负规则与淘汰代价的高压博弈场或赛场局点。',
          '用一次低成本试探摸清核心机制，三言两语勾勒同场者的立场与信任裂痕。',
          '首章末尾抛出隐藏胜利条件与表层任务的尖锐冲突。',
        ],
        antiPatterns: ['超长新手村系统说明书', '主角开局全知全能剧透'],
      },
      arcTree: {
        label: '博弈卷纲·明暗双线智斗互证',
        actionDirectives: [
          '每场副本或赛事建构「明面规则题+暗面心理博弈题」，破局须双锁同解。',
          '能力与战术受冷却、体能、地形与代价约束，越有限制越显精妙。',
          '结算奖励精简聚焦核心体系，同步推进幕后真相线索。',
        ],
        antiPatterns: ['技能道具写后即忘', '临场口胡新技能机械爆种'],
      },
      chapterTitle: {
        label: '博弈章名·局点悬念与破局短句',
        actionDirectives: [
          '点出副本机制、胜负危机或反杀转折，短促带劲。',
          '绝不暴露内鬼身份或最终胜负，保留读者同步推理快感。',
          '字数干净利落，不写冗长副标题解释。',
        ],
        antiPatterns: ['最终BOSS大决战（一）', '反复堆砌筹码或底牌套词'],
      },
      proseNarrative: {
        label: '博弈正文·动作推演双线并进',
        actionDirectives: [
          '把推演拆进移动、换眼色与道具交接中，边动边算绝不站桩开会。',
          '动作戏写清站位、距离、掩体、受力反馈与视野盲区，拒绝瞬移穿模。',
          '反转揭晓只回闪最致命的1至2处前文伏笔细节，干净利落。',
        ],
        antiPatterns: ['打斗中途站桩解说五百字', '直接背诵属性面板流水账'],
      },
      polishRevision: {
        label: '博弈润色·锁信息差与消耗核对',
        actionDirectives: [
          '严查各角色当前情报清单，杜绝跨视角信息偷跑。',
          '核对弹药、体力、冷却回合与负伤部位前后连续一致。',
          '章末卡在翻盘前半秒或计策落地的瞬刻。',
        ],
        antiPatterns: ['反派话多死于自曝', '重伤下一秒满血乱跳'],
      },
    },
  }),
  defineSuite({
    suiteId: 'suite-09-cyber-wasteland-epic',
    suiteName: '硬核科幻·赛博废土与史诗西幻',
    suiteNameEn: 'Hard Sci-Fi, Cyber Wasteland & Epic Fantasy',
    description:
      '融合高科技低生活金属颗粒感、废土生存压力与西幻史诗多线群像神秘学，用自然地道中文承载厚重异域肌理。',
    tagline: '厚重异域肌理 · 等价代价法则 · 电影快切群像',
    taglineEn: 'Tactile worldbuilding · Hard-cost laws · Cinematic ensemble',
    genreTags: ['科幻', '赛博朋克', '废土', '末世囤货', '奇幻', '西幻', '幕后马甲'],
    isAdultR18Only: false,
    cards: {
      opening: {
        label: '异域开局·质感切面与危机委托',
        actionDirectives: [
          '用酸雨霓虹、义体杂音或煤气街灯、火漆羊皮契约瞬间锚定异域实感。',
          '开篇切入出了岔子的灰色委托、异常仪式或生存物资交易，处境紧迫直接。',
          '严格锚定单场主视角感官所见，不作全知鸟瞰式背景灌输。',
        ],
        antiPatterns: ['生硬背诵阵营编年史', '伪翻译腔堆砌冗长外文名'],
      },
      arcTree: {
        label: '异域卷纲·多线势力与等价代价',
        actionDirectives: [
          '从底层暗巷异变或边城密信追查起，编织2至3条势力线交错逼近巨企/王国黑箱。',
          '科技义体或神秘学超凡严守等价代价（神经负荷、污染度、物资亏空）。',
          '卷末多线碰撞改写格局，留有冷峻深沉的余味。',
        ],
        antiPatterns: ['轻松推翻巨企当救世主', '多视角散乱拼盘无交集'],
      },
      chapterTitle: {
        label: '异域章名·极简点题与强画面',
        actionDirectives: [
          '用2至8字聚焦1个人物、地标或异常事件，干净耐看。',
          '单一意象直落，留出异域质感与想象空间。',
          '避免冷僻工业词、刻度词与伪翻译腔长拼盘。',
        ],
        antiPatterns: ['生硬工业词拼盘', '佶屈聱牙伪翻译腔长题'],
      },
      proseNarrative: {
        label: '异域正文·地道中文载重工与神秘',
        actionDirectives: [
          '用流畅地道中文承载赛博或西幻风物，零欧化语病与劣质译制片腔。',
          '战斗紧扣后坐力、光学噪点或仪式代价；密谈重写礼仪外壳下的锋利试探。',
          '不同阶层角色拥有截然不同的观察重心与行话词汇库。',
        ],
        antiPatterns: ['滥用代码数字刷屏凑字', '满篇噢我的老天译制腔'],
      },
      polishRevision: {
        label: '异域润色·去翻译腔校交通时延',
        actionDirectives: [
          '剔除冗长定语从句嵌套与违和古风成语，改写为筋骨清晰的中文短句群。',
          '统一专有硬件、序列与地名译名口径，核查信息传递时延与交通逻辑。',
          '确保快节奏交火句群短促如鼓点，视角切换干净不串线。',
        ],
        antiPatterns: ['长篇科普哲学讲义', '同场视角多人脑海乱跳'],
      },
    },
  }),
  defineSuite({
    suiteId: 'suite-10-historical-statecraft',
    suiteName: '历史权谋·朝堂争霸与军事史笔',
    suiteNameEn: 'Historical Statecraft, Court & Military',
    description:
      '钱粮兵甲算度精严，兼顾庙堂奏对机锋、战场后勤推演与乱世民生苍凉，沉稳大气考究时代礼制。',
    tagline: '钱粮兵马实据 · 奏对机锋 · 时代礼制考究',
    taglineEn: 'Real logistics & silver · Courtly subtext · Period authenticity',
    genreTags: ['历史', '权谋', '朝堂争霸', '军事', '战争', '架空历史'],
    isAdultR18Only: false,
    cards: {
      opening: {
        label: '历史开局·乱世政务切肤之困',
        actionDirectives: [
          '落笔于粮仓亏空、漕运断流、溃兵入境或催命调令的切肤实务，瞬间立住生死局。',
          '用服饰官阶、座次礼数、舆图地势与胥役油滑应对铺开时代肌理。',
          '首章破局依仗因地制宜的实策，不搞超越生产力条件的凭空造物。',
        ],
        antiPatterns: ['当朝拍桌怒骂百官毫发无伤', '现代工业黑话直接照搬'],
      },
      arcTree: {
        label: '历史卷纲·钱粮兵政四维筑基',
        actionDirectives: [
          '计策紧扣赋税钱粮、官吏考成、世家利益与军械补给等真实筹码展开。',
          '大战前写清粮道、水文地形、军心与将领嫌隙，胜败皆有据可查。',
          '穿插基层士卒或百姓生活变迁侧面，映照大势兴衰。',
        ],
        antiPatterns: ['无视后勤万里瞬移奔袭', '把老辣权臣枭雄写成草包'],
      },
      chapterTitle: {
        label: '历史章名·干练断事与时局短题',
        actionDirectives: [
          '用2至8字直指政局、兵事、人物动向或关键抉择。',
          '凝练顺口，有分量感但不端架子。',
          '杜绝生僻典故堆砌与轻佻现代网梗。',
        ],
        antiPatterns: ['震惊满朝文武的操作', '晦涩拗口的生造古语'],
      },
      proseNarrative: {
        label: '历史正文·沉稳史笔配战场实感',
        actionDirectives: [
          '奏对密谈讲求言在此而意在彼，借捧茶、奏折留中、炭盆火星烘托局势冷暖。',
          '战争俯仰结合：既有旗语调度全局，也有泥泞甲叶摩擦与弓弦震手近景。',
          '官职、称谓、舆服与度支计量前后严丝合缝。',
        ],
        antiPatterns: ['赋能抓手闭环等职场黑话', '脱离时代常识的降维讲义'],
      },
      polishRevision: {
        label: '历史润色·考据去浮气凝风骨',
        actionDirectives: [
          '清查不合历史语境的后世典故与现代抽象名词，保持古朴苍劲纯度。',
          '删去主角自鸣得意的内心旁白，让政绩战果由局势变化自然显影。',
          '章尾收在军报抵案、残阳照堞等苍凉悠远画面。',
        ],
        antiPatterns: ['上帝视角做现代学术点评', '流水账罗列枯燥数字表'],
      },
    },
  }),
  defineSuite({
    suiteId: 'suite-11-r18-taboo-power-tension',
    suiteName: 'R18 高张力禁忌拉扯·支配臣服',
    suiteNameEn: 'R18 Power Tension, Dominance & Yielding',
    description:
      '专为强弱博弈、权力倒错、支配与臣服（D/s / SM）及背德越界拉扯打造，重心理防线逐寸溃决与感官压迫。',
    tagline: '主导与臣服拉锯 · 心理防线瓦解 · 直白与张力兼备',
    taglineEn: 'Dominance/yielding push-pull · Composure breakdown · Intense sensory precision',
    genreTags: ['R18', '禁忌背德', '强取豪夺', '支配臣服', 'SM', 'D/s'],
    isAdultR18Only: true,
    cards: {
      opening: {
        label: '禁忌开局·权力错位与越界半寸',
        actionDirectives: [
          '开篇锁死两人明面身份秩序与私密空间内的权力倾斜（契约筹码、把柄掣肘或规矩）。',
          '用近距审视、指尖整领或越界指令点燃紧绷防备与隐秘战栗。',
          '将外部体面克制与门后暗流汹涌并置，确立双面反差张力。',
        ],
        antiPatterns: ['毫无铺垫的生硬跳戏', '油腻粗鄙的烂俗口头禅'],
      },
      arcTree: {
        label: '禁忌卷纲·心理防线递进瓦解',
        actionDirectives: [
          '按「维持体面抗拒→把柄受制周旋→指令下身体诚实→彻底沉溺→权力倒转或臣服」排布。',
          '每次亲密越界承接剧情权力关系流转，改写双方控制半径。',
          '高压掌控之后留出反差鲜明的事后温存、擦拭安抚或脆弱依恋余波。',
        ],
        antiPatterns: ['剧情线与亲密戏割裂脱节', '机械复制同一套姿势流程'],
      },
      chapterTitle: {
        label: '禁忌章名·越界张力与强情绪',
        actionDirectives: [
          '扣住关系压迫、失控瞬间或短促命令口吻，直白带感。',
          '活人感强，一眼透出私密空间里的紧绷拉扯。',
          '不用冷硬办公室道具或医学物理词装冷淡。',
        ],
        antiPatterns: ['冷硬办公道具或物理医学翻译腔', '空洞纯数字编号'],
      },
      proseNarrative: {
        label: '禁忌正文·支配博弈与感官细描',
        actionDirectives: [
          '写透主导方从容掌控（慢条斯理指令、视线审视、悬置停顿）与承受方抗拒失守。',
          '每个动作绑定「施力触感→皮肤热度与阻力→呼吸错拍与肢体本能迎合」完整感官链。',
          '对白简短带压迫感或破碎克制，善用耳畔低语与称呼改口放大拉扯。',
        ],
        antiPatterns: ['冰冷解剖学器官词单堆砌', '破坏气氛的廉价古早雅称'],
      },
      polishRevision: {
        label: '禁忌润色·去油提纯张力与动线',
        actionDirectives: [
          '清扫邪魅狂狷等古早油腻套话，保留冷冽权力压迫与真实生理细颤。',
          '逐拍核验身高差、承重支点、四手占用与衣饰解开顺序，杜绝物理瞬移。',
          '补足临界前后眼神涣散、指尖抓握与事后余韵，禁止一句套话草率快进。',
        ],
        antiPatterns: ['跳戏的画外旁白评判', '省略前中后拍点敷衍跳切'],
      },
    },
  }),
  defineSuite({
    suiteId: 'suite-12-r18-sensory-world-immersion',
    suiteName: 'R18 浓艳感官幻想·特殊设定直驱',
    suiteNameEn: 'R18 Lush Sensory Immersion & Erotic Fantasy',
    description:
      '面向魅魔、ABO 信息素、催眠改写、双修体质及高浓度感官幻想设定，重细腻体液温度、声息包裹与多拍沉浸展开。',
    tagline: '全开放感官盛宴 · 幻想设定融合 · 炽热直白零束缚',
    taglineEn: 'Full sensory immersion · Fantasy physiology synergy · Uninhibited heat',
    genreTags: ['R18', 'ABO信息素', '魅魔', 'ABO', '催眠', '双修', '高浓度感官'],
    isAdultR18Only: true,
    cards: {
      opening: {
        label: '幻想开局·设定本能与感官引信',
        actionDirectives: [
          '开场直接激活世界观核心感官设定（信息素潮汐、魅魔契约、灵脉共鸣或暗示触发）。',
          '用气味漫延、皮肤热度攀升与空间封闭感自然带入亲密引力，零冗长铺垫。',
          '迅速立住主角体质特质与搭档之间无法替代的感官咬合关系。',
        ],
        antiPatterns: ['枯燥冗长的教科书设定罗列', '脱离肉体实感的空泛形容'],
      },
      arcTree: {
        label: '幻想卷纲·感官开发与羁绊深化',
        actionDirectives: [
          '围绕设定阶段（临时标记→深度共鸣→常识改写或契约完全体）层层升级体验。',
          '不同场次切换差异化场景氛围、主导权节奏与特殊玩法，保持每场新鲜感。',
          '让生理深度契合反向撬动角色心理依赖与独占欲，边推亲密边推剧情。',
        ],
        antiPatterns: ['每场戏分镜动作完全复读', '设定触发规则前后矛盾'],
      },
      chapterTitle: {
        label: '幻想章名·直球诱惑与设定反差',
        actionDirectives: [
          '直白点出本章特殊体质、契约玩法或亲密拉扯焦点。',
          '鲜活带感，让读者一眼看懂这章的张力所在。',
          '不堆生硬设定词条或冰冷物理刻度词。',
        ],
        antiPatterns: ['生硬设定词条拼接', '千篇一律的流水编号'],
      },
      proseNarrative: {
        label: '幻想正文·全感官包裹与多拍展开',
        actionDirectives: [
          '调动触觉温差、水泽声响、气味浓度与视野失焦，完整展开五拍节奏。',
          '贴耳低语融入濡湿吐息与破碎尾音停顿，强化近距离听觉临场感。',
          '直白坦诚细腻捕捉深浅节奏变化引发的腰肢弧度、汗湿肌理与指尖反应。',
        ],
        antiPatterns: ['临床医学说明书式冰冷罗列', '一句话快进跳过核心过程'],
      },
      polishRevision: {
        label: '幻想润色·感官去重与物理连贯',
        actionDirectives: [
          '替换章内高频重复的喘息与酥麻套话，区分初触、中段绵密与临界质感层次。',
          '核查体位变换时的重心支撑、衣衫半褪位置与汗水痕迹的连续保留。',
          '保持纯粹沉浸的幻想审美体验，零突兀出戏词汇干扰。',
        ],
        antiPatterns: ['重复同一句高潮昏迷套话', '凭空多出手脚或衣物穿帮'],
      },
    },
  }),
]);

/**
 * 历史双脑分裂时期的全部旧 `suiteId` → 规范 `suiteId` 兼容别名映射表。
 * 覆盖 Agent `styleSuites.ts`、UI `builtInSuites.ts` 及早期草稿中 01–12 号所有历史 ID，
 * 确保老项目 `settings/writing-rules.json` 与个人预设包无损平滑解析。
 */
export const LEGACY_STYLE_SUITE_ID_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  // Agent styleSuites.ts 历史 ID（02–09）
  'suite-02-rule-weird-cold': 'suite-02-weird-rules-taboo',
  'suite-03-ancient-romance-court': 'suite-06-delicate-romance-tension',
  'suite-04-folklore-xuanhuan': 'suite-02-weird-rules-taboo',
  'suite-05-suspense-noir-hardboiled': 'suite-04-hardboiled-noir-suspense',
  'suite-06-light-novel-ensemble': 'suite-05-light-novel-ensemble',
  'suite-07-sweet-daily-healing': 'suite-06-delicate-romance-tension',
  'suite-08-infinite-survival-game': 'suite-08-infinite-tactical-game',
  'suite-09-cyber-wasteland-punk': 'suite-09-cyber-wasteland-epic',
  // UI builtInSuites.ts 历史 ID
  'suite-05-light-novel-agile-fantasy': 'suite-05-light-novel-ensemble',
  'suite-09-epic-western-fantasy': 'suite-09-cyber-wasteland-epic',
  // 审计文档与早期草稿历史 ID
  'suite-01-qidian-hardcore-xianxia': 'suite-03-classical-xianxia-dao',
  'suite-02-tomato-fast-urban': 'suite-01-urban-power-slap',
  'suite-02-tomato-urban-fast-slap': 'suite-01-urban-power-slap',
  'suite-05-historical-court': 'suite-10-historical-statecraft',
  'suite-06-sci-fi-hard': 'suite-09-cyber-wasteland-epic',
  'suite-07-romance-sweet': 'suite-06-delicate-romance-tension',
  'suite-08-infinite-flow': 'suite-08-infinite-tactical-game',
  'suite-08-apocalypse-survival': 'suite-09-cyber-wasteland-epic',
  'suite-10-light-novel-meta': 'suite-05-light-novel-ensemble',
  'suite-11-literary-modern': 'suite-07-mundane-slice-of-life-fireworks',
  'suite-12-adult-r18-sensory': 'suite-12-r18-sensory-world-immersion',
});

const CANONICAL_SUITE_ID_SET: ReadonlySet<string> = new Set(
  BUILT_IN_STYLE_SUITES.map((s) => s.suiteId),
);

/**
 * 将任意历史或规范 `suiteId` 解析为单一事实源规范 `suiteId`：
 * - 已是规范 ID 直接返回；
 * - 命中 `LEGACY_STYLE_SUITE_ID_ALIASES` 返回对应规范 ID；
 * - 用户自定义预设 ID 原样透传（去首尾空白）。
 */
export function resolveCanonicalStyleSuiteId(suiteId: string): string {
  const trimmed = suiteId.trim();
  if (!trimmed) return '';
  if (CANONICAL_SUITE_ID_SET.has(trimmed)) return trimmed;
  return LEGACY_STYLE_SUITE_ID_ALIASES[trimmed] ?? trimmed;
}

export function isR18UnlockedProfile(profile: BookDistributionProfile): boolean {
  return profile === 'dual_track_hybrid' || profile === 'adult_native_r18';
}

export function getBuiltInStyleSuites(options?: { allowAdult?: boolean }): BuiltInStyleSuite[] {
  const allowAdult = options?.allowAdult ?? true;
  if (allowAdult) {
    return [...BUILT_IN_STYLE_SUITES];
  }
  return BUILT_IN_STYLE_SUITES.filter((suite) => !suite.isAdultR18Only);
}

export function getStyleSuiteById(
  suiteId: string,
  options?: { allowAdult?: boolean },
): BuiltInStyleSuite | undefined {
  const canonicalId = resolveCanonicalStyleSuiteId(suiteId);
  const suite = BUILT_IN_STYLE_SUITES.find((item) => item.suiteId === canonicalId);
  if (!suite) return undefined;
  if (suite.isAdultR18Only && options?.allowAdult === false) {
    return undefined;
  }
  return suite;
}

export function getBuiltInStyleCardsBySlot(
  slot: StyleStageSlot,
  options?: { allowAdult?: boolean },
): WhiteBoxStyleCard[] {
  return getBuiltInStyleSuites(options).map((suite) => suite.cards[slot]);
}

export function getAllBuiltInStyleCards(options?: { allowAdult?: boolean }): WhiteBoxStyleCard[] {
  const suites = getBuiltInStyleSuites(options);
  const cards: WhiteBoxStyleCard[] = [];
  for (const suite of suites) {
    for (const slot of STYLE_STAGE_SLOTS) {
      cards.push(suite.cards[slot]);
    }
  }
  return cards;
}

export function applyStyleSuiteToConfig(
  suiteId: string,
  options?: { allowAdult?: boolean },
): FiveStageStyleConfig | undefined {
  const suite = getStyleSuiteById(suiteId, options);
  if (!suite) return undefined;
  const clone = (c: WhiteBoxStyleCard): WhiteBoxStyleCard => ({
    ...c,
    actionDirectives: [...c.actionDirectives],
    antiPatterns: [...c.antiPatterns],
  });
  return {
    opening: clone(suite.cards.opening),
    arcTree: clone(suite.cards.arcTree),
    chapterTitle: clone(suite.cards.chapterTitle),
    proseNarrative: clone(suite.cards.proseNarrative),
    polishRevision: clone(suite.cards.polishRevision),
  };
}

export function resolveStageStyleCard(
  fiveStage: FiveStageStyleConfig | undefined,
  slot: StyleStageSlot,
): WhiteBoxStyleCard {
  const existing = fiveStage?.[slot];
  if (existing) return existing;
  const fallback = BUILT_IN_STYLE_SUITES[0]!.cards[slot];
  return {
    ...fallback,
    actionDirectives: [...fallback.actionDirectives],
    antiPatterns: [...fallback.antiPatterns],
  };
}

export function getActiveStyleSuiteId(
  fiveStage: FiveStageStyleConfig | null | undefined,
): string | null {
  if (!fiveStage) return null;
  const cards: WhiteBoxStyleCard[] = [];
  for (const slot of STYLE_STAGE_SLOTS) {
    const card = fiveStage[slot];
    if (!card) return null;
    cards.push(card);
  }
  const canonicalFirst = cards[0]?.sourceSuiteId
    ? resolveCanonicalStyleSuiteId(cards[0].sourceSuiteId)
    : '';
  if (!canonicalFirst) return null;
  return cards.every(
    (c) =>
      !c.userCustomized &&
      Boolean(c.sourceSuiteId) &&
      resolveCanonicalStyleSuiteId(c.sourceSuiteId!) === canonicalFirst,
  )
    ? canonicalFirst
    : null;
}

/** 单源判定项目文风是否已确立（兼容新旧项目）：显式 true/false 优先，undefined 时看五环节槽位或 style.md。 */
export function isWritingStyleEstablished(
  config: WritingRulesConfig | null | undefined,
  styleMdText?: string,
  hasActiveExemplars?: boolean,
): boolean {
  if (hasActiveExemplars === true || config?.styleConfirmed === true) return true;
  if (config?.styleConfirmed === false) return false;
  return (
    Object.values(config?.fiveStageStyle ?? {}).some(Boolean) ||
    Boolean(typeof styleMdText === 'string' && styleMdText.trim())
  );
}

export function applyStyleSuiteToWritingRulesConfig(
  config: WritingRulesConfig,
  suiteId: string,
): WritingRulesConfig {
  const nextFiveStage = applyStyleSuiteToConfig(suiteId, {
    allowAdult: isR18UnlockedProfile(config.bookDistributionProfile),
  });
  return nextFiveStage
    ? { ...config, styleConfirmed: true, fiveStageStyle: nextFiveStage }
    : config;
}

export function swapSingleSlotStyleCard(
  config: WritingRulesConfig,
  slot: StyleStageSlot,
  sourceSuiteId: string,
): WritingRulesConfig {
  const suite = getStyleSuiteById(sourceSuiteId, {
    allowAdult: isR18UnlockedProfile(config.bookDistributionProfile),
  });
  if (!suite) return config;
  const src = suite.cards[slot];
  return {
    ...config,
    styleConfirmed: true,
    fiveStageStyle: {
      ...(config.fiveStageStyle ?? {}),
      [slot]: {
        ...src,
        actionDirectives: [...src.actionDirectives],
        antiPatterns: [...src.antiPatterns],
        userCustomized: false,
      },
    },
  };
}

export function createBuiltInWritingPresets(options?: { allowAdult?: boolean }): WritingPreset[] {
  return getBuiltInStyleSuites(options).map((suite) => ({
    presetId: suite.suiteId,
    name: suite.name,
    description: suite.description,
    builtIn: true,
    isAdultR18Only: suite.isAdultR18Only,
    tags: [...suite.genreTags],
    fiveStageStyle: {
      opening: {
        ...suite.cards.opening,
        actionDirectives: [...suite.cards.opening.actionDirectives],
        antiPatterns: [...suite.cards.opening.antiPatterns],
      },
      arcTree: {
        ...suite.cards.arcTree,
        actionDirectives: [...suite.cards.arcTree.actionDirectives],
        antiPatterns: [...suite.cards.arcTree.antiPatterns],
      },
      chapterTitle: {
        ...suite.cards.chapterTitle,
        actionDirectives: [...suite.cards.chapterTitle.actionDirectives],
        antiPatterns: [...suite.cards.chapterTitle.antiPatterns],
      },
      proseNarrative: {
        ...suite.cards.proseNarrative,
        actionDirectives: [...suite.cards.proseNarrative.actionDirectives],
        antiPatterns: [...suite.cards.proseNarrative.antiPatterns],
      },
      polishRevision: {
        ...suite.cards.polishRevision,
        actionDirectives: [...suite.cards.polishRevision.actionDirectives],
        antiPatterns: [...suite.cards.polishRevision.antiPatterns],
      },
    },
  }));
}

const SLOT_HEADER_LABELS: Record<StyleStageSlot, string> = {
  opening: '开篇切入与黄金三章风格卡',
  arcTree: '分卷节奏与集纲编排风格卡',
  chapterTitle: '章节标题命名风格卡',
  proseNarrative: '正文叙事镜头与行文风格卡',
  polishRevision: '润色精修刀法风格卡',
};

/**
 * 将单张白盒风格卡编译为精炼的镜头动作指令文本（<= 250 字）。
 */
export function compileWhiteBoxStyleCard(card: WhiteBoxStyleCard): string {
  const directives = card.actionDirectives
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line, idx) => `${idx + 1}. ${line}`)
    .join('\n');
  if (!directives) return '';

  const anti = card.antiPatterns.map((item) => item.trim()).filter((item) => item.length > 0);
  const antiSuffix = anti.length > 0 ? `\n禁区规避：${anti.join('；')}。` : '';

  return `【${SLOT_HEADER_LABELS[card.slot]}：${card.label}】\n${directives}${antiSuffix}`;
}

/**
 * 按五环节物理隔离原则编译单个环节的白盒风格指令块：
 * - 仅提取指定 `slot` 卡片，其他四个环节 0 字节泄漏；
 * - `opening` 槽位仅在总纲规划或正篇前 3 章生效，第 4 章起返回空串 `''`；
 * - 当 `allowAdult === false` 时，自动剥离 `isAdultR18Only === true` 卡片并返回 `''`。
 */
export function compileFiveStageStyleSlot(
  fiveStageStyle: FiveStageStyleConfig | null | undefined,
  slot: StyleStageSlot,
  options?: CompileStyleSlotOptions,
): string {
  if (!fiveStageStyle) return '';
  const card = fiveStageStyle[slot];
  if (!card) return '';

  const allowAdult = options?.allowAdult ?? false;
  if (card.isAdultR18Only && !allowAdult) {
    return '';
  }

  if (slot === 'opening') {
    const isOutline = options?.isOutlinePlanning ?? false;
    const ordinal = options?.chapterOrdinal;
    if (!isOutline && ordinal !== undefined && ordinal > 3) {
      return '';
    }
  }

  return compileWhiteBoxStyleCard(card);
}

// ── 9 套统一章节标题预设（替代 builtInSuites.ts / PhaseTitleRuleQuickCard.tsx / titlePolicyCompiler.ts 三源漂移） ──

function defineTitlePreset(input: {
  presetId: string;
  label: string;
  labelEn: string;
  patternHint: string;
  promptDirective: string;
  examples: readonly string[];
  isAdultR18Only?: boolean;
}): BuiltInTitlePreset {
  const frozenSamples = Object.freeze([...input.examples]);
  const isAdult = Boolean(input.isAdultR18Only);
  return Object.freeze({
    presetId: input.presetId,
    presetCardId: input.presetId,
    label: input.label,
    labelEn: input.labelEn,
    patternHint: input.patternHint,
    promptDirective: input.promptDirective,
    examples: frozenSamples,
    sampleTitles: frozenSamples,
    defaultSamples: frozenSamples,
    isAdultR18Only: isAdult,
    adultOnly: isAdult,
  });
}

export const BUILTIN_TITLE_PRESETS: readonly BuiltInTitlePreset[] = Object.freeze([
  defineTitlePreset({
    presetId: 'minimal_punch',
    label: '极简点题（两到四字）',
    labelEn: 'Minimal Punch (2–5 chars)',
    patternHint: '2–5 字极简单核 / 人名 / 动作 / 异常',
    promptDirective:
      '只拎本章最核心的 1 个人物、动作、身份或异常状态，两到五字利落落锤，绝不加多余定语修饰。',
    examples: ['转生猫娘', '敲门', '不对劲'],
  }),
  defineTitlePreset({
    presetId: 'reversal_slap',
    label: '爽点直给 / 冲突爆点',
    labelEn: 'Direct Hook & Conflict',
    patternHint: '反问打脸 / 利益反转 / 直给局面',
    promptDirective:
      '直接亮出本章的核心反转、打脸冲突或急迫局面，口语带劲，允许问号/感叹号，一眼看到看点，不绕弯不写账单。',
    examples: ['你管这叫新人？', '钱我收了，人你带走', '不好意思，我不装了！'],
  }),
  defineTitlePreset({
    presetId: 'light_novel_quip',
    label: '日轻 / 吐槽反差流',
    labelEn: 'Light-Novel Quip & Contrast',
    patternHint: '主角吐槽 / 括号补刀 / 反差长短句',
    promptDirective:
      '像主角本人在吐槽或晒反差一样起题，支持「关于我……这档事」、括号补刀与惊叹反问，活人感与萌点/笑点优先。',
    examples: ['猫娘很不高兴为您服务', '开局被关，这不对吧？！', '说好的龙傲天剧本呢？'],
  }),
  defineTitlePreset({
    presetId: 'rule_taboo',
    label: '怪谈悬疑 / 日常违和',
    labelEn: 'Eerie Everyday & Rules',
    patternHint: '日常反常 / 简短警告 / 直觉寒意',
    promptDirective:
      '用一句平常却让人心里发毛的话、反常细节或简短规则漏洞入题，靠直觉寒意抓人，不套档案室编号模板。',
    examples: ['门外不是你室友', '规则里没写这一条', '别回头看'],
  }),
  defineTitlePreset({
    presetId: 'ancient_fate',
    label: '仙侠玄幻 / 古风利落',
    labelEn: 'Xianxia & Classical Crisp',
    patternHint: '2–10 字江湖动作 / 宗门事件 / 顺口古意',
    promptDirective:
      '用顺口利落的古风短语、江湖动作或修炼事件点题，有劲不拗口，绝不生造矫情伪古风。',
    examples: ['入山门', '借剑一用', '这一剑，我接了'],
  }),
  defineTitlePreset({
    presetId: 'folklore_eerie',
    label: '民俗志怪 / 诡异俗闻',
    labelEn: 'Folklore & Rural Uncanny',
    patternHint: '民间行当 / 乡土忌讳 / 直白怪事',
    promptDirective:
      '用接地气的民间行当、乡土忌讳或直白怪事入题，土得真实、邪得顺口，不堆生僻字和假民俗词。',
    examples: ['扎纸匠', '夜里别答应', '谁在唱戏'],
  }),
  defineTitlePreset({
    presetId: 'suspense_paradox',
    label: '悬疑刑侦 / 智斗疑点',
    labelEn: 'Mystery & Mind-Game Hook',
    patternHint: '撒谎破绽 / 异常疑点 / 不剧透反问',
    promptDirective:
      '揪出本章最让人心里打鼓的撒谎、异常或破绽，一句挑起好奇心，不搞机械证物清单，也不剧透真凶。',
    examples: ['他在说谎', '多出来的那个人', '谁动了监控？'],
  }),
  defineTitlePreset({
    presetId: 'bittersweet_halfline',
    label: '都市言情 / 情绪拉扯',
    labelEn: 'Romance & Everyday Spark',
    patternHint: '亲密称呼 / 心动瞬间 / 清爽口语',
    promptDirective:
      '用当代人真会说的话、亲密称呼或心动拉扯瞬间入题，清爽有网感，拒绝古早文青腔和端着写景。',
    examples: ['越界', '放学别走', '你脸红什么'],
  }),
  defineTitlePreset({
    presetId: 'r18_undercurrent',
    label: '暧昧越界 / 强张力直给',
    labelEn: 'R18 Tension & Bold Pull',
    patternHint: '短促命令 / 密闭拉扯 / 鲜活张力',
    promptDirective:
      '直扣私密空间压迫感、关系失控或鲜活人设情趣，自然带感，禁用冷硬道具或医学翻译腔。',
    examples: ['锁上门再说', '别躲', '今晚不准走'],
    isAdultR18Only: true,
  }),
]);

export function getBuiltInTitlePresets(options?: { allowAdult?: boolean }): BuiltInTitlePreset[] {
  const allowAdult = options?.allowAdult ?? true;
  if (allowAdult) {
    return [...BUILTIN_TITLE_PRESETS];
  }
  return BUILTIN_TITLE_PRESETS.filter((preset) => !preset.isAdultR18Only);
}

export function getBuiltInTitlePresetById(
  presetId: string,
  options?: { allowAdult?: boolean },
): BuiltInTitlePreset | undefined {
  const trimmed = presetId.trim();
  if (!trimmed) return undefined;
  const preset = BUILTIN_TITLE_PRESETS.find(
    (item) => item.presetId === trimmed || item.presetCardId === trimmed,
  );
  if (!preset) return undefined;
  if (preset.isAdultR18Only && options?.allowAdult === false) {
    return undefined;
  }
  return preset;
}
