import { z } from 'zod';
import {
  causalRippleChannelKindSchema,
  factionWorldClockCategorySchema,
  worldSimAutonomyModeSchema,
  type CausalRippleChannelKind,
  type FactionWorldClockCategory,
  type WorldSimAutonomyMode,
} from './world-sim-v2';

// ── Wave 10.1A：Wave 9A 世界模拟 V2 题材起手包（`BUILTIN_WORLD_SIM_PRESET_PACKS`）──
//
// 为开书一键装配 WorldSim V2 提供题材化 `FactionWorldClock` 模板（纯代码安全 AST 日迭代公式 +
// 触发断言，零 eval）、`ActorAgendaClock` 活棋手动机模板及推荐 `autonomyMode`。

export const worldSimFactionClockTemplateSchema = z.object({
  templateId: z.string().min(1),
  category: factionWorldClockCategorySchema,
  title: z.string().min(1),
  segmentsTotal: z.number().int().min(2).max(12),
  initialStageLabel: z.string().min(1),
  nextStageEffectSummary: z.string().min(1),
  /** 关联自定义系统表建议（若项目启用了对应系统表，可直接挂载自动推演） */
  suggestedTableId: z.string().min(1).optional(),
  suggestedColumnKey: z.string().min(1).optional(),
  /** 每故事日安全 AST 迭代公式（复用 `evaluateSafeFormula`） */
  tickFormulaExpr: z.string().min(1).max(256),
  /** 推进时钟下一格的安全 AST 触发断言（复用 `evaluateSafeAssertion`） */
  triggerAssertionExpr: z.string().min(1).max(256),
});
export type WorldSimFactionClockTemplate = z.infer<typeof worldSimFactionClockTemplateSchema>;

export const worldSimActorAgendaStepTemplateSchema = z.object({
  order: z.number().int().min(1),
  title: z.string().min(1),
  defaultUnmannedAction: z.string().min(1),
  detectableSlipCue: z.string().min(1),
  delayDays: z.number().positive(),
});
export type WorldSimActorAgendaStepTemplate = z.infer<typeof worldSimActorAgendaStepTemplateSchema>;

export const worldSimActorAgendaTemplateSchema = z.object({
  templateId: z.string().min(1),
  actorRoleLabel: z.string().min(1),
  recommendedTier: z.enum(['S', 'A']),
  agendaTitle: z.string().min(1),
  publicStance: z.string().min(1),
  privateScheme: z.string().min(1),
  superiorityChips: z.array(z.string().min(1)).min(1).max(5),
  flipRuleSummary: z.string().min(1),
  steps: z.array(worldSimActorAgendaStepTemplateSchema).min(2),
  unmannedOutcome: z.string().min(1),
});
export type WorldSimActorAgendaTemplate = z.infer<typeof worldSimActorAgendaTemplateSchema>;

export const worldSimGenrePresetPackSchema = z.object({
  presetId: z.string().min(1),
  name: z.string().min(1),
  summary: z.string().min(1),
  genreTags: z.array(z.string().min(1)).min(1),
  recommendedAutonomyMode: worldSimAutonomyModeSchema,
  recommendedStoryTimeTriggerDeltaDays: z.number().positive(),
  defaultRippleChannel: causalRippleChannelKindSchema,
  factionClockTemplates: z.array(worldSimFactionClockTemplateSchema).min(1),
  actorAgendaTemplates: z.array(worldSimActorAgendaTemplateSchema).min(1),
});
export type WorldSimGenrePresetPack = z.infer<typeof worldSimGenrePresetPackSchema>;

function defineWorldSimPack(
  input: z.input<typeof worldSimGenrePresetPackSchema>,
): WorldSimGenrePresetPack {
  return Object.freeze(worldSimGenrePresetPackSchema.parse(input));
}

