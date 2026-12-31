import {
  resolveEffectiveRatingTrack,
  type BaseStylePackId,
  type BookDistributionProfile,
  CameraDisciplineConfig,
  CameraDistanceTier,
  ChapterEndingDiscipline,
  ChapterRuleOverrides,
  ContextualIntimacyPack,
  DialogueRatioTier,
  DistributionMode,
  MindIntrospectionMode,
  PacingEventSpeed,
  PacingExpansionMode,
  PovDisciplineMode,
  RegisterPurityMode,
} from '@closure/shared-contracts';
import { normalizeMutedClosureSlotsInput } from '../runtime/tavernSovereignty';

export type CameraDimensionId = 'D1' | 'D2' | 'D3' | 'D4' | 'D5' | 'D6' | 'D7' | 'D8';

export interface RuleArbitrationNotice {
  level: 1 | 2 | 3 | 4 | 5;
  code:
    | 'CHAPTER_OVERRIDE_APPLIED'
    | 'DIALOGUE_STAGE_OVERRIDES_EXPANSION'
    | 'OMNISCIENT_POV_RELAXES_SINGLE_ANCHOR'
    | 'UNLOCKED_CHAPTER_SUSPENDS_PUBLIC_SAFE_EDGE'
    | 'INFO_GAP_RELAXES_SINGLE_ANCHOR';
  summary: string;
}

export interface CompileCameraDisciplineOptions {
  /** 总开关：为 false 时编译产物严格为 0 字节 */
  enabled?: boolean;
  /** 按 D1–D8 维度独立开关；显式设为 false 的维度编译产物严格为 0 字节 */
  enabledDimensions?: Partial<Record<CameraDimensionId, boolean>>;
  /** 整书发布形态 */
  bookDistributionProfile?: BookDistributionProfile;
  /** 当前章节分发模式 */
  distributionMode?: DistributionMode;
  /** 单章临时覆写（最高优先级 Level 1） */
  chapterOverrides?: ChapterRuleOverrides;
  /** 本章信息差操控模式（reveal_first / subjective_mislead / omniscient_coincidence 触发 Level 5 机动镜头放宽） */
  manipulationModes?: readonly string[];
  /** 动作戏/悬疑戏/日常戏局部语境激活信号（缺省按配置布尔开关决定是否挂载） */
  sceneSignals?: {
    hasCombat?: boolean;
    hasSuspense?: boolean;
    hasMundane?: boolean;
    hasIntimacy?: boolean;
  };
  /** 可选酒馆文风主权静音槽位（默认 undefined 100% 保持原输出一致）。 */
  mutedSlots?: ReadonlySet<string> | readonly string[];
}

export interface CompiledCameraDisciplineResult {
  effectiveConfig: CameraDisciplineConfig;
  stableRulesBlock: string;
  phase1SelfCheckBlock: string;
  arbitrations: RuleArbitrationNotice[];
  activeForbiddenTerms: string[];
}

const SLOP_FAMILY_LEXICON: Record<string, { label: string; representativeTerms: string[] }> = {
  pie_chart_expression: {
    label: '扇形图微表情套话',
    representativeTerms: ['三分凉薄', '三分讥诮', '四分漫不经心', '嘴角勾起一抹弧度'],
  },
  industrial_cologne: {
    label: '工业香精气味模板',
    representativeTerms: ['淡淡的薄荷烟草味', '好闻的雪松气息', '凛冽的松木香'],
  },
  somatic_cliche: {
    label: '套路化生理应激词',
    representativeTerms: ['瞳孔猛地一缩', '倒吸一口凉气', '心脏漏跳了一拍', '浑身血液倒流'],
  },
  cheap_voice_eyes: {
    label: '廉价嗓音眼神套话',
    representativeTerms: ['嗓音低沉磁性', '眼底闪过一丝不易察觉', '眸色渐深', '声音沙哑得不成样子'],
  },
  predator_territory: {
    label: '动物世界捕食比喻',
    representativeTerms: ['像猎豹锁定猎物', '宣示主权般', '上位者的压迫气息'],
  },
  pseudo_medical_finance: {
    label: '出戏现代科金比喻',
    representativeTerms: ['肾上腺素飙升', '多巴胺疯狂分泌', '精密仪器般运转', '手术刀般精准'],
  },
};

