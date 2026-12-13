import type { TravelSpeedPresetId } from './travel-calibration';

// ── Wave 10.1A：Wave 8B 世界图册（Atlas）题材疆域层级与地形代价预设 ──
//
// 填补 Atlas 此前仅有 5 档通用旅行速度而无题材化空间拓扑预设的缺口：
// 为不同题材提供标准疆域层级模板（`domainTiers`）、地形与气候移动代价系数，
// 以及推荐的 `STANDARD_TRAVEL_SPEED_PROFILES` 组合。

export interface AtlasDomainTierTemplate {
  readonly tierRank: number;
  readonly tierKey: string;
  readonly label: string;
  readonly defaultScaleKm: number;
  readonly defaultVisibility: 'public' | 'rumored' | 'secret_author_only';
  readonly typicalLocations: readonly string[];
  readonly narrativeRole: string;
}

export interface AtlasTerrainMovementCost {
  readonly terrainKey: string;
  readonly label: string;
  /** 移动耗时倍率（1.0 = 基准，> 1.0 表示更难通行，< 1.0 表示高速通达） */
  readonly travelCostMultiplier: number;
  readonly hazardNote: string;
}

export interface AtlasClimateMovementModifier {
  readonly climateKey: string;
  readonly label: string;
  readonly travelCostMultiplier: number;
  readonly logisticsNote: string;
}

export interface AtlasGenrePreset {
  readonly presetId: string;
  readonly name: string;
  readonly summary: string;
  readonly genreTags: readonly string[];
  readonly generatorTemplate: 'fantasy' | 'modern' | 'game';
  readonly defaultPrimarySpeedProfileId: TravelSpeedPresetId;
  readonly recommendedSpeedProfileIds: readonly TravelSpeedPresetId[];
  readonly domainTiers: readonly AtlasDomainTierTemplate[];
  readonly terrainMovementCosts: readonly AtlasTerrainMovementCost[];
  readonly climateModifiers: readonly AtlasClimateMovementModifier[];
}