export const BUILTIN_WORLD_SIM_PRESET_PACKS: readonly WorldSimGenrePresetPack[] = Object.freeze([
  defineWorldSimPack({
    presetId: 'worldsim-xianxia-cultivation',
    name: '修真仙侠·宗门大比与秘境潮汐包',
    summary: '涵盖宗门内门大比倒计时、古修士秘境灵气潮汐与长老暗中收拢资源三条幕后暗流。',
    genreTags: ['玄幻', '仙侠', '修真', '家族修仙', '武侠'],
    recommendedAutonomyMode: 'undercurrent_auto',
    recommendedStoryTimeTriggerDeltaDays: 7,
    defaultRippleChannel: 'instant_magical',
    factionClockTemplates: [
      {
        templateId: 'xianxia-secret-realm-opening',
        category: 'secret_realm_countdown',
        title: '古宗秘境灵潮开启倒计时',
        segmentsTotal: 6,
        initialStageLabel: '灵脉异动初现',
        nextStageEffectSummary: '周边三大宗门同时遣金丹长老封锁入口，散修入场名额价格翻倍。',
        suggestedTableId: 'cultivation_sect_ledger',
        suggestedColumnKey: 'spirit_stones',
        tickFormulaExpr: 'value + 15',
        triggerAssertionExpr: 'value >= 100',
      },
      {
        templateId: 'xianxia-sect-vein-attrition',
        category: 'faction_politics',
        title: '外门灵脉枯竭与资源重分',
        segmentsTotal: 4,
        initialStageLabel: '丹药配额悄然缩减',
        nextStageEffectSummary: '执事堂克扣外门月俸，迫使散修与低阶弟子接取高危悬赏。',
        suggestedTableId: 'cultivation_sect_ledger',
        suggestedColumnKey: 'spirit_stones',
        tickFormulaExpr: 'max(0, value - 10)',
        triggerAssertionExpr: 'value <= 30',
      },
    ],
    actorAgendaTemplates: [
      {
        templateId: 'xianxia-rival-elder',
        actorRoleLabel: '敌对真传/世家执事长老',
        recommendedTier: 'A',
        agendaTitle: '垄断秘境名额并剪除异己苗子',
        publicStance: '严守宗门戒律、公平主持内门考核',
        privateScheme: '借丹药配额与悬赏任务暗中耗损无背景天才，把核心名额留给自家血脉',
        superiorityChips: ['执事堂考评签字权', '内门丹房优先供货渠道', '高出一大阶的护道阵法'],
        flipRuleSummary: '当宗门更高层老祖亲自过问且利益受损超过底线时，优先切割下属保身',
        steps: [
          {
            order: 1,
            title: '修改考核外门任务清单',
            defaultUnmannedAction: '将高危妖兽巢穴任务指派给主角所在院落',
            detectableSlipCue: '任务玉简上的朱批墨迹比常规公告晚了半个时辰',
            delayDays: 5,
          },
          {
            order: 2,
            title: '暗中囤积筑基丹药材',
            defaultUnmannedAction: '令坊市执事抬高破境主药价格三成并限购',
            detectableSlipCue: '坊市掌柜无意间漏出丹房近日只收不出的口风',
            delayDays: 14,
          },
        ],
        unmannedOutcome: '彻底锁死本脉秘境入场券，迫使主角错失首轮机缘窗口。',
      },
    ],
  }),
  defineWorldSimPack({
    presetId: 'worldsim-historical-court',
    name: '历史权谋·党争倾轧与边关军饷包',
    summary: '追踪朝堂党争倒戈、边关军饷日耗与灾年粮价波动，支持多方活棋手沙盘级自主博弈。',
    genreTags: ['历史', '权谋', '朝堂争霸', '军事', '战争', '宅斗权谋'],
    recommendedAutonomyMode: 'sandbox_emergent',
    recommendedStoryTimeTriggerDeltaDays: 5,
    defaultRippleChannel: 'express_courier',
    factionClockTemplates: [
      {
        templateId: 'history-border-logistics',
        category: 'siege_attrition',
        title: '边关大军粮秣日耗警戒',
        segmentsTotal: 6,
        initialStageLabel: '秋粮入仓迟滞',
        nextStageEffectSummary: '前线军心浮动、逃兵渐增，兵部与户部互相推诿弹劾。',
        suggestedTableId: 'court_faction_economy',
        suggestedColumnKey: 'food_stock',
        tickFormulaExpr: 'max(0, value - 45)',
        triggerAssertionExpr: 'value <= 300',
      },
      {
        templateId: 'history-court-impeachment',
        category: 'faction_politics',
        title: '清流言官合流弹劾潮',
        segmentsTotal: 5,
        initialStageLabel: '茶楼风闻暗传',
        nextStageEffectSummary: '三司会审启动，关键盟友被迫表态站队或交出差遣。',
        suggestedTableId: 'court_faction_economy',
        suggestedColumnKey: 'morale',
        tickFormulaExpr: 'max(0, value - 4)',
        triggerAssertionExpr: 'value <= 40',
      },
    ],
    actorAgendaTemplates: [
      {
        templateId: 'history-cabinet-rival',
        actorRoleLabel: '老辣阁臣/世家党魁',
        recommendedTier: 'S',
        agendaTitle: '借边饷亏空案清洗政敌并掌控盐铁新政',
        publicStance: '忧国忧民、力主清查贪墨以安边军',
        privateScheme: '故意拖延漕运拨款制造前线险情，再顺势弹劾实干派主官接管财权',
        superiorityChips: ['都察院言官门生网络', '漕运总督旧部掣肘', '宫中近侍消息暗线'],
        flipRuleSummary: '若皇帝圣心转向且自身门生把柄被坐实，立刻弃卒保帅议和',
        steps: [
          {
            order: 1,
            title: '截留地方急递并延缓拨银',
            defaultUnmannedAction: '以复核账册名义将边饷批文压在户部七日',
            detectableSlipCue: '驿站签收薄与户部用印日期相差整整五天',
            delayDays: 7,
          },
          {
            order: 2,
            title: '串联言官同日上疏发难',
            defaultUnmannedAction: '令三名互无表面往来的御史分头递交同源弹章',
            detectableSlipCue: '三份奏疏引用了同一处未公开的盐仓旧档数据',
            delayDays: 10,
          },
        ],
        unmannedOutcome: '主角派系失去关键实权差遣，朝局落入保守世家把控。',
      },
    ],
  }),
  defineWorldSimPack({
    presetId: 'worldsim-apocalypse-survival',
    name: '末世废土·尸潮天灾与基地消耗包',
    summary: '模拟末日极寒/尸潮周期推进、基地口粮药品日耗与周边武装聚落掠夺意图。',
    genreTags: ['末世囤货', '废土', '科幻', '赛博朋克'],
    recommendedAutonomyMode: 'undercurrent_auto',
    recommendedStoryTimeTriggerDeltaDays: 2,
    defaultRippleChannel: 'heavy_logistics',
    factionClockTemplates: [
      {
        templateId: 'apocalypse-horde-tide',
        category: 'disaster_tide',
        title: '尸潮/极端天灾逼近周期',
        segmentsTotal: 6,
        initialStageLabel: '外围游荡群向北迁徙',
        nextStageEffectSummary: '基地外围哨卡被迫收缩，防线耐久承受持续高强度冲击。',
        suggestedTableId: 'apocalypse_base_ledger',
        suggestedColumnKey: 'threat_alert',
        tickFormulaExpr: 'min(100, value + 12)',
        triggerAssertionExpr: 'value >= 75',
      },
      {
        templateId: 'apocalypse-supply-drain',
        category: 'siege_attrition',
        title: '避难所口粮与药品损耗',
        segmentsTotal: 4,
        initialStageLabel: '储备尚稳',
        nextStageEffectSummary: '实行战时配给制，内部恐慌与黑市倒卖抬头。',
        suggestedTableId: 'apocalypse_base_ledger',
        suggestedColumnKey: 'food_stock',
        tickFormulaExpr: 'max(0, value - 30)',
        triggerAssertionExpr: 'value <= 120',
      },
    ],
    actorAgendaTemplates: [
      {
        templateId: 'apocalypse-raider-warlord',
        actorRoleLabel: '邻近武装聚落首领',
        recommendedTier: 'A',
        agendaTitle: '趁天灾前夕吞并主角据点的净水与冷库物资',
        publicStance: '提议签署互助换货协议共同抵御寒潮',
        privateScheme: '借交易商队摸清防线火力盲区，在天灾降临前夜断电强攻',
        superiorityChips: ['改装装甲车与重火力', '熟悉旧城区地下管网', '收买外围拾荒者眼线'],
        flipRuleSummary: '若遭遇远超预期的硬茬战损且后方老巢受威胁，果断止损转谈真合作',
        steps: [
          {
            order: 1,
            title: '派换货车队试探防线配置',
            defaultUnmannedAction: '以柴油换药品为由近距离测绘哨塔射界与换班间隔',
            detectableSlipCue: '车队副手反复询问冷库备用发电机燃料储量',
            delayDays: 2,
          },
          {
            order: 2,
            title: '切断外部补给公路',
            defaultUnmannedAction: '在必经高架桥设卡拦截主角外出搜集小队',
            detectableSlipCue: '无线电静默频段出现短促试频杂音',
            delayDays: 4,
          },
        ],
        unmannedOutcome: '主角基地在补给线被掐断后陷入内外夹击的绝境。',
      },
    ],
  }),
  defineWorldSimPack({
    presetId: 'worldsim-urban-business',
    name: '都市商战·资本做空与舆论发酵包',
    summary: '驱动竞争对手资本做空、供应链卡脖子与热搜舆论发酵，适合都市职场、商战与文娱顶流赛道。',
    genreTags: ['都市', '商战', '职场', '文娱', '现实', '年代'],
    recommendedAutonomyMode: 'undercurrent_auto',
    recommendedStoryTimeTriggerDeltaDays: 3,
    defaultRippleChannel: 'merchant_rumor',
    factionClockTemplates: [
      {
        templateId: 'urban-capital-squeeze',
        category: 'market_economy',
        title: '竞对资本狙击与现金流承压',
        segmentsTotal: 5,
        initialStageLabel: '渠道返点悄悄收紧',
        nextStageEffectSummary: '核心供应商要求缩短账期，银行授信复审启动。',
        suggestedTableId: 'urban_corporate_finance',
        suggestedColumnKey: 'cash_reserve',
        tickFormulaExpr: 'value - 35',
        triggerAssertionExpr: 'value <= 200',
      },
    ],
    actorAgendaTemplates: [
      {
        templateId: 'urban-capital-predator',
        actorRoleLabel: '资本操盘手/行业巨头副总裁',
        recommendedTier: 'A',
        agendaTitle: '压低估值恶意收购主角核心项目',
        publicStance: '欣赏后辈创意、愿意提供战略投资与渠道扶持',
        privateScheme: '同步封锁宣发/上游供应链并放黑料打压口碑，逼迫主角贱卖控股权',
        superiorityChips: ['头部渠道排片与流量闸门', '充裕过桥资金', '资深公关法务团队'],
        flipRuleSummary: '当主角握住竞对违规实锤或找到更强资本背书时，转为体面溢价入股',
        steps: [
          {
            order: 1,
            title: '签署排他协议卡死上游渠道',
            defaultUnmannedAction: '向两家关键合作方加价签下三个月排他条款',
            detectableSlipCue: '平时爽快的合作方对接人突然连续两天改口走法务复核',
            delayDays: 3,
          },
          {
            order: 2,
            title: '释放剪辑争议热搜',
            defaultUnmannedAction: '借营销号集中投放财务或品控质疑通稿打压市场热度',
            detectableSlipCue: '多篇水军通稿在十分钟内共用同一套过时财报截图',
            delayDays: 5,
          },
        ],
        unmannedOutcome: '主角现金流断裂，被迫接受苛刻对赌协议丧失控股权。',
      },
    ],
  }),
  defineWorldSimPack({
    presetId: 'worldsim-western-fantasy',
    name: '西幻史诗·教会审讯与边境魔潮包',
    summary: '适配西幻领主、神秘学序列与多势力史诗，追踪魔潮异变、贵族税季与教会调查暗流。',
    genreTags: ['奇幻', '西幻', '魔幻', '领主', '幕后马甲'],
    recommendedAutonomyMode: 'sandbox_emergent',
    recommendedStoryTimeTriggerDeltaDays: 5,
    defaultRippleChannel: 'express_courier',
    factionClockTemplates: [
      {
        templateId: 'fantasy-arcane-tide',
        category: 'disaster_tide',
        title: '边境古遗迹魔力潮汐溢散',
        segmentsTotal: 6,
        initialStageLabel: '林地野兽异常狂躁',
        nextStageEffectSummary: '遗迹封锁解除引发异端教派潜入，领地税路中断。',
        suggestedTableId: 'court_faction_economy',
        suggestedColumnKey: 'morale',
        tickFormulaExpr: 'max(0, value - 5)',
        triggerAssertionExpr: 'value <= 45',
      },
    ],
    actorAgendaTemplates: [
      {
        templateId: 'fantasy-inquisitor',
        actorRoleLabel: '正统教会异端裁判官',
        recommendedTier: 'S',
        agendaTitle: '追查失窃圣物并清查边境领主私藏禁术',
        publicStance: '奉教宗谕令巡视边区、庇护信众免受邪神污染',
        privateScheme: '借清剿异端之名收编边境矿脉与超凡素材，打击世俗贵族自治权',
        superiorityChips: ['封印级圣器感应罗盘', '圣殿骑士小队编制', '教会豁免审讯令'],
        flipRuleSummary: '面对真正危及大区的古神复苏灾厄时，会暂时与世俗异端结成脆弱同盟',
        steps: [
          {
            order: 1,
            title: '在城门布设灵性感应阵',
            defaultUnmannedAction: '登记所有出入商队的超凡原料并扣押可疑炼金器材',
            detectableSlipCue: '城门税务官佩上了罕见的白银圣徽吊坠',
            delayDays: 4,
          },
          {
            order: 2,
            title: '传唤边缘线人锁定秘密工坊',
            defaultUnmannedAction: '封锁旧城区下水道出口准备拂晓突袭',
            detectableSlipCue: '黑市药剂师突然连夜关店清空货架',
            delayDays: 8,
          },
        ],
        unmannedOutcome: '主角秘密据点暴露，被迫在未完成晋升仪式前匆忙流亡。',
      },
    ],
  }),
  defineWorldSimPack({
    presetId: 'worldsim-mystery-rule-horror',
    name: '悬疑怪谈·污染蔓延与线索衰减包',
    summary: '刻画真凶销毁物证倒计时与怪谈空间规则污染扩散，紧锁时间线与认知压迫。',
    genreTags: ['悬疑', '规则怪谈', '克苏鲁', '刑侦', '推理', '灵异'],
    recommendedAutonomyMode: 'undercurrent_auto',
    recommendedStoryTimeTriggerDeltaDays: 1,
    defaultRippleChannel: 'merchant_rumor',
    factionClockTemplates: [
      {
        templateId: 'mystery-contamination-clock',
        category: 'disaster_tide',
        title: '规则污染扩散 / 证物销毁倒计时',
        segmentsTotal: 4,
        initialStageLabel: '表层守则出现一处墨迹涂改',
        nextStageEffectSummary: '关键目击者认知被污染或现场物证被彻底清除，破案窗口收窄。',
        tickFormulaExpr: 'value + 1',
        triggerAssertionExpr: 'value >= 3',
      },
    ],
    actorAgendaTemplates: [
      {
        templateId: 'mystery-culprit-cleaner',
        actorRoleLabel: '幕后真凶 / 规则篡改者',
        recommendedTier: 'S',
        agendaTitle: '嫁祸替罪羊并抹除三年前旧案关联证据',
        publicStance: '热心配合调查的体面证人或温和同行者',
        privateScheme: '利用调查员的公开走访路径反推剩余目击者，抢先制造完美不在场闭环',
        superiorityChips: ['掌握真实时间差漏洞', '熟知内部监控盲区', '无懈可击的温和社会伪装'],
        flipRuleSummary: '仅当核心物证链彻底锁死且退路断绝时才撕下面具鱼死网破',
        steps: [
          {
            order: 1,
            title: '替换关键监控或篡改守则条文',
            defaultUnmannedAction: '趁交班空档销毁原始值班记录并留下误导线索',
            detectableSlipCue: '复印件页脚的时间水印字体与原档案存在细微差异',
            delayDays: 1,
          },
          {
            order: 2,
            title: '诱导替罪羊主动暴露',
            defaultUnmannedAction: '匿名寄出半真半假的威胁信逼迫知情者潜逃',
            detectableSlipCue: '邮戳发寄地点恰在真凶宣称外出的通勤半径内',
            delayDays: 2,
          },
        ],
        unmannedOutcome: '案件以完美假结论草草结案，真凶全身而退继续筹备下一起事件。',
      },
    ],
  }),
  defineWorldSimPack({
    presetId: 'worldsim-romance-courtship',
    name: '言情轻喜·家族舆论与关系临界包',
    summary:
      '默认轻量 `passive_ledger` 或温和暗流模式，追踪家族联姻期限、社交舆论风向与情敌暗中促成压力。',
    genreTags: [
      '言情',
      '甜宠',
      '现代言情',
      '轻小说',
      '恋爱修罗场',
      '追妻火葬场',
      '穿书吃瓜',
      '快穿',
      '综漫救赎',
    ],
    recommendedAutonomyMode: 'passive_ledger',
    recommendedStoryTimeTriggerDeltaDays: 5,
    defaultRippleChannel: 'merchant_rumor',
    factionClockTemplates: [
      {
        templateId: 'romance-social-deadline',
        category: 'faction_politics',
        title: '家族联姻/学园祭表白节点倒计时',
        segmentsTotal: 4,
        initialStageLabel: '试探风声初起',
        nextStageEffectSummary: '双方必须在大场合公开表态，维持暧昧模糊的空间被彻底压缩。',
        suggestedTableId: 'affinity_quest_board',
        suggestedColumnKey: 'affinity',
        tickFormulaExpr: 'min(100, value + 5)',
        triggerAssertionExpr: 'value >= 75',
      },
    ],
    actorAgendaTemplates: [
      {
        templateId: 'romance-rival-suitor',
        actorRoleLabel: '体面竞争者/家族长辈推手',
        recommendedTier: 'A',
        agendaTitle: '借家族合作或公开邀约逼迫对方明确关系归属',
        publicStance: '风度翩翩、事事周全的理想合作对象',
        privateScheme: '制造一次体面却无法推脱的公开场合站队，测试主角与核心对象之间的真实底线',
        superiorityChips: ['长辈人脉背书', '滴水不漏的社交分寸', '掌握一方过去未说出口的心结'],
        flipRuleSummary: '看清双方双向奔赴不可动摇后，体面退场维护自身骄傲而非降智黑化',
        steps: [
          {
            order: 1,
            title: '发出公开场合搭档邀约',
            defaultUnmannedAction: '在共同圈层聚会前抢先送出体面请柬',
            detectableSlipCue: '邀请函上刻意留白了伴侣席位等待当场确认',
            delayDays: 4,
          },
          {
            order: 2,
            title: '借合作契机试探真实心意',
            defaultUnmannedAction: '当面提出跨城调任或联姻意向制造紧迫抉择',
            detectableSlipCue: '提前打点好了双方共同好友的日程空档',
            delayDays: 7,
          },
        ],
        unmannedOutcome: '主角若继续回避表态，将错失关系破冰窗口并被迫陷入被动拉扯。',
      },
    ],
  }),
  defineWorldSimPack({
    presetId: 'worldsim-infinite-game',
    name: '无限流游戏·副本倒计时与猎杀小队包',
    summary:
      '覆盖副本淘汰缩圈、隐藏阵营积分竞赛与赛季淘汰赛程，适配无限流、系统流、游戏与体育竞技。',
    genreTags: ['无限流', '系统流', '游戏', '体育', '生存游戏'],
    recommendedAutonomyMode: 'undercurrent_auto',
    recommendedStoryTimeTriggerDeltaDays: 2,
    defaultRippleChannel: 'instant_magical',
    factionClockTemplates: [
      {
        templateId: 'infinite-instance-collapse',
        category: 'secret_realm_countdown',
        title: '副本终局淘汰 / 赛季积分结算倒计时',
        segmentsTotal: 5,
        initialStageLabel: '首轮规则试探期',
        nextStageEffectSummary: '安全区缩减或晋级线抬高，隐藏阵营被迫亮牌正面交锋。',
        suggestedTableId: 'host_system_panel',
        suggestedColumnKey: 'credits',
        tickFormulaExpr: 'value + 20',
        triggerAssertionExpr: 'value >= 200',
      },
    ],
    actorAgendaTemplates: [
      {
        templateId: 'infinite-rival-captain',
        actorRoleLabel: '敌对资深小队队长/头号种子对手',
        recommendedTier: 'A',
        agendaTitle: '截胡隐藏支线通关条件并清场高积分竞争者',
        publicStance: '主张共享表层任务情报、联手通关保底存活',
        privateScheme: '用表层支线拖住新人火力，自己小队直奔真正决定评级 S 的隐藏核心',
        superiorityChips: ['老牌小队默契配合', '高阶一次性保命道具', '提前解读过副本前传线索'],
        flipRuleSummary: '当副本难度失控面临团灭风险时，立刻放弃私心与主角达成临时背靠背协定',
        steps: [
          {
            order: 1,
            title: '放出半真半假的攻略引导',
            defaultUnmannedAction: '引导散人玩家先去触发高危陷阱消耗副本 BOSS 冷却',
            detectableSlipCue: '资深队员始终与核心触发点保持恰好超过触发半径的站位',
            delayDays: 1,
          },
          {
            order: 2,
            title: '突袭隐藏结算节点',
            defaultUnmannedAction: '在倒计时最后三分之一阶段抢占核心祭坛或赛点主动权',
            detectableSlipCue: '队内辅助角色提前清空了非核心负重物资',
            delayDays: 3,
          },
        ],
        unmannedOutcome: '敌对小队独占最高通关奖励，主角仅获保底生存并背负下轮追杀劣势。',
      },
    ],
  }),
]);

export function getWorldSimPresetPack(presetId: string): WorldSimGenrePresetPack | undefined {
  const trimmed = presetId.trim();
  if (!trimmed) return undefined;
  return BUILTIN_WORLD_SIM_PRESET_PACKS.find((pack) => pack.presetId === trimmed);
}

export function resolveWorldSimPresetPackForGenres(
  genreTags: readonly string[],
): WorldSimGenrePresetPack {
  const normalized = genreTags.map((t) => t.trim().toLowerCase()).filter(Boolean);
  for (const pack of BUILTIN_WORLD_SIM_PRESET_PACKS) {
    if (pack.genreTags.some((tag) => normalized.includes(tag.toLowerCase()))) {
      return pack;
    }
  }
  return BUILTIN_WORLD_SIM_PRESET_PACKS[0]!;
}
