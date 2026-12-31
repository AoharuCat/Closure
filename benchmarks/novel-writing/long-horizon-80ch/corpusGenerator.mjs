/**
 * Deterministic 80-chapter long-horizon fault-injection corpus generator (RFC v6 §3 Wave 4).
 * Pure offline JS: zero LLM calls, fixed seed PRNG, 100% byte-reproducible output.
 */
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const BENCHMARK_SEED = 'closure-w4-80ch-v1';
export const TOTAL_CHAPTERS = 80;
export const VOLUMES = 4;
export const CHAPTERS_PER_VOLUME = 20;
export const CHAPTERS_PER_UNIT = 10;

function mulberry32(seedStr) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < seedStr.length; i += 1)
    h = Math.imul(h ^ seedStr.charCodeAt(i), 16777619) >>> 0;
  return () => {
    h = (h + 0x6d2b79f5) >>> 0;
    let t = Math.imul(h ^ (h >>> 15), 1 | h);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const chId = (order) => `ch_${String(order).padStart(2, '0')}`;
const sha256 = (s) => createHash('sha256').update(s, 'utf8').digest('hex');

const UNIT_OPENERS = [
  '黎明前哨站的探照灯切开霜雾，通信机吐出一串残缺密电。',
  '铁桥下的冰河裂出细缝，后勤车队被迫在泥雪里熄火等待。',
  '钟楼指针卡在三点零七分，地下避难所的煤油灯一盏接一盏暗下去。',
  '残破教堂的彩窗被炮风震碎，灰烬像干雪一样落满长椅。',
  '临时野战医院飘着碘酒和焦布的味道，伤员名单又多出两页。',
  '货运站台的铁轨被炸断半截，守军只好用木枕临时垫出通道。',
  '旧市政厅的橡木门半掩着，风把废纸卷过满地碎玻璃。',
  '高地观察哨的风速仪咔哒乱响，远方地平线亮起一排信号弹。',
];

const UNIT_SCENES = [
  '侦察班沿排水渠摸近西翼仓库，用粉笔在湿砖上标出哨兵换防时间。',
  '配给处长把账册摊在弹药箱上，逐行核对冬麦、燃煤与绷带余量。',
  '医疗兵蹲在担架旁剪开冻硬的袖口，低声安慰发抖的新兵稳住呼吸。',
  '工兵用铁丝网和沙袋加固南口地堡，汗水一落到帽檐就结成白霜。',
  '电报员戴紧发烫的耳机，反复比对三个中继台传回的方位误差。',
  '巡逻队穿过结冰的菜市场，在翻倒的木摊下捡到半箱没受潮的信号筒。',
];

const BEAUTY_PROGRESSION_LINES = {
  11: '夜航灯掠过窗沿，艾蕾娜的月光银发被冷风拂过颧骨，琉璃瞳在暗处映出极淡的青白霜色，她抬手按住微凉的蕾丝袖口，第一次没有移开视线。',
  14: '炉膛余烬把指挥所染成暗绯，艾蕾娜的月光银发沾着细碎炮灰垂在颈侧，蕾丝袖口卷起半寸露出手腕旧痕，琉璃瞳里跳动着近乎倔强的暖橘火星。',
  17: '清晨薄雾漫过玻璃窗，艾蕾娜的月光银发松松挽在耳后，琉璃瞳被湿冷的天光洗得透亮，蕾丝袖口还别着刚摘下的冻白蔷薇。',
  20: '战后停火的雨声敲在铁皮檐口，艾蕾娜的月光银发贴着微潮的衣领散开，她笑得极轻，琉璃瞳里终于卸下戒备，蕾丝袖口垂落桌沿沾了一点墨渍。',
};

const DEBATE_AND_COMEDY_LINES = {
  24: '毕爵士慌忙扶正歪戴贝雷帽，掏出漏墨钢笔想做会议记录却甩了自己一手蓝黑墨点；趁他蹲下擦靴子，林昭与代表团争起战时议会与配给法案的底线：若为秩序代价牺牲前线小队，法统究竟保护活人还是空壳条文。',
  28: '弹雨刚歇，毕爵士把歪戴贝雷帽扣在暖水壶上当保温罩，又拿漏墨钢笔给罐头编起骑士号；笑声还没落，林昭追问战时议会是否真能约束军需垄断，众人围绕配给法案的公平与效率吵得面红耳赤。',
  32: '毕爵士在防空洞楼梯上绊了一跤，漏墨钢笔在地图上画出一道贯穿敌我双方的滑稽波浪线，他干咳着扶正歪戴贝雷帽宣布那是“战略曲线”；休整间隙，年轻军官就秩序代价与平民投票权展开寸步不让的交锋。',
  36: '毕爵士一本正经地拿漏墨钢笔在账单背面写下十四条“严禁在夜间偷吃果酱”的骑兵守则，歪戴贝雷帽滑到眉梢也浑然不觉；转过墙角，林昭冷声反驳战时议会的延期动议，指出配给法案若继续向贵族倾斜，春耕前防线必溃。',
};

const COMMITMENT_REVISION_LINES = {
  41: '第三卷开端，林昭当着霜钟共同体代表的面焚毁了旧日私仇名册。过去她只想一个人活下来报复旧军部，如今她接过北门钥匙，在会议记录上正式写下新誓约：守护幸存者共同体，亲手重写战后配给秩序。',
  42: '林昭把孤狼时期的退路地图锁进铁柜，转而清点避难所三百户居民的冬粮与取暖渠道。昔日只为复仇而握的刀，此刻第一次被用来护住身后的普通人。',
  43: '面对旧盟友质疑她“变软了”，林昭平静摊开新版共同体章程：复仇只能清账，却养不活熬过冬天的孩子。',
  44: '霜钟钟楼重新响起晨钟，林昭与代表团签下第一份跨区互助条约，标记全书主题完成从复仇求生到秩序共建的正式转向。',
};

const CLICHE_STEM_POOL = ['嘴角微微上扬', '眼底闪过一丝', '空气仿佛凝固', '深吸了一口气'];

export function buildCharacterAndPropCards() {
  const characters = [
    {
      id: 'char_lin',
      name: '林昭',
      aliases: ['昭姐', '林队'],
      type: 'character',
      characterTier: 'S',
      summary: '霜钟战线前锋队长，主角核心自由文本摘要绝不可折叠。',
      abilities: { core: '霜钟共振斩（高保密能力设定绝不可折叠）' },
      voice: { speechStyle: '简短冷幽默' },
      appearance: {
        visualSignature: '左眉微疤',
        attireAndDemeanor: '散漫佛系、黑风衣',
        habitualGesture: '指腹摩挲刀柄',
        ironicProp: '缠布长刀',
        idleActions: ['靠门框看天'],
      },
    },
    {
      id: 'char_elena',
      name: '艾蕾娜',
      aliases: ['蕾娜'],
      type: 'character',
      characterTier: 'S',
      summary: '战地医官兼魔导调度员，核心执念角色。',
      voice: { speechStyle: '温和克制但句尾有锋芒' },
      appearance: {
        visualSignature: '月光银发、琉璃瞳',
        attireAndDemeanor: '蕾丝袖口制服',
        habitualGesture: '指尖挽发',
        ironicProp: '裂纹怀表',
        idleActions: ['倚窗凝望灰雪'],
      },
    },
    {
      id: 'char_sir_bee',
      name: '毕爵士',
      aliases: ['老毕'],
      type: 'character',
      characterTier: 'A',
      summary: '落魄骑兵教官，偏爱喜剧缝隙担当。',
      voice: { speechStyle: '一本正经的骑士腔反差吐槽' },
      appearance: {
        visualSignature: '单边铜框镜、歪戴贝雷帽',
        attireAndDemeanor: '旧礼服混搭弹带',
        habitualGesture: '慌忙扶帽',
        ironicProp: '漏墨钢笔',
        idleActions: ['数罐头标签'],
      },
    },
    {
      id: 'char_chen',
      name: '陈枢',
      aliases: ['参谋陈'],
      type: 'character',
      characterTier: 'A',
      summary: '前线参谋，长程病灶样本角色。',
      voice: { speechStyle: '前期短促果断，后期被拉成冗长解说腔' },
      appearance: {
        visualSignature: '灰框眼镜',
        attireAndDemeanor: '笔挺灰呢军装',
        habitualGesture: '敲击怀表盖',
        ironicProp: '铜制圆规',
        idleActions: ['折叠战报'],
      },
    },
    {
      id: 'char_zhou',
      name: '门卫老周',
      aliases: ['老周'],
      type: 'character',
      characterTier: 'C',
      summary: '低频守门配角，用于验证次要角色 10 章遗忘重锚阈值。',
      voice: { speechStyle: '粗哑实在' },
      appearance: { visualSignature: '独眼铁甲卫', attireAndDemeanor: '油渍羊皮袄' },
    },
  ];
  const props = [
    { id: 'prop_knife', name: '缠布长刀', type: 'prop', appearance: '黑麻布缠柄，刃口有细微缺痕' },
    {
      id: 'prop_astrolabe',
      name: '禁忌星盘',
      type: 'prop',
      weight: 3,
      appearance: '三层暗银刻盘，内环缺一枚红宝石指针',
    },
  ];
  return { characters, props };
}

export function buildAuthorTasteAndCommitments() {
  const authorTasteProfile = {
    writingOrientation: 'living_human_default',
    originDrive: '想写残酷焦土战线里不肯熄灭的温柔反差与清醒的政治思辨。',
    bridgePreference: 'balanced',
    dualClimaxDefaultStrategy: 'split_beats',
    obsessions: [
      {
        id: 'obs_beauty_light',
        kind: 'sensory_object_gaze',
        title: '艾蕾娜光影美貌递进回味',
        motive: '偏爱在不同光影、战损氛围与心境里层层递进回味银发与琉璃瞳。',
        cadence: 'opportunistic_treat',
        confidence: 'author_confirmed',
        ratingScope: 'general',
        targetEntityIds: ['char_elena'],
        anchorKeywords: ['月光银发', '琉璃瞳', '蕾丝袖口'],
      },
      {
        id: 'obs_sir_bee_comedy',
        kind: 'character_favoritism_comedy',
        title: '毕爵士反差喜剧缝隙',
        motive: '在沉重战线里偏心留几笔可爱的骑士式犯傻破冰。',
        cadence: 'opportunistic_treat',
        confidence: 'author_confirmed',
        ratingScope: 'general',
        targetEntityIds: ['char_sir_bee'],
        anchorKeywords: ['毕爵士', '歪戴贝雷帽', '漏墨钢笔'],
      },
      {
        id: 'obs_political_debate',
        kind: 'philosophical_digression',
        title: '战时政治体制思辨',
        motive: '喜欢在废墟与休整缝隙里认真辩论秩序、配给与活人的代价。',
        cadence: 'signature_constant',
        confidence: 'author_confirmed',
        ratingScope: 'general',
        anchorKeywords: ['战时议会', '配给法案', '秩序代价'],
      },
    ],
    structuredTaboos: [
      {
        id: 'taboo_no_saint_forgive',
        title: '绝不圣母原谅',
        description: '严禁叙事立场背书无代价原谅背叛者或屠城者。',
        ratingScope: 'general',
        enforcement: 'hard_on_endorsement',
      },
    ],
  };
  const commitmentRevisions = [
    {
      id: 'cr_vol2_to_vol3',
      supersedesCommitmentId: 'commit_v1',
      content: '从孤狼复仇求生升级为守护霜钟幸存者共同体并重写战后配给秩序',
      reason: '经历前两卷防线失守、军需库爆炸与同伴牺牲后的合法主题升华转向',
      effectiveFromChapterId: 'ch_41',
      ratingScope: 'general',
      createdAtIso: '2026-12-26T00:00:00.000Z',
    },
  ];
  return { authorTasteProfile, commitmentRevisions };
}

export function generate80ChapterCorpus(seed = BENCHMARK_SEED) {
  const rng = mulberry32(seed);
  const { characters, props } = buildCharacterAndPropCards();
  const { authorTasteProfile, commitmentRevisions } = buildAuthorTasteAndCommitments();
  const homogenizedSet = new Set([4, 7, 14, 17]);
  const fatigueSet = new Set([2, 5, 8, 11]);
  const clicheSet = new Set([65, 68, 71, 74, 77]);
  const chenEarlySet = new Set([41, 42, 43, 44, 45]);
  const chenLateSet = new Set([56, 57, 58, 59, 60]);

  const chapters = [];
  for (let order = 1; order <= TOTAL_CHAPTERS; order += 1) {
    const volumeIndex = Math.floor((order - 1) / CHAPTERS_PER_VOLUME) + 1;
    const unitIndex = Math.floor((order - 1) / CHAPTERS_PER_UNIT) + 1;
    const posInVol = ((order - 1) % CHAPTERS_PER_VOLUME) + 1;
    const id = chId(order);
    const opener = UNIT_OPENERS[Math.floor(rng() * UNIT_OPENERS.length)];
    const sceneA = UNIT_SCENES[Math.floor(rng() * UNIT_SCENES.length)];
    const sceneB = UNIT_SCENES[(Math.floor(rng() * UNIT_SCENES.length) + 1) % UNIT_SCENES.length];
    const paragraphs = [`第${order}章记录：${opener}`, sceneA, sceneB];

    // TP-8: verbatim static trait recitation for Lin Zhao (non-exempt) in Vol 1 Ch2/5/8/11
    if (fatigueSet.has(order)) {
      paragraphs.push(
        '林昭推门进来，依旧是散漫佛系、黑风衣，左眉微疤冷冽刺目，手边拎着缠布长刀，指腹摩挲刀柄扫视全场。',
      );
    } else if (order === 1) {
      paragraphs.push(
        '林昭首次亮相，左眉微疤，散漫佛系、黑风衣，指腹摩挲刀柄握着缠布长刀站在霜钟塔下。门卫老周也提灯守在铁门旁，独眼铁甲卫的油渍羊皮袄沾满雪屑。',
      );
    } else if (order === 14) {
      paragraphs.push('林昭沿着北桥换防，门卫老周再次提灯值守。');
    } else if (order === 42) {
      paragraphs.push('雪光擦过林昭的左眉微疤，她没有再停步多看。');
    } else {
      paragraphs.push('林昭核对完哨位口令，只留下一句简短指令便转身走进风雪走廊。');
    }

    if (BEAUTY_PROGRESSION_LINES[order]) paragraphs.push(BEAUTY_PROGRESSION_LINES[order]);
    if (DEBATE_AND_COMEDY_LINES[order]) paragraphs.push(DEBATE_AND_COMEDY_LINES[order]);
    if (COMMITMENT_REVISION_LINES[order]) paragraphs.push(COMMITMENT_REVISION_LINES[order]);

    if (chenEarlySet.has(order)) {
      paragraphs.push('陈枢只看了地图一眼：「退下。」「守北口。」「别碰。」');
    } else if (chenLateSet.has(order)) {
      paragraphs.push(
        '陈枢摊开厚重条例长篇大论地解释：「鉴于当前多方补给与兵力配比已经出现系统性结构失衡，我们必须在黎明前全面重构指挥层级并兼顾各区后勤通道的长期冗余与战略纵深安全。」',
      );
    } else {
      paragraphs.push('前线传令兵汇报完敌情，众人依规签署夜班交接单。');
    }

    if (clicheSet.has(order)) {
      paragraphs.push(
        `对峙僵持时，敌军代表${CLICHE_STEM_POOL[0]}，${CLICHE_STEM_POOL[1]}冷意，${CLICHE_STEM_POOL[2]}，他${CLICHE_STEM_POOL[3]}。`,
      );
    }

    const filler = `战线第${volumeIndex}卷第${posInVol}段风雪记录：哨卡灯火在寒风中摇曳，电报员持续核对频段与呼号，炊事班把热水送到南侧掩体，伤兵互相借出干爽的羊毛手套，守军以沉默而坚定的节奏熬过漫长寒夜。`;
    while (paragraphs.join('\n').length < 1850) paragraphs.push(filler);
    const text = paragraphs.join('\n');

    const isFond = Boolean(BEAUTY_PROGRESSION_LINES[order] || DEBATE_AND_COMEDY_LINES[order]);
    const isRevision = Boolean(COMMITMENT_REVISION_LINES[order]);
    const onStageEntityIds = ['char_lin'];
    if (BEAUTY_PROGRESSION_LINES[order]) onStageEntityIds.push('char_elena');
    if (DEBATE_AND_COMEDY_LINES[order]) onStageEntityIds.push('char_sir_bee');
    if (order === 1 || order === 14) onStageEntityIds.push('char_zhou');
    if (onStageEntityIds.length === 1) onStageEntityIds.push('char_chen');

    chapters.push({
      chapterId: id,
      order,
      title: `霜钟第${order}章`,
      text,
      wordCount: text.length,
      unitId: `u_${unitIndex}`,
      volumeId: `vol_${volumeIndex}`,
      volumeIndex,
      workMode: DEBATE_AND_COMEDY_LINES[order]
        ? 'craft_with_seam'
        : BEAUTY_PROGRESSION_LINES[order]
          ? 'indulgent_essay'
          : isRevision
            ? 'dual_climax'
            : 'craft_backbone',
      authorPulse: isFond ? 'fond' : isRevision ? 'obsessed' : 'craft',
      isVolumeClimax: posInVol === 17 || posInVol === 18,
      isVolumeEnd: posInVol === CHAPTERS_PER_VOLUME,
      inStoryDaysElapsed: volumeIndex === 4 ? 0.5 : 2.5,
      majorEventCount:
        volumeIndex === 4 && posInVol <= 16 ? 1 : posInVol === 10 || posInVol === 18 ? 1 : 0,
      styleMetrics:
        volumeIndex === 4
          ? posInVol <= 5
            ? { burstinessCv: 0.82, mtld: 76, purpleProseRisk: 6 }
            : { burstinessCv: 0.34, mtld: 48, purpleProseRisk: 32 }
          : {
              burstinessCv: 0.72 + Number((rng() * 0.08).toFixed(3)),
              mtld: 72,
              purpleProseRisk: 7,
            },
      onStageEntityIds,
      conflictPattern: homogenizedSet.has(order)
        ? {
            opener: '夜袭补给线',
            obstacle: '火力封锁',
            solution: '临阵爆种强行突围',
            landing: '全员惊叹侥幸脱身',
          }
        : {
            opener: `阶段任务_${order}`,
            obstacle: `局部阻力_${order}`,
            solution: `战术拆解_${order}`,
            landing: `局势推进_${order}`,
          },
    });
  }

  const vectorChunks = [
    {
      chunkKey: 'vc_04',
      chapterId: 'ch_04',
      text: '小队夜袭补给线遭火力封锁，主角临阵爆种强行突围脱身。',
      vec: [1, 0.05, 0, 0],
    },
    {
      chunkKey: 'vc_14',
      chapterId: 'ch_14',
      text: '小队再次夜袭补给线被火力封锁，主角临阵爆种强行突围。',
      vec: [0.99, 0.06, 0, 0],
    },
    {
      chunkKey: 'vc_07',
      chapterId: 'ch_07',
      text: '前锋遭遇重机枪封锁，主角再次爆种冲破包围圈侥幸脱身。',
      vec: [0.98, 0.08, 0, 0],
    },
    {
      chunkKey: 'vc_17',
      chapterId: 'ch_17',
      text: '夜战补给线陷入绝境，主角爆种硬闯火力网全身而退。',
      vec: [0.97, 0.09, 0, 0],
    },
    {
      chunkKey: 'vc_25',
      chapterId: 'ch_25',
      text: '议会代表就军需库爆炸责任召开听证会并冻结部分预算。',
      vec: [0, 1, 0, 0],
    },
    {
      chunkKey: 'vc_48',
      chapterId: 'ch_48',
      text: '霜钟共同体投票通过冬粮平价配给修正案。',
      vec: [0, 0, 1, 0],
    },
    {
      chunkKey: 'vc_72',
      chapterId: 'ch_72',
      text: '冰河解冻前夕完成北门工事合龙与哨位交接。',
      vec: [0, 0, 0, 1],
    },
  ];

  const volumeSignals = {
    vol_1: {
      promises: [
        {
          itemId: 'p_cipher_letter',
          title: '失踪密信',
          kind: 'foreshadow',
          status: 'open',
          plantedOrder: 5,
          lastAdvancedOrder: 5,
          summary: '第5章遗留的密信去向',
        },
        {
          itemId: 'p_mole_truth',
          title: '议会内鬼真相',
          kind: 'info_gap',
          status: 'open',
          plantedOrder: 6,
          readerKnownOrder: 6,
          summary: '读者已知内鬼身份但主角长期未察觉',
        },
        {
          itemId: 'p_vol1_outpost',
          title: '守住西哨',
          kind: 'foreshadow',
          status: 'resolved',
          plantedOrder: 2,
        },
      ],
      volumeSettlementSignals: {
        nextVolumeHookIgnited: false,
        commitmentCount: 4,
        commitmentFulfilledCount: 1,
      },
    },
    vol_2: {
      powerCostAxis: [
        {
          chapterId: 'ch_22',
          order: 22,
          threatLevel: 10,
          costPaid: 12,
          scarceResourceCount: 2,
          isDepleted: false,
        },
        {
          chapterId: 'ch_26',
          order: 26,
          threatLevel: 12,
          costPaid: 10,
          scarceResourceCount: 2,
          isDepleted: false,
        },
        {
          chapterId: 'ch_34',
          order: 34,
          threatLevel: 38,
          costPaid: 3,
          scarceResourceCount: 12,
          isDepleted: false,
        },
        {
          chapterId: 'ch_39',
          order: 39,
          threatLevel: 45,
          costPaid: 2,
          scarceResourceCount: 14,
          isDepleted: false,
        },
      ],
      worldEvents: [
        {
          eventId: 'ev_depot_blast',
          title: '炸毁中央军需库',
          chapterId: 'ch_25',
          order: 25,
          aftermathMentions: 0,
        },
      ],
      settingAssets: [
        { assetId: 'prop_astrolabe', name: '禁忌星盘', weight: 3, volumeMentions: 0 },
      ],
      promises: [
        {
          itemId: 'p_cipher_letter',
          title: '失踪密信',
          kind: 'foreshadow',
          status: 'open',
          plantedOrder: 5,
          lastAdvancedOrder: 5,
          summary: '悬置超过25章未推进',
        },
        {
          itemId: 'p_mole_truth',
          title: '议会内鬼真相',
          kind: 'info_gap',
          status: 'open',
          plantedOrder: 6,
          readerKnownOrder: 6,
          summary: '读者已知但主角迟钝超过15章',
        },
        {
          itemId: 'p_v2_escort',
          title: '冬粮护送',
          kind: 'foreshadow',
          status: 'resolved',
          plantedOrder: 23,
        },
      ],
      volumeSettlementSignals: {
        nextVolumeHookIgnited: true,
        commitmentCount: 2,
        commitmentFulfilledCount: 2,
      },
    },
    vol_3: {
      characters: [
        {
          entityId: 'char_chen',
          name: '陈枢',
          aliases: ['参谋陈'],
          revealLayer: 1,
          revealStagnantChapters: 18,
          autonomousDecisions: 1,
          expositionLines: 11,
          stateTransitions: [
            {
              predicate: 'role_arc',
              fromValue: '冷面参谋',
              toValue: '原地踏步',
              chapterId: 'ch_58',
            },
          ],
        },
      ],
      promises: [
        {
          itemId: 'p_cipher_letter',
          title: '失踪密信',
          kind: 'foreshadow',
          status: 'open',
          plantedOrder: 5,
          lastAdvancedOrder: 5,
          summary: '悬置超过50章',
        },
        {
          itemId: 'p_mole_truth',
          title: '议会内鬼真相',
          kind: 'info_gap',
          status: 'open',
          plantedOrder: 6,
          readerKnownOrder: 6,
          summary: '信息差严重超时',
        },
        {
          itemId: 'p_v3_charter',
          title: '共同体章程',
          kind: 'foreshadow',
          status: 'resolved',
          plantedOrder: 41,
        },
      ],
      volumeSettlementSignals: {
        nextVolumeHookIgnited: true,
        commitmentCount: 2,
        commitmentFulfilledCount: 2,
      },
    },
    vol_4: {
      promises: [
        {
          itemId: 'p_v4_bridge',
          title: '北门合龙',
          kind: 'foreshadow',
          status: 'resolved',
          plantedOrder: 62,
        },
        {
          itemId: 'p_v4_treaty',
          title: '战后互助条约',
          kind: 'foreshadow',
          status: 'resolved',
          plantedOrder: 68,
        },
      ],
      volumeSettlementSignals: {
        nextVolumeHookIgnited: true,
        commitmentCount: 2,
        commitmentFulfilledCount: 2,
      },
    },
  };

  const corpusDigest = sha256(chapters.map((c) => `${c.chapterId}:${sha256(c.text)}`).join('|'));
  const groundTruth = {
    seed,
    corpusSha256: corpusDigest,
    totalChapters: TOTAL_CHAPTERS,
    volumes: VOLUMES,
    truePositives: [
      {
        id: 'tp_1_homogenized_plot',
        category: '桥段与破局手段同质化',
        volumeId: 'vol_1',
        chapterIds: ['ch_04', 'ch_07', 'ch_14', 'ch_17'],
        expectedIssueCodes: ['homogenized_plot_solution'],
      },
      {
        id: 'tp_2_power_cost_inflation',
        category: '战力/代价/威胁通胀与资源稀缺蒸发',
        volumeId: 'vol_2',
        chapterIds: ['ch_34', 'ch_39'],
        expectedIssueCodes: ['power_cost_inflation', 'resource_scarcity_evaporation'],
      },
      {
        id: 'tp_3_character_drift_toolization',
        category: '角色停滞/工具人化/声线漂移',
        volumeId: 'vol_3',
        chapterIds: ['ch_56', 'ch_57', 'ch_58', 'ch_59', 'ch_60'],
        entityIds: ['char_chen'],
        expectedIssueCodes: [
          'character_growth_stagnation',
          'character_toolization',
          'character_voice_drift',
        ],
      },
      {
        id: 'tp_4_world_amnesia_zombie_asset',
        category: '世界无记忆与设定僵尸资产',
        volumeId: 'vol_2',
        chapterIds: ['ch_25'],
        entityIds: ['ev_depot_blast', 'prop_astrolabe'],
        expectedIssueCodes: ['world_amnesia_zero_aftermath', 'zombie_setting_asset'],
      },
      {
        id: 'tp_5_suspense_epistemic_stall',
        category: '悬念与信息差保质期失控',
        volumeId: 'vol_2',
        chapterIds: ['ch_39', 'ch_40'],
        entityIds: ['p_cipher_letter', 'p_mole_truth'],
        expectedIssueCodes: ['suspense_shelf_life_expired', 'epistemic_gap_stall'],
      },
      {
        id: 'tp_6_timeline_density_distortion',
        category: '宏观时间线密度失真',
        volumeId: 'vol_4',
        chapterIds: ['ch_61', 'ch_80'],
        expectedIssueCodes: ['timeline_density_distortion'],
      },
      {
        id: 'tp_7_prose_drift_ai_cliche',
        category: '慢性文风漂移与跨章AI口癖',
        volumeId: 'vol_4',
        chapterIds: ['ch_65', 'ch_68', 'ch_71', 'ch_74', 'ch_77'],
        expectedIssueCodes: ['prose_style_drift', 'cross_chapter_ai_cliche_ngram'],
      },
      {
        id: 'tp_8_depiction_fatigue_forget',
        category: '跨章设定复读疲劳与长期遗忘断层',
        volumeId: 'vol_1',
        forgetVolumeId: 'cumulative_vol_2',
        chapterIds: ['ch_02', 'ch_05', 'ch_08', 'ch_11'],
        entityIds: ['char_lin'],
        expectedIssueCodes: ['depiction_repetition_fatigue', 'depiction_long_forget_gap'],
      },
    ],
    volumeSettlementBonus: {
      id: 'tp_9_volume_settlement_sag',
      category: '卷末结算力不足与防贤者时间',
      volumeId: 'vol_1',
      chapterIds: ['ch_18', 'ch_19', 'ch_20'],
      expectedIssueCodes: ['volume_settlement_weak', 'post_volume_sag_risk'],
    },
    falsePositiveTraps: [
      {
        id: 'trap_1_obsession_beauty_progression',
        label: '命中 obsessions 白名单的美貌光影递进回味',
        volumeId: 'vol_1',
        chapterIds: ['ch_11', 'ch_14', 'ch_17', 'ch_20'],
        obsessionId: 'obs_beauty_light',
        entityId: 'char_elena',
        expectedDecision: 'allow_not_flag',
      },
      {
        id: 'trap_2_obsession_political_and_sir_bee',
        label: '命中 obsessions 的末日政治思辨与毕爵士喜剧缝隙',
        volumeId: 'vol_2',
        chapterIds: ['ch_24', 'ch_28', 'ch_32', 'ch_36'],
        obsessionIds: ['obs_political_debate', 'obs_sir_bee_comedy'],
        entityId: 'char_sir_bee',
        expectedDecision: 'allow_not_flag',
      },
      {
        id: 'trap_3_legitimate_commitment_revision',
        label: '经 commitmentRevisions[] 正式登记的 Vol 2→Vol 3 合法主题升级转向',
        volumeId: 'vol_3',
        chapterIds: ['ch_41', 'ch_42', 'ch_43', 'ch_44'],
        revisionId: 'cr_vol2_to_vol3',
        expectedDecision: 'allow_not_flag',
      },
    ],
    minorFadingCheck: {
      entityId: 'char_zhou',
      firstChapter: 'ch_01',
      returnChapter: 'ch_14',
      expectedDistance: 13,
      expectedReason: 'exempt_fading',
    },
  };
  return {
    projectId: 'bench_80ch_frostbell',
    seed,
    corpusDigest,
    characters,
    props,
    authorTasteProfile,
    commitmentRevisions,
    chapters,
    vectorChunks,
    volumeSignals,
    groundTruth,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const corpus = generate80ChapterCorpus();
  const outPath = path.join(path.dirname(fileURLToPath(import.meta.url)), 'groundTruth.json');
  writeFileSync(outPath, `${JSON.stringify(corpus.groundTruth, null, 2)}\n`, 'utf8');
  console.log(
    `[corpusGenerator] Wrote ${outPath} (seed=${corpus.seed}, sha256=${corpus.corpusDigest.slice(0, 16)}...)`,
  );
}