export const BUILTIN_ATLAS_GENRE_PRESETS: readonly AtlasGenrePreset[] = Object.freeze([
  Object.freeze({
    presetId: 'atlas-xianxia-realms',
    name: '修真仙侠·界域宗门与秘境图册',
    summary: '覆盖凡俗州府、宗门山门、凶险秘境到上界仙域的四级空间阶梯，匹配御剑/传送阵/快马组合。',
    genreTags: ['玄幻', '仙侠', '修真', '家族修仙', '武侠'],
    generatorTemplate: 'fantasy',
    defaultPrimarySpeedProfileId: 'sword_flight',
    recommendedSpeedProfileIds: Object.freeze([
      'sword_flight',
      'teleport_array',
      'fast_horse',
      'mortal_foot',
    ] as const),
    domainTiers: Object.freeze([
      {
        tierRank: 1,
        tierKey: 'mortal_prefecture',
        label: '下界凡俗州府',
        defaultScaleKm: 150,
        defaultVisibility: 'public',
        typicalLocations: ['青石镇', '散修坊市', '官道驿站', '灵田庄园'],
        narrativeRole: '开局起手与凡俗基准参照系，凡人徒步与快马主导通行。',
      },
      {
        tierRank: 2,
        tierKey: 'sect_mountain',
        label: '宗门山门与灵脉群峰',
        defaultScaleKm: 800,
        defaultVisibility: 'public',
        typicalLocations: ['外门杂役峰', '内门丹房', '执事堂', '护山大阵'],
        narrativeRole: '资源争夺、大比考核与派系博弈的核心舞台。',
      },
      {
        tierRank: 3,
        tierKey: 'secret_realm',
        label: '秘境禁地与古宗遗墟',
        defaultScaleKm: 300,
        defaultVisibility: 'rumored',
        typicalLocations: ['上古药园', '封魔残碑', '时空裂隙'],
        narrativeRole: '高风险机缘与限时淘汰副本，禁空/迷雾改写移动代价。',
      },
      {
        tierRank: 4,
        tierKey: 'upper_immortal_domain',
        label: '上界仙域/中州圣地',
        defaultScaleKm: 5000,
        defaultVisibility: 'secret_author_only',
        typicalLocations: ['跨域传送巨城', '太古剑冢', '仙朝天阙'],
        narrativeRole: '中后期换地图升维舞台，依赖跨域传送阵与高阶遁速。',
      },
    ] as const),
    terrainMovementCosts: Object.freeze([
      {
        terrainKey: 'spirit_road',
        label: '灵脉官道/坊市驿路',
        travelCostMultiplier: 1.0,
        hazardNote: '常规安全通行',
      },
      {
        terrainKey: 'miasma_swamp',
        label: '瘴气妖泽',
        travelCostMultiplier: 2.2,
        hazardNote: '持续消耗护体真元，视线受阻',
      },
      {
        terrainKey: 'no_fly_canyon',
        label: '禁空绝谷',
        travelCostMultiplier: 3.0,
        hazardNote: '御剑与遁术失效，强降为徒步攀行',
      },
      {
        terrainKey: 'teleport_hub',
        label: '宗门传送古阵',
        travelCostMultiplier: 0.05,
        hazardNote: '需灵石与通行玉牌方能开启',
      },
    ] as const),
    climateModifiers: Object.freeze([
      {
        climateKey: 'spirit_tide',
        label: '灵气潮汐',
        travelCostMultiplier: 0.85,
        logisticsNote: '遁速小幅提升但妖兽活跃度飙升',
      },
      {
        climateKey: 'spatial_storm',
        label: '虚空罡风',
        travelCostMultiplier: 2.8,
        logisticsNote: '高空飞行极易受创，传送阵不稳定',
      },
    ] as const),
  }),
  Object.freeze({
    presetId: 'atlas-urban-metro',
    name: '都市现代·商圈街区与暗网据点图册',
    summary: '面向都市爽文、职场商战、刑侦悬疑，刻画核心 CBD、城中村、交通枢纽与地下灰产据点动线。',
    genreTags: ['都市', '商战', '职场', '文娱', '悬疑', '刑侦', '现实'],
    generatorTemplate: 'modern',
    defaultPrimarySpeedProfileId: 'modern_transit',
    recommendedSpeedProfileIds: Object.freeze(['modern_transit', 'mortal_foot'] as const),
    domainTiers: Object.freeze([
      {
        tierRank: 1,
        tierKey: 'core_cbd',
        label: '核心商圈与金融中心',
        defaultScaleKm: 15,
        defaultVisibility: 'public',
        typicalLocations: ['摩天写字楼', '私人会所', '拍卖大厅', '电视台演播厅'],
        narrativeRole: '谈判签字、身份反转与高光公开兑现场。',
      },
      {
        tierRank: 2,
        tierKey: 'urban_village',
        label: '老城区与城中村烟火圈',
        defaultScaleKm: 12,
        defaultVisibility: 'public',
        typicalLocations: ['旧夜市大排档', '合租筒子楼', '旧货古玩街'],
        narrativeRole: '日常烟火、底层线人与线索摸排场。',
      },
      {
        tierRank: 3,
        tierKey: 'transit_port',
        label: '跨城交通枢纽与港区',
        defaultScaleKm: 40,
        defaultVisibility: 'public',
        typicalLocations: ['高铁枢纽', '货运码头', '城郊废弃工厂'],
        narrativeRole: '追踪截杀、交货对峙与时间线核验关键节点。',
      },
      {
        tierRank: 4,
        tierKey: 'darknet_safehouse',
        label: '暗网据点与地下灰色空间',
        defaultScaleKm: 8,
        defaultVisibility: 'secret_author_only',
        typicalLocations: ['无监控地下车库', '加密机房', '隐秘私人诊所'],
        narrativeRole: '反派密谋、情报交易与证据隐藏点。',
      },
    ] as const),
    terrainMovementCosts: Object.freeze([
      {
        terrainKey: 'expressway',
        label: '城市快速路/地铁干线',
        travelCostMultiplier: 0.8,
        hazardNote: '监控密集，行踪易留痕',
      },
      {
        terrainKey: 'rush_hour_arterial',
        label: '高峰拥堵主干道',
        travelCostMultiplier: 2.0,
        hazardNote: '追击与赶场易卡时间窗口',
      },
      {
        terrainKey: 'alley_maze',
        label: '城中村窄巷',
        travelCostMultiplier: 1.4,
        hazardNote: '车辆无法进入，利于徒步甩尾',
      },
    ] as const),
    climateModifiers: Object.freeze([
      {
        climateKey: 'typhoon_rainstorm',
        label: '暴雨台风夜',
        travelCostMultiplier: 1.9,
        logisticsNote: '航班延误、监控清晰度下降、泥渍留痕明显',
      },
      {
        climateKey: 'dense_fog',
        label: '江面浓雾',
        travelCostMultiplier: 1.6,
        logisticsNote: '高架封路，港区水运停航',
      },
    ] as const),
  }),
  Object.freeze({
    presetId: 'atlas-historical-empire',
    name: '历史权谋·京师州府与边关驿道图册',
    summary: '还原京师皇城、州府治所、漕运水道与边关重镇的真实行军与情报传递时延。',
    genreTags: ['历史', '权谋', '朝堂争霸', '军事', '战争', '宅斗权谋', '年代'],
    generatorTemplate: 'fantasy',
    defaultPrimarySpeedProfileId: 'fast_horse',
    recommendedSpeedProfileIds: Object.freeze(['fast_horse', 'mortal_foot'] as const),
    domainTiers: Object.freeze([
      {
        tierRank: 1,
        tierKey: 'imperial_capital',
        label: '京师皇城与中枢六部',
        defaultScaleKm: 20,
        defaultVisibility: 'public',
        typicalLocations: ['太和殿朝堂', '内阁值房', '勋贵朱门府邸', '东西市'],
        narrativeRole: '权力决策中枢与朝堂奏对舞台。',
      },
      {
        tierRank: 2,
        tierKey: 'provincial_prefecture',
        label: '州府治所与漕运税关',
        defaultScaleKm: 300,
        defaultVisibility: 'public',
        typicalLocations: ['府衙钱粮库', '漕运大仓', '盐铁转运司', '书院'],
        narrativeRole: '地方实务、税赋考核与世家根基所在。',
      },
      {
        tierRank: 3,
        tierKey: 'frontier_fortress',
        label: '边关重镇与烽燧军寨',
        defaultScaleKm: 600,
        defaultVisibility: 'public',
        typicalLocations: ['雄关瓮城', '前线粮草大营', '互市马场'],
        narrativeRole: '兵甲拉锯、粮道攻防与军功跃迁战场。',
      },
      {
        tierRank: 4,
        tierKey: 'post_road_network',
        label: '八百里加急驿道与山林暗径',
        defaultScaleKm: 1200,
        defaultVisibility: 'rumored',
        typicalLocations: ['官驿换马站', '峡谷伏击口', '秘密暗桩'],
        narrativeRole: '决定军报抵达与援军时差的生命线。',
      },
    ] as const),
    terrainMovementCosts: Object.freeze([
      {
        terrainKey: 'imperial_post_road',
        label: '官修驰道/大运河',
        travelCostMultiplier: 1.0,
        hazardNote: '最稳妥的大军与漕粮通道',
      },
      {
        terrainKey: 'mountain_pass',
        label: '险峻关隘山道',
        travelCostMultiplier: 2.4,
        hazardNote: '一夫当关，重装辎重难行',
      },
      {
        terrainKey: 'muddy_floodplain',
        label: '雨季泥泞官道',
        travelCostMultiplier: 2.0,
        hazardNote: '运粮车队极易陷车延误军期',
      },
    ] as const),
    climateModifiers: Object.freeze([
      {
        climateKey: 'winter_blizzard',
        label: '封山大雪',
        travelCostMultiplier: 2.6,
        logisticsNote: '草料紧缺，边关驿路可能中断',
      },
      {
        climateKey: 'plum_rain',
        label: '江南梅雨',
        travelCostMultiplier: 1.5,
        logisticsNote: '弓弦受潮、河道暴涨影响渡口',
      },
    ] as const),
  }),
  Object.freeze({
    presetId: 'atlas-apocalypse-wasteland',
    name: '末世废土·安全区壁垒与污染带图册',
    summary:
      '服务末世囤货、废土求生与赛博朋克，构建安全区、拾荒带、高危污染区与地下掩体四层危险梯度。',
    genreTags: ['末世囤货', '废土', '科幻', '赛博朋克'],
    generatorTemplate: 'modern',
    defaultPrimarySpeedProfileId: 'modern_transit',
    recommendedSpeedProfileIds: Object.freeze(['modern_transit', 'mortal_foot'] as const),
    domainTiers: Object.freeze([
      {
        tierRank: 1,
        tierKey: 'safe_citadel',
        label: '安全区壁垒/上层霓虹巨企',
        defaultScaleKm: 25,
        defaultVisibility: 'public',
        typicalLocations: ['壁垒配给大厅', '净水中心', '防空医疗所'],
        narrativeRole: '秩序残存与资源分配核心。',
      },
      {
        tierRank: 2,
        tierKey: 'scavenger_wasteland',
        label: '外围拾荒废土带',
        defaultScaleKm: 120,
        defaultVisibility: 'public',
        typicalLocations: ['废弃高速服务区', '半塌大商超', '流民交易市集'],
        narrativeRole: '日常物资搜集、遭遇战与势力摩擦频发区。',
      },
      {
        tierRank: 3,
        tierKey: 'contamination_zone',
        label: '高危辐射/畸变污染带',
        defaultScaleKm: 200,
        defaultVisibility: 'rumored',
        typicalLocations: ['失控生物实验室', '变异体巢穴', '死寂核心城区'],
        narrativeRole: '高价值稀有科技/抗体的搏命争夺场。',
      },
      {
        tierRank: 4,
        tierKey: 'underground_bunker',
        label: '旧纪元地下掩体/轨道遗迹',
        defaultScaleKm: 40,
        defaultVisibility: 'secret_author_only',
        typicalLocations: ['战前冷库地堡', '地底轻轨暗道', '静默核电站'],
        narrativeRole: '秘密底牌、末日真相档案与终极避难所。',
      },
    ] as const),
    terrainMovementCosts: Object.freeze([
      {
        terrainKey: 'cleared_highway',
        label: '清障公路',
        travelCostMultiplier: 1.0,
        hazardNote: '装甲车可高速通行但易遇设卡伏击',
      },
      {
        terrainKey: 'collapsed_ruins',
        label: '坍塌城区废墟',
        travelCostMultiplier: 2.3,
        hazardNote: '仅能徒步穿越，视野盲区极多',
      },
      {
        terrainKey: 'acid_swamp',
        label: '酸蚀污染带',
        travelCostMultiplier: 2.8,
        hazardNote: '持续腐蚀防护服与载具轮胎',
      },
    ] as const),
    climateModifiers: Object.freeze([
      {
        climateKey: 'acid_rain',
        label: '强酸暴雨',
        travelCostMultiplier: 1.8,
        logisticsNote: '露天行军折损耐久，迫使寻找掩体',
      },
      {
        climateKey: 'extreme_freeze',
        label: '极寒冰封期',
        travelCostMultiplier: 2.5,
        logisticsNote: '燃料消耗翻倍，机械冷启动故障率剧增',
      },
    ] as const),
  }),
  Object.freeze({
    presetId: 'atlas-western-fantasy',
    name: '西幻奇幻·王国公会与古神遗迹图册',
    summary: '适配西幻史诗、领主种田与神秘学冒险，串联王都、公会领地、边境荒野与古神遗迹。',
    genreTags: ['奇幻', '西幻', '魔幻', '领主', '幕后马甲'],
    generatorTemplate: 'fantasy',
    defaultPrimarySpeedProfileId: 'fast_horse',
    recommendedSpeedProfileIds: Object.freeze([
      'fast_horse',
      'mortal_foot',
      'teleport_array',
    ] as const),
    domainTiers: Object.freeze([
      {
        tierRank: 1,
        tierKey: 'royal_capital',
        label: '王国都城与圣堂广场',
        defaultScaleKm: 30,
        defaultVisibility: 'public',
        typicalLocations: ['白石王宫', '大教堂圣所', '皇家魔导学院', '贵族沙龙'],
        narrativeRole: '王权、教会与魔法高塔三方博弈中心。',
      },
      {
        tierRank: 2,
        tierKey: 'guild_barony',
        label: '冒险者公会与封建领地',
        defaultScaleKm: 180,
        defaultVisibility: 'public',
        typicalLocations: ['边境男爵堡', '冒险者酒馆', '炼金工坊街'],
        narrativeRole: '领地经营、接单冒险与实力积累舞台。',
      },
      {
        tierRank: 3,
        tierKey: 'wild_frontier',
        label: '魔兽森林与无主荒野',
        defaultScaleKm: 500,
        defaultVisibility: 'rumored',
        typicalLocations: ['迷雾古林', '矮人废弃矿坑', '龙眠山脊'],
        narrativeRole: '狩猎超凡材料与护送商队历险区。',
      },
      {
        tierRank: 4,
        tierKey: 'eldritch_ruin',
        label: '沉没古神遗迹与位面裂隙',
        defaultScaleKm: 100,
        defaultVisibility: 'secret_author_only',
        typicalLocations: ['星界祭坛', '沉没图书馆', '深渊外海岛屿'],
        narrativeRole: '高序列晋升与世界底层真相揭秘点。',
      },
    ] as const),
    terrainMovementCosts: Object.freeze([
      {
        terrainKey: 'kings_road',
        label: '国王大道',
        travelCostMultiplier: 1.0,
        hazardNote: '定期有巡逻骑兵，马车顺畅',
      },
      {
        terrainKey: 'enchanted_forest',
        label: '魔力迷雾古林',
        travelCostMultiplier: 2.1,
        hazardNote: '罗盘失灵，易迷航遭遇魔兽',
      },
      {
        terrainKey: 'leyline_gate',
        label: '法师塔星门',
        travelCostMultiplier: 0.05,
        hazardNote: '高昂魔石过路费与身份校验',
      },
    ] as const),
    climateModifiers: Object.freeze([
      {
        climateKey: 'blood_moon',
        label: '绯红血月夜',
        travelCostMultiplier: 1.7,
        logisticsNote: '亡灵与失控污染倍率上升，夜行极危',
      },
      {
        climateKey: 'sea_squall',
        label: '外海风暴季',
        travelCostMultiplier: 2.4,
        logisticsNote: '远洋帆船航线封锁',
      },
    ] as const),
  }),
  Object.freeze({
    presetId: 'atlas-infinite-instances',
    name: '无限流怪谈·主神空间与表里副本图册',
    summary:
      '服务无限流、规则怪谈与游戏异界，支持中转枢纽、表层常规副本与里世界污染核心的非线性连接。',
    genreTags: ['无限流', '规则怪谈', '克苏鲁', '游戏', '系统流', '生存游戏'],
    generatorTemplate: 'game',
    defaultPrimarySpeedProfileId: 'teleport_array',
    recommendedSpeedProfileIds: Object.freeze([
      'teleport_array',
      'mortal_foot',
      'modern_transit',
    ] as const),
    domainTiers: Object.freeze([
      {
        tierRank: 1,
        tierKey: 'nexus_hub',
        label: '中转主神广场/休整大厅',
        defaultScaleKm: 5,
        defaultVisibility: 'public',
        typicalLocations: ['任务公告碑', '兑换商店', '小队专属安全屋'],
        narrativeRole: '副本间休整、情报交易与兑换强化枢纽。',
      },
      {
        tierRank: 2,
        tierKey: 'surface_instance',
        label: '表层日常副本空间',
        defaultScaleKm: 20,
        defaultVisibility: 'public',
        typicalLocations: ['404 公寓楼', '午夜末班地铁', '封校旧教学楼'],
        narrativeRole: '表层守则试错与日常违和切入场。',
      },
      {
        tierRank: 3,
        tierKey: 'mirror_underworld',
        label: '里世界/污染核心区',
        defaultScaleKm: 10,
        defaultVisibility: 'secret_author_only',
        typicalLocations: ['倒悬钟楼', '规则源头档案室', 'BOSS 封闭领地'],
        narrativeRole: '逆推真规则与终局破局场，空间拓扑常呈非欧折叠。',
      },
    ] as const),
    terrainMovementCosts: Object.freeze([
      {
        terrainKey: 'safe_corridor',
        label: '照明正常走廊',
        travelCostMultiplier: 1.0,
        hazardNote: '遵守表层守则即安全',
      },
      {
        terrainKey: 'looping_stairwell',
        label: '鬼打墙循环楼梯',
        travelCostMultiplier: 3.2,
        hazardNote: '未破除规则锚点前持续绕圈耗时',
      },
      {
        terrainKey: 'portal_mirror',
        label: '表里镜面通道',
        travelCostMultiplier: 0.1,
        hazardNote: '需满足特定时刻或信物条件方可穿越',
      },
    ] as const),
    climateModifiers: Object.freeze([
      {
        climateKey: 'midnight_curfew',
        label: '零点熄灯宵禁',
        travelCostMultiplier: 2.5,
        logisticsNote: '高危巡逻体出没，移动必须静音潜行',
      },
      {
        climateKey: 'fog_boundary',
        label: '边界白雾收拢',
        travelCostMultiplier: 2.0,
        logisticsNote: '安全活动半径持续压缩',
      },
    ] as const),
  }),
  Object.freeze({
    presetId: 'atlas-modern-romance-campus',
    name: '言情轻小·校园职场与旅途烟火图册',
    summary: '适配现代言情、甜宠日常、轻小说、体育竞技与同人，聚焦高频互动生活半径与升温旅途节点。',
    genreTags: [
      '言情',
      '甜宠',
      '轻小说',
      '体育',
      '综漫救赎',
      '恋爱修罗场',
      '追妻火葬场',
      '穿书吃瓜',
      '快穿',
      '种田',
    ],
    generatorTemplate: 'modern',
    defaultPrimarySpeedProfileId: 'modern_transit',
    recommendedSpeedProfileIds: Object.freeze(['modern_transit', 'mortal_foot'] as const),
    domainTiers: Object.freeze([
      {
        tierRank: 1,
        tierKey: 'daily_circle',
        label: '校园/职场核心互动圈',
        defaultScaleKm: 5,
        defaultVisibility: 'public',
        typicalLocations: ['社团活动室', '图书馆靠窗位', '工作室茶水间', '训练场馆'],
        narrativeRole: '高频偶遇、分寸试探与群像吐槽主舞台。',
      },
      {
        tierRank: 2,
        tierKey: 'hearth_neighborhood',
        label: '街区烟火与私密居所',
        defaultScaleKm: 10,
        defaultVisibility: 'public',
        typicalLocations: ['转角便利店', '合租小院', '深夜拉面馆', '雨夜公交站'],
        narrativeRole: '生活藏糖、近距独处与防线松动场。',
      },
      {
        tierRank: 3,
        tierKey: 'milestone_retreat',
        label: '远郊合宿/海滨旅途里程碑',
        defaultScaleKm: 200,
        defaultVisibility: 'rumored',
        typicalLocations: ['海边民宿', '温泉旅馆', '山顶观景台', '决赛客场'],
        narrativeRole: '脱离日常惯性、催化关系质变与高潮告白的封闭浪漫场。',
      },
    ] as const),
    terrainMovementCosts: Object.freeze([
      {
        terrainKey: 'campus_walk',
        label: '林荫步道/街区步行',
        travelCostMultiplier: 1.0,
        hazardNote: '最利于并肩漫步与细节对白',
      },
      {
        terrainKey: 'commuter_rail',
        label: '城际电车/高铁',
        travelCostMultiplier: 0.7,
        hazardNote: '跨城约会或客场赛事常规动线',
      },
    ] as const),
    climateModifiers: Object.freeze([
      {
        climateKey: 'sudden_shower',
        label: '午后骤雨',
        travelCostMultiplier: 1.4,
        logisticsNote: '天然制造共撑一把伞与屋檐避雨的近距契机',
      },
      {
        climateKey: 'first_snow',
        label: '初雪傍晚',
        travelCostMultiplier: 1.3,
        logisticsNote: '增强温差触感与节令仪式记忆点',
      },
    ] as const),
  }),
]);

export function getAtlasGenrePreset(presetId: string): AtlasGenrePreset | undefined {
  const trimmed = presetId.trim();
  if (!trimmed) return undefined;
  return BUILTIN_ATLAS_GENRE_PRESETS.find((preset) => preset.presetId === trimmed);
}

export function resolveAtlasGenrePresetForGenres(genreTags: readonly string[]): AtlasGenrePreset {
  const normalized = genreTags.map((t) => t.trim().toLowerCase()).filter(Boolean);
  for (const preset of BUILTIN_ATLAS_GENRE_PRESETS) {
    if (preset.genreTags.some((tag) => normalized.includes(tag.toLowerCase()))) {
      return preset;
    }
  }
  return BUILTIN_ATLAS_GENRE_PRESETS[0]!;
}