const POV_MODE_DIRECTIVE: Record<PovDisciplineMode, string> = {
  first_person_limited:
    '第一人称限知（「我」）：全程锁定「我」的现场五感与所见所闻，绝不跳出描写「我」背后的盲区画面。',
  third_person_single:
    '单章单锚点第三人称限知：本章摄影机严格架设在单一视点人物肩头，禁止中途暗切他人内心视点。',
  third_person_flexible_foil:
    '第三人称机动侧写（主锚点＋高光切旁观）：以视点主角为主锚点，在关键爽点兑现、对手误判、信息差预埋或反差揭晓时刻，允许短促切入现场有身份利益关联的对手/权威/同伴做 1–3 段具象认知错位侧写，随后迅速归位主视点；严禁无序乱跳或无名路人弹幕式刷屏。',
  third_person_rotating:
    '分幕轮换第三人称限知：同一自然场次内严守单一视点人物；仅允许在明确分幕空行处切换视点锚点。',
  omniscient_observer:
    '全知调度视点：允许宏观镜头俯瞰多方动向，但单个人物发言与决策仍受其自身已知情报限制。',
  second_person_immersive:
    '第二人称沉浸（「你」）：以近身临场感推进「你」每一次视线落点与触觉反馈。',
};

const CAMERA_DISTANCE_DIRECTIVE: Record<CameraDistanceTier, string> = {
  wide_dispatch: '远景群像调度：优先交代空间格局、阵型方位与多方动作联动。',
  medium_natural: '中景自然叙事：均衡呈现人物动作交互、环境光影与对话节奏。',
  close_somatic: '近景贴身感官：拉近焦距捕捉呼吸起伏、指节微动、衣料摩擦与视线交错。',
};

const MIND_MODE_DIRECTIVE: Record<MindIntrospectionMode, string> = {
  strict_behavior_blackbox:
    '硬汉摄影机黑箱：全员禁止直接铺陈心理独白，一切情绪与算计必须转化为动作停顿、器物操作与言行错位。',
  anchor_introspection_only:
    '非视点人物心理黑箱：仅允许视点锚点人物保留克制内省；其他在场人物严禁直写心理活动（禁用「他心想/她暗道」），只能写视点人物观察到的外显微反应。',
  tactical_foil_glimpse:
    '战术侧写微露：平时严守视点锚点内省边界；仅在信息差布局、对手误判打脸或爽点结算瞬间，允许短促点破特定利益相关者的预期落差与误判失态（须绑定器物动作与立场反差，禁长篇心理独白与读心术套话）。',
  marked_inner_monologue:
    '显式内省分流：关键内心推演以简短克制的定格内省呈现，避免长篇大论阻塞现场动作流。',
};

const EVENT_SPEED_DIRECTIVE: Record<PacingEventSpeed, string> = {
  slow_linger: '慢速沉浸推进：放缓时间流速，充分展开单一场次的氛围浸润、感官肌理与潜台词拉锯。',
  steady_advance: '稳态因果推进：每场戏明确完成一项局势变化或关系刻度位移，张弛有度。',
  rapid_dense: '高密快切推进：砍除冗余过场寒暄，直奔冲突焦点与信息交割，保持紧凑压迫节奏。',
};

const EXPANSION_DIRECTIVE: Record<PacingExpansionMode, string> = {
  lean_whitespace: '留白速写展开：点到即止，少铺陈修饰，靠精炼动作与短句留白牵引想象。',
  standard_unfold: '均衡场景展开：关键转折处给足细节特写，常规过渡段干净利落带过。',
  rich_elaboration: '浓墨重彩细描：重头戏给足多感官层次、环境声画同构与慢镜头分解。',
};

const ENDING_DIRECTIVE: Record<ChapterEndingDiscipline, string> = {
  concrete_image_freeze:
    '具象画面定格收尾：章末最后一句必须停在具体的动作、器物状态或一句未尽对白上，严禁作者跳出做总结升华、下集预告或情绪点题。',
  cliffhanger_cut: '悬念陡断收尾：在异常信息揭露或抉择落槌的前半秒干脆切黑，不补解释句。',
  natural_cadence: '余韵自然收束：随场景灯火或声响渐歇自然落句，不强行制造人工惊叹钩子。',
};

const DIALOGUE_RATIO_DIRECTIVE: Record<DialogueRatioTier, string> = {
  sparse: '低对白冷叙事（对白约占15%-25%）：惜字如金，重环境行动与沉默张力。',
  balanced: '均衡叙事对白（对白约占35%-50%）：言行咬合推进，每轮对话穿插手部微动作或环境反馈。',
  dialogue_driven: '高密对白交锋（对白约占55%-70%）：以密集机锋问答与潜台词博弈驱动场面。',
  pure_dialogue_stage:
    '舞台剧式纯对白主导（对白占75%以上）：极简舞台提示动作，全靠台词节奏、打断与沉默拍点撑满张力。',
};

const REGISTER_PURITY_DIRECTIVE: Record<RegisterPurityMode, string> = {
  modern_clean:
    '现代干净白话：行文利落清爽，剔除半文半白腔与生硬翻译腔（如「我的老天鹅」「该死的甜美」）。',
  ancient_vernacular: '古典白话纯度：严禁混入现代科技术语、金融职场黑话、英语缩写与网络流行烂梗。',
  light_acg: '轻小说鲜活语感：保持灵动分镜与角色原生吐槽感，禁绝过时三次元烂梗刷屏。',
  unconstrained: '',
};

const BASE_STYLE_PACK_DIRECTIVE: Record<BaseStylePackId, string> = {
  cold_sketch: '基底句法【冷峻白描】：偏用短句与精准动词，克制形容词密度，保持冷冽纪实颗粒感。',
  web_momentum:
    '基底句法【网文强代入推进】：段落呼吸明快，多用短自然段制造视觉纵深，信息点落句清晰干脆。',
  cinematic_tension: '基底句法【电影张力镜头】：强化光影明暗、空间景深与声画错位剪辑感。',
  light_ensemble: '基底句法【群像轻快互动】：快节奏对话抛接配灵动肢体定格，冷热情绪切换干脆。',
  classical_vernacular: '基底句法【古雅洗练白话】：字句讲求声律平仄与器物风物留白，沉稳蕴藉。',
};

const INTIMACY_SUBPACK_DIRECTIVE: Record<ContextualIntimacyPack, string> = {
  platform_safe_edge:
    '局部亲密子包【合规张力留白】：靠距离逼近、呼吸交错与衣角轻碰带出暧昧张力，点到即止。',
  natural_plain: '局部亲密子包【自然平实温存】：贴合日常情侣真实肢体依偎与家常体温，清爽不造作。',
  sensory_literary: '局部亲密子包【感官文学细描】：细腻铺展肌肤温差、水泽声息与心理防线松动层次。',
  raw_direct: '局部亲密子包【直白灼热张力】：不绕弯掩饰生理渴望与肢体掌控力度，正面写透感官冲击。',
};

/**
 * 五级优先级仲裁器：消除用户组合选项与单章覆写之间的内在冲突。
 */
export function arbitrateCameraAndRuleConflicts(
  baseConfig: CameraDisciplineConfig,
  options?: CompileCameraDisciplineOptions,
): { effective: CameraDisciplineConfig; arbitrations: RuleArbitrationNotice[] } {
  const arbitrations: RuleArbitrationNotice[] = [];
  const overrides = options?.chapterOverrides;

  const effective: CameraDisciplineConfig = {
    pov: { ...baseConfig.pov },
    mind: { ...baseConfig.mind },
    pacing: { ...baseConfig.pacing },
    dialogue: { ...baseConfig.dialogue },
    grounding: { ...baseConfig.grounding },
    rhetoric: {
      ...baseConfig.rhetoric,
      enabledSlopFamilies: [...baseConfig.rhetoric.enabledSlopFamilies],
      projectCustomLexicon: [...baseConfig.rhetoric.projectCustomLexicon],
    },
    contextualSubPacks: { ...baseConfig.contextualSubPacks },
    preflight: { ...baseConfig.preflight },
  };

  // Level 1: 单章显式覆写优先于整书默认
  if (overrides) {
    let appliedOverride = false;
    if (overrides.povMode !== undefined) {
      effective.pov.mode = overrides.povMode;
      appliedOverride = true;
    }
    if (overrides.introspectionMode !== undefined) {
      effective.mind.introspectionMode = overrides.introspectionMode;
      appliedOverride = true;
    }
    if (overrides.cameraDistance !== undefined) {
      effective.pov.cameraDistance = overrides.cameraDistance;
      appliedOverride = true;
    }
    if (overrides.eventSpeed !== undefined) {
      effective.pacing.eventSpeed = overrides.eventSpeed;
      appliedOverride = true;
    }
    if (overrides.expansion !== undefined) {
      effective.pacing.expansion = overrides.expansion;
      appliedOverride = true;
    }
    if (overrides.endingDiscipline !== undefined) {
      effective.pacing.endingDiscipline = overrides.endingDiscipline;
      appliedOverride = true;
    }
    if (overrides.dialogueRatioTier !== undefined) {
      effective.dialogue.dialogueRatioTier = overrides.dialogueRatioTier;
      appliedOverride = true;
    }
    if (overrides.intimacyPackMode !== undefined) {
      effective.contextualSubPacks.intimacyWelfare = overrides.intimacyPackMode;
      appliedOverride = true;
    }
    if (appliedOverride) {
      arbitrations.push({
        level: 1,
        code: 'CHAPTER_OVERRIDE_APPLIED',
        summary: '已应用单章镜头与节奏临时覆写参数。',
      });
    }
  }

  // Level 2: 舞台剧纯对白模式自动压制浓墨重彩环境铺陈，防止左右互搏
  if (
    effective.dialogue.dialogueRatioTier === 'pure_dialogue_stage' &&
    effective.pacing.expansion === 'rich_elaboration'
  ) {
    effective.pacing.expansion = 'lean_whitespace';
    arbitrations.push({
      level: 2,
      code: 'DIALOGUE_STAGE_OVERRIDES_EXPANSION',
      summary: '纯对白舞台模式已自动将环境浓墨重彩铺陈降级为留白速写，避免打断密集台词交锋。',
    });
  }

  // Level 3: 全知调度视点或机动侧写视点与单锚点内省冲突消解——放开跨场/侧写观察但保留单角色认知边界锁
  if (
    effective.pov.mode === 'omniscient_observer' &&
    effective.mind.introspectionMode === 'anchor_introspection_only'
  ) {
    effective.mind.introspectionMode = 'marked_inner_monologue';
    arbitrations.push({
      level: 3,
      code: 'OMNISCIENT_POV_RELAXES_SINGLE_ANCHOR',
      summary: '全知调度视点已放宽单锚点视点限制，同时保留角色自身认知边界锁。',
    });
  } else if (
    effective.pov.mode === 'third_person_flexible_foil' &&
    effective.mind.introspectionMode === 'anchor_introspection_only' &&
    overrides?.introspectionMode === undefined
  ) {
    effective.mind.introspectionMode = 'tactical_foil_glimpse';
  }

  // Level 4: 纯 R18 整书或双轨 12.5 内部解限章自动解除公开章安全边缘收敛限制（public_serialized 恒定 Fail-Closed）
  const resolvedChapterMode =
    overrides?.distributionPolicy?.distributionMode ?? options?.distributionMode;
  const isUnlocked =
    options?.bookDistributionProfile !== undefined
      ? resolveEffectiveRatingTrack({
          bookDistributionProfile: options.bookDistributionProfile,
          chapterDistributionMode: resolvedChapterMode,
        }).allowAdult
      : options?.distributionMode === 'internal_unlocked';

  if (
    isUnlocked &&
    overrides?.intimacyPackMode === undefined &&
    effective.contextualSubPacks.intimacyWelfare === 'platform_safe_edge'
  ) {
    effective.contextualSubPacks.intimacyWelfare = 'sensory_literary';
    arbitrations.push({
      level: 4,
      code: 'UNLOCKED_CHAPTER_SUSPENDS_PUBLIC_SAFE_EDGE',
      summary: '内部解限/纯R18模式下已自动解除公开平台安全边缘收敛，切换至完整感官细描档。',
    });
  }

  // Level 5: 信息差操控（信息前置 / 主观误导 / 全知巧合）自动放宽单章单锚点死锁为机动侧写镜头
  const infoGapModes = options?.manipulationModes ?? [];
  const needsInfoGapCutaway = infoGapModes.some(
    (m) => m === 'reveal_first' || m === 'subjective_mislead' || m === 'omniscient_coincidence',
  );
  if (
    needsInfoGapCutaway &&
    overrides?.povMode === undefined &&
    effective.pov.mode === 'third_person_single'
  ) {
    effective.pov.mode = 'third_person_flexible_foil';
    if (
      overrides?.introspectionMode === undefined &&
      effective.mind.introspectionMode === 'anchor_introspection_only'
    ) {
      effective.mind.introspectionMode = 'tactical_foil_glimpse';
    }
    arbitrations.push({
      level: 5,
      code: 'INFO_GAP_RELAXES_SINGLE_ANCHOR',
      summary:
        '本章启用信息前置/主观误导/全知巧合信息差操控，已自动放宽单锚点死锁为机动侧写视点，允许短促切入利益相关方预埋或烘托认知差。',
    });
  }

  return { effective, arbitrations };
}

/**
 * D1–D8 镜头与叙事纪律编译器：
 * - 当总开关 `options.enabled === false`（或传入带 `enabled: false` 的对象）时，严格产出 0 字节 `""`；
 * - 任一维度或单项布尔开关关闭时，对应指令严格产出 0 字节，绝无隐性残留提示词。
 */
export function compileCameraDiscipline(
  config: (CameraDisciplineConfig & { enabled?: boolean }) | null | undefined,
  options?: CompileCameraDisciplineOptions,
): CompiledCameraDisciplineResult {
  if (!config || options?.enabled === false || config.enabled === false) {
    return {
      effectiveConfig: (config ?? {}) as CameraDisciplineConfig,
      stableRulesBlock: '',
      phase1SelfCheckBlock: '',
      arbitrations: [],
      activeForbiddenTerms: [],
    };
  }

  const muted = normalizeMutedClosureSlotsInput(options?.mutedSlots);
  const dimEnabled = (dim: CameraDimensionId): boolean =>
    options?.enabledDimensions?.[dim] !== false && !muted.has(`camera.${dim}`);
  const { effective, arbitrations } = arbitrateCameraAndRuleConflicts(config, options);

  const sections: string[] = [];
  const activeForbiddenTerms: string[] = [];

  // D1 视角视距
  if (dimEnabled('D1')) {
    const d1Lines: string[] = [
      POV_MODE_DIRECTIVE[effective.pov.mode],
      CAMERA_DISTANCE_DIRECTIVE[effective.pov.cameraDistance],
    ];
    if (effective.pov.hardLockForAutoRevise) {
      d1Lines.push('修订锁：后续润色精修严禁擅自更改本章人称与视点锚点人物。');
    }
    sections.push(`【D1 镜头视角与视距】\n- ${d1Lines.join('\n- ')}`);
  }

  // D2 心理黑箱与认知边界（`camera.D2` 静音保留 `epistemicBoundaryLock` 认知边界硬红线）
  if (options?.enabledDimensions?.D2 !== false) {
    const d2Muted = muted.has('camera.D2');
    const d2Lines: string[] = [
      ...(!d2Muted ? [MIND_MODE_DIRECTIVE[effective.mind.introspectionMode]] : []),
      ...(effective.mind.epistemicBoundaryLock
        ? [
            '认知边界锁：角色发言、推理与防备仅能基于其截止当前场次亲眼所见或亲耳所闻的情报，严禁偷看剧本提前获知未揭晓真相。',
          ]
        : []),
      ...(!d2Muted && effective.mind.relationshipMilestoneLock
        ? [
            '关系刻度锁：人物称谓亲疏、肢体接触容忍度与信任深度必须严格贴合当前关系阶段，禁止无事件催化突然跳级热络。',
          ]
        : []),
    ];
    if (d2Lines.length > 0) sections.push(`【D2 心理黑箱与认知边界】\n- ${d2Lines.join('\n- ')}`);
  }

  // D3 事件推进 × 展开 × 定格收尾
  if (dimEnabled('D3')) {
    const d3Lines: string[] = [
      EVENT_SPEED_DIRECTIVE[effective.pacing.eventSpeed],
      ...(!muted.has('length_budget') ? [EXPANSION_DIRECTIVE[effective.pacing.expansion]] : []),
      ENDING_DIRECTIVE[effective.pacing.endingDiscipline],
    ];
    if (d3Lines.length > 0) sections.push(`【D3 叙事推进与收尾定格】\n- ${d3Lines.join('\n- ')}`);
  }

  // D4 对白密度与遮名辨人
  if (dimEnabled('D4')) {
    const d4Lines: string[] = [DIALOGUE_RATIO_DIRECTIVE[effective.dialogue.dialogueRatioTier]];
    if (effective.dialogue.distinctVoiceTest) {
      d4Lines.push(
        '遮名辨人声纹与潜台词：不同角色在句长节奏、口癖切入与利益算计上鲜明区分；台词必须承载立场试探、隐瞒或推进意图，拒绝说明文式一问一答与连续无动作干聊刷屏。',
      );
    }
    if (effective.dialogue.banNarrativeEmDash) {
      d4Lines.push('叙述破折号节制：非对白打断处禁止滥用破折号「——」做解释性拖尾夹注。');
    }
    if (effective.dialogue.restraintModalParticles) {
      d4Lines.push('语气词克制：收敛句末泛滥的「呢、呀、吧、啊、哦」与连续省略号。');
    }
    sections.push(`【D4 对白密度与声纹区分】\n- ${d4Lines.join('\n- ')}`);
  }

  // D5 日常落地与刚体运动学
  if (dimEnabled('D5')) {
    const d5Lines: string[] = [];
    if (effective.grounding.mundaneAdaptability) {
      d5Lines.push(
        '日常松弛落地：非冲突过场戏允许角色正常吃饭、赶路、走神与处理琐碎生计，禁止无事硬端霸气架子。',
      );
    }
    if (effective.grounding.banProfileStatReciting) {
      d5Lines.push(
        '禁背人设与禁世界观说明书：严禁直接报身高厘米数、智商数值、人设标签或开篇大段抛世界观设定集/境界说明书，设定必须随当下危机与行动冲突按需滴灌。',
      );
    }
    if (effective.grounding.somaticMicroActionChain) {
      d5Lines.push(
        '微动作外显与四级具象侧写：情绪波动与旁观烘托优先落在有利益关联的对手/权威/同伴的器物失态与动作错位（扣杯沿、算盘落空、指节僵停、半句失声），严禁无名路人甲乙丙排比惊呼弹幕水字数。',
      );
    }
    if (effective.grounding.rigidBodyKinematicsLock) {
      d5Lines.push(
        '刚体运动学锁：严格追踪角色站坐卧姿态、空间相对距离、双手持物占用与衣饰解系状态，禁止凭空多出第三只手或瞬移贴身。',
      );
    }
    if (d5Lines.length > 0) {
      sections.push(`【D5 生活实感与物理动线】\n- ${d5Lines.join('\n- ')}`);
    }
  }

  // D6 修辞去油与语体纯度
  if (dimEnabled('D6')) {
    const muteAntiAiSlop = muted.has('anti_ai_slop');
    const d6Lines: string[] = [];
    if (!muteAntiAiSlop && effective.rhetoric.structuralRewriteOverSynonym)
      d6Lines.push(
        '去油改写原则：遇到陈旧套话时直接改写为具体现场动作与感官反应，禁止仅做生硬近义词替换。',
      );
    if (!muteAntiAiSlop && effective.rhetoric.banReportAndFinanceMetaphor)
      d6Lines.push(
        '禁公文与科金比喻：严禁出现「赋能、抓手、底层逻辑、投资回报率、精密仪器、手术刀般」等出戏比喻。',
      );
    if (!muteAntiAiSlop && effective.rhetoric.modifierAusterity)
      d6Lines.push('修饰语节制：削减「极其、无比、疯狂地、死死地、狠狠地」等透支力度的廉价副词。');
    if (!muteAntiAiSlop && effective.rhetoric.inSceneMetaphorQuota > 0)
      d6Lines.push(
        `单场显式明喻配额：同一场戏内「像/仿佛/犹如」显式比喻不超过 ${effective.rhetoric.inSceneMetaphorQuota} 处。`,
      );
    const registerLine = muted.has('prose_order')
      ? ''
      : REGISTER_PURITY_DIRECTIVE[effective.rhetoric.registerPurityMode];
    if (registerLine) d6Lines.push(registerLine);
    if (!muteAntiAiSlop && effective.rhetoric.enabledSlopFamilies.length > 0) {
      const familyLabels: string[] = [];
      for (const fam of effective.rhetoric.enabledSlopFamilies) {
        const entry = SLOP_FAMILY_LEXICON[fam];
        if (entry) {
          familyLabels.push(
            `${entry.label}（如：${entry.representativeTerms.slice(0, 2).join('、')}）`,
          );
          activeForbiddenTerms.push(...entry.representativeTerms);
        } else familyLabels.push(fam);
      }
      d6Lines.push(`重点清零高频AI套话簇：${familyLabels.join('；')}。`);
    }
    if (effective.rhetoric.projectCustomLexicon.length > 0) {
      const customTerms = effective.rhetoric.projectCustomLexicon
        .map((t) => t.trim())
        .filter((t) => t.length > 0);
      if (customTerms.length > 0) {
        activeForbiddenTerms.push(...customTerms);
        d6Lines.push(`本项目专属禁用词表：${customTerms.join('、')}。`);
      }
    }
    if (!muteAntiAiSlop && effective.rhetoric.crossChapterRepetitionWindow > 0)
      d6Lines.push(
        `跨章防复读窗口：避免重复使用最近 ${effective.rhetoric.crossChapterRepetitionWindow} 章内已高频出现的标志性四字词与比喻意象。`,
      );
    if (d6Lines.length > 0) sections.push(`【D6 修辞去油与语体纯度】\n- ${d6Lines.join('\n- ')}`);
  }

  // D7 量化基底包 × 局部语境子包
  if (dimEnabled('D7')) {
    const signals = options?.sceneSignals;
    const d7Lines: string[] = [
      ...(!muted.has('prose_order')
        ? [BASE_STYLE_PACK_DIRECTIVE[effective.contextualSubPacks.baseStylePack]]
        : []),
      ...(effective.contextualSubPacks.combatChoreography && (signals?.hasCombat ?? true)
        ? [
            '局部动作分镜子包：交手写清攻防距离、重心转换、招式落空代价与环境借力，禁止纯光效数值对轰。',
          ]
        : []),
      ...(effective.contextualSubPacks.suspenseSensory && (signals?.hasSuspense ?? true)
        ? ['局部悬疑感官子包：放大暗处声响延迟、局部冷光源阴影与器物轻微位移，压低直白惊悚词。']
        : []),
      ...(effective.contextualSubPacks.mundaneFireworks && (signals?.hasMundane ?? true)
        ? ['局部日常烟火子包：落足时令吃食温度、器物包浆触感与闲谈留白。']
        : []),
      ...((signals?.hasIntimacy ?? true) && !muted.has('intimacy_subpack')
        ? [INTIMACY_SUBPACK_DIRECTIVE[effective.contextualSubPacks.intimacyWelfare]]
        : []),
    ];
    if (d7Lines.length > 0)
      sections.push(`【D7 句法基底与局部语境子包】\n- ${d7Lines.join('\n- ')}`);
  }

  // D8 行前自检与跨章防顺拐（`camera.D8` 静音保留 `pairedPhase1SelfCheck` 情报边界核对硬红线）
  let phase1SelfCheckBlock = '';
  if (options?.enabledDimensions?.D8 !== false) {
    const d8Muted = muted.has('camera.D8');
    const d8Items: string[] = [
      ...(effective.preflight.pairedPhase1SelfCheck
        ? ['逐条核对本章视点锚点人物、在场角色已知情报边界与双手持物初始状态。']
        : []),
      ...(!d8Muted && effective.preflight.crossChapterCadenceAntiClone
        ? ['检查本章开场切入方式与收尾定格拍点，主动错开上一章的句式结构与收束套路，防止跨章顺拐。']
        : []),
      ...(!d8Muted &&
      effective.preflight.forbidPrematureFullDraftInThink &&
      !muted.has('cot_blocking')
        ? ['规划自检阶段仅输出紧凑结构化分场拍点与边界核对清单，严禁在规划阶段提前默写完整草稿。']
        : []),
    ];
    if (d8Items.length > 0)
      phase1SelfCheckBlock = `【D8 动笔前行前自检纪律】\n- ${d8Items.join('\n- ')}`;
  }

  const dedupedForbidden = Array.from(new Set(activeForbiddenTerms));

  return {
    effectiveConfig: effective,
    stableRulesBlock: sections.join('\n\n'),
    phase1SelfCheckBlock,
    arbitrations,
    activeForbiddenTerms: dedupedForbidden,
  };
}
