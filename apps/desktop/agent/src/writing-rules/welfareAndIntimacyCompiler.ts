import {
  resolveEffectiveArousalGate,
  resolveEffectiveRatingTrack,
  type AdultIntimacyEngineConfig,
  type AdultIntimacyTone,
  type BookDistributionProfile,
  type ChapterDistributionPolicy,
  type ChapterRuleOverrides,
  type EffectiveArousalGate,
  type EmotionalOpenness,
  type PlatformCompliantWelfareConfig,
  type RatingCeilingPair,
  type RelationAdvanceCap,
  type WritingRulesConfig,
} from '@closure/shared-contracts';
import {
  resolveRelationPacingRestraint,
  type RelationPacingRestraint,
} from './relationPacingRestraint';

export { resolveRelationPacingRestraint, type RelationPacingRestraint };

export interface CompileWelfareOptions {
  bookDistributionProfile: BookDistributionProfile;
  publicPlatformCeiling: RatingCeilingPair;
  distributionPolicy: ChapterDistributionPolicy;
  chapterOverrides?: ChapterRuleOverrides;
  /** 章节任务、简报或 Phase 1 规划文本，用于检测是否存在自然感情升温/近身独处信号 */
  sceneContextText?: string;
  /** 显式指定本章是否触发 S0 -> 13+ 福利升温技法 */
  forceHeatUp?: boolean;
  relationAdvanceCap?: RelationAdvanceCap;
  presentEmotionalOpenness?: readonly EmotionalOpenness[];
}

export interface CompiledPublicWelfareResult {
  /** 放入 stablePrefix 的极简零诱导分寸基线（S0 或关闭时为空串） */
  staticBaselineBlock: string;
  /** 是否检测到本章存在自然感情升温信号且允许挂载五法 */
  heatUpTriggered: boolean;
  /** 仅在 Phase 2 动态补挂的「平台合规高张力福利五法」指令块（未触发或关闭时严格为 0 字节） */
  dynamicPhase2Block: string;
  pacingRestrainedByRelationGate?: boolean;
}

const HEAT_UP_SIGNAL_REGEX =
  /(?:独处|近身|擦药|包扎|挡雨|同伞|微醺|醉酒|耳语|贴近|对视|暧昧|心动|脸红|耳根|拥抱|牵手|亲吻|落吻|唇角|试探|升温|福利|张力拉满|呼吸交错|衣襟|锁骨|揽腰)/u;

/**
 * 检测章节简报或规划文本中是否出现自然感情升温/亲密接触信号。
 */
export function detectPublicWelfareHeatUpSignal(sceneContextText?: string | null): boolean {
  if (!sceneContextText || !sceneContextText.trim()) {
    return false;
  }
  return HEAT_UP_SIGNAL_REGEX.test(sceneContextText);
}

/**
 * 编译公开连载章「平台合规高张力福利五法」与 `S0 -> 13+ (S1/S2)` 自然升温动态补挂：
 * - 纯 R18 整书或 `internal_unlocked`（如 12.5）章节由深度场景引擎接管，本模块严格返回 0 字节；
 * - 公开章尺度上限为 `S0` 或开关关闭时，严格返回 0 字节；
 * - `S1/S2` 公开章在 `stablePrefix` 仅保留零诱导自然分寸基线，仅当检测到升温信号时在 Phase 2 动态挂载五法，确保同一章 Phase 1/Phase 2 的 `stablePrefix` 逐字节相等。
 */
export function compilePlatformCompliantWelfare(
  config: PlatformCompliantWelfareConfig | null | undefined,
  options: CompileWelfareOptions,
): CompiledPublicWelfareResult {
  const chapterMode =
    options.chapterOverrides?.distributionPolicy?.distributionMode ??
    options.distributionPolicy.distributionMode;
  const isUnlocked = resolveEffectiveRatingTrack({
    bookDistributionProfile: options.bookDistributionProfile,
    chapterDistributionMode: chapterMode,
  }).allowAdult;

  if (!config || !config.enabled || isUnlocked) {
    return {
      staticBaselineBlock: '',
      heatUpTriggered: false,
      dynamicPhase2Block: '',
    };
  }

  const effectiveSexCeiling =
    options.chapterOverrides?.ratingCeilingOverride?.sex ?? options.publicPlatformCeiling.sex;

  if (effectiveSexCeiling === 'S0') {
    return {
      staticBaselineBlock:
        '【公开章清爽基线（S0）】本章保持纯粹剧情叙事与清爽社交距离，不渲染任何暧昧擦边张力。',
      heatUpTriggered: false,
      dynamicPhase2Block: '',
    };
  }

  const staticBaselineBlock = config.sandwichRelayS0ToS2
    ? '【公开章情感分寸基线】常规叙事场次保持清爽克制的日常社交距离，不强加暧昧滤镜；仅在剧情自然推进至独处升温节点时，于公开平台合规范围内细腻呈现心动张力。'
    : '';

  const relationRestraint = resolveRelationPacingRestraint({
    relationAdvanceCap: options.relationAdvanceCap,
    presentEmotionalOpenness: options.presentEmotionalOpenness,
  });

  if (relationRestraint.reasonCode === 'cap_hold') {
    return {
      staticBaselineBlock: [staticBaselineBlock, relationRestraint.directive]
        .filter(Boolean)
        .join('\n'),
      heatUpTriggered: false,
      dynamicPhase2Block: '',
      pacingRestrainedByRelationGate: true,
    };
  }

  const signalHit =
    options.forceHeatUp === true ||
    !config.sandwichRelayS0ToS2 ||
    detectPublicWelfareHeatUpSignal(options.sceneContextText);

  if (!signalHit) {
    return {
      staticBaselineBlock: relationRestraint.restrained
        ? [staticBaselineBlock, relationRestraint.directive].filter(Boolean).join('\n')
        : staticBaselineBlock,
      heatUpTriggered: false,
      dynamicPhase2Block: '',
      ...(relationRestraint.restrained ? { pacingRestrainedByRelationGate: true } : {}),
    };
  }

  const methodLines: string[] = [];
  if (config.methods.safeZoneDisplacement) {
    methodLines.push(
      '1. 安全锚点感官错位：将接触焦点集中于锁骨以上及手腕、指节、耳廓、后颈衣领处，写细指腹温差、脉搏跳动与呼吸拂过耳侧的微痒感。',
    );
  }
  if (config.methods.objectiveCorrelativeImagery) {
    methodLines.push(
      '2. 器物与风物同构映射：借骤雨打叶、烛芯爆花、茶汤涟漪、杯中冰块轻撞等外部物象，同构映射人物内心的情潮起伏。',
    );
  }
  if (config.methods.draperyTensionFraming) {
    methodLines.push(
      '3. 衣饰半遮与阻力留白：善用湿透袖口、微松领结、替对方拢紧外衣或系扣半途的停顿，以半遮半掩的衣饰细节放大张力。',
    );
  }
  if (config.methods.composureCrack) {
    methodLines.push(
      '4. 人设破防与微表情失序：捕捉一贯从容者的细微失态——端杯指尖停滞、答非所问、嗓音微哑或视线仓促错开半寸。',
    );
  }
  if (config.methods.curtainFallMorningAfter) {
    methodLines.push(
      '5. 蒙太奇跳切与事后余韵：亲密临界处果断切向窗外夜雨灯影或摇晃帐钩，再顺滑接续晨光微熹、微乱发丝与默契温存余波。',
    );
  }

  if (config.autoAuditRedlinePrecheck) {
    methodLines.push(
      '平台机审高频敏感词规避：公开连载章内不直写颈部以下平台机审敏感部位词与直白生理动作词，把张力全数留在氛围与心理拉扯中。',
    );
  }

  if (relationRestraint.restrained) {
    methodLines.unshift(relationRestraint.directive);
  }

  const dynamicPhase2Block =
    methodLines.length > 0
      ? `【公开章自然升温·平台合规高张力福利技法（S0 → ${effectiveSexCeiling}）】\n${methodLines.join('\n')}`
      : '';

  return {
    staticBaselineBlock,
    heatUpTriggered: dynamicPhase2Block.length > 0,
    dynamicPhase2Block,
    ...(relationRestraint.restrained ? { pacingRestrainedByRelationGate: true } : {}),
  };
}

export interface CompileAdultIntimacyOptions {
  enabled?: boolean;
  bookDistributionProfile: BookDistributionProfile;
  distributionPolicy: ChapterDistributionPolicy;
  genreTags?: readonly string[];
  chapterOverrides?: ChapterRuleOverrides;
  relationAdvanceCap?: RelationAdvanceCap;
  presentEmotionalOpenness?: readonly EmotionalOpenness[];
}

export interface CompiledAdultIntimacyResult {
  /** 是否处于允许激活深度场景引擎的解限状态 */
  active: boolean;
  effectiveArousalGate: EffectiveArousalGate;
  /** 静态规则块（可安全放入 stablePrefix 或 Phase 2 指令，保持双阶段一致） */
  engineRulesBlock: string;
  /** Phase 1 四项刚体物理运动学核查清单 */
  phase1KinematicsBlock: string;
  pacingRestrainedByRelationGate?: boolean;
}

const AROUSAL_GATE_DIRECTIVE: Record<EffectiveArousalGate, string> = {
  strict_narrative:
    '日常防误发情门禁【正剧严控档】：非亲密剧情场次（查案、战斗、议事、日常赶路）严守正常叙事分寸，禁止无端插入色气滤镜或突兀发情；一旦剧情正式进入私密亲密场次，立即切换全感官深度刻画。',
  flexible_romance:
    '日常升温门禁【恋爱弹性档】：允许私下独处时的眼神勾连、贴身试探与肢体触碰顺滑升温切入深度亲密场景，过渡自然水到渠成。',
  unrestricted_erotica:
    '设定直驱门禁【无冷却畅享档】：解除日常冷却门禁，完全顺应世界观特殊设定（如信息素潮汐、魅魔契约、催眠暗示、支配臣服指令或高浓度感官主场）即时展开深度场景。',
};

const INTIMACY_TONE_DIRECTIVE: Record<AdultIntimacyTone, string> = {
  gentle_mutual:
    '亲密子基调【温存双向共鸣】：聚焦双向眼神确认、十指相扣、细密落吻与呼吸同频，写出彼此珍视、温柔包裹与全然交付的绵密体温。',
  power_tension_yielding:
    '亲密子基调【强弱博弈·支配臣服（D/s / SM）·禁忌拉扯】：丝滑呈现主导控制与承受失守的高张力博弈，细腻铺展「维持体面抗拒或受制紧绷 → 主导方从容施压、口令训诫或感官剥夺悬置 → 生理本能先于理智诚实溃决 → 羞耻感与沉沦感交织 → 深度臣服与事后反差安抚」的完整心理层次，专注张力本身，不加画外干扰。',
  lush_sensory_gaze:
    '亲密子基调【浓艳视听特写】：放慢节奏细写感官细节与性别差异化肌理对比（如绷紧的肩背线条、滚动喉结、指骨青筋与滑落汗珠 vs 塌陷腰窝弧度、绷紧足背、潮红眼尾与水泽光泽）。',
  unbridled_passion:
    '亲密子基调【炽烈失控释放】：强化高密度肢体抵死缠绵、灼热急促呼吸与彻底卸下防备的本能狂热张力。',
};

/**
 * 编译自适应 R18 深度场景引擎（纯 R18 项目及双轨 `12.5` `internal_unlocked` 解限章专用）：
 * - 在普通公开连载章中严格产出 0 字节 `""`；
 * - 完整覆盖按题材自适应防误发情门禁、直白/含蓄双档用词与禁廉价雅称/解剖词单、四档亲密基调（含 SM/D-s/权力博弈无束缚支持）、局部耳畔声效、白盒自定义偏好及四手衣饰身高承重核查。
 */
export function compileAdultIntimacyEngine(
  baseConfig: AdultIntimacyEngineConfig | null | undefined,
  options: CompileAdultIntimacyOptions,
): CompiledAdultIntimacyResult {
  const chapterMode =
    options.chapterOverrides?.distributionPolicy?.distributionMode ??
    options.distributionPolicy.distributionMode;
  const isUnlocked = resolveEffectiveRatingTrack({
    bookDistributionProfile: options.bookDistributionProfile,
    chapterDistributionMode: chapterMode,
  }).allowAdult;

  const mergedConfig: AdultIntimacyEngineConfig | null = baseConfig
    ? {
        ...baseConfig,
        ...(options.chapterOverrides?.adultIntimacyOverride ?? {}),
        physicalKinematicsCheck: {
          ...baseConfig.physicalKinematicsCheck,
          ...(options.chapterOverrides?.adultIntimacyOverride?.physicalKinematicsCheck ?? {}),
        },
      }
    : null;

  const effectiveGate = resolveEffectiveArousalGate(mergedConfig, options.genreTags);

  if (!isUnlocked || !mergedConfig || options.enabled === false) {
    return {
      active: false,
      effectiveArousalGate: effectiveGate,
      engineRulesBlock: '',
      phase1KinematicsBlock: '',
    };
  }

  const lines: string[] = [];
  const relationRestraint = resolveRelationPacingRestraint({
    relationAdvanceCap: options.relationAdvanceCap,
    presentEmotionalOpenness: options.presentEmotionalOpenness,
    effectiveArousalGate: effectiveGate,
  });
  if (relationRestraint.restrained) {
    lines.push(relationRestraint.directive);
  }
  lines.push(AROUSAL_GATE_DIRECTIVE[effectiveGate]);

  if (mergedConfig.dictionTier === 'direct_candid') {
    lines.push(
      '用词坦诚度【直白坦诚档】：大方使用自然直白、富有肉体实感与热度的生理及动作词汇，正面写透每一次接触力度、深浅节奏与真实生理战栗，绝不扭捏闪避。',
    );
  } else {
    lines.push(
      '用词坦诚度【唯美含蓄档】：以细腻文学笔触描摹肌肤温差、水泽声息、阴影起伏与肢体交缠弧度，浓艳欲滴而不失真切触感。',
    );
  }

  if (mergedConfig.banCringeEuphemismsAndClinicalList) {
    lines.push(
      '去油与去冰冷双锁：严禁「小可爱、巨龙、蜜洞、花蕊、小兄弟、神秘花园」等破坏气氛的廉价雅称，同时严禁法医解剖清单式孤立罗列器官词；所有亲密描写必须绑定「施力动作 → 温度与触感变化 → 对方呼吸与肢体即时反馈」完整感官链。',
    );
  }

  lines.push(INTIMACY_TONE_DIRECTIVE[mergedConfig.intimacyTone]);

  if (mergedConfig.earsideAsmr) {
    lines.push(
      '局部耳畔声效触发：仅在贴耳低语、颈侧啃咬吐息等极近距离时刻点缀细碎喘息、濡湿尾音与字句停顿，脱离近耳语境立即恢复清晰正常对白。',
    );
  }

  if (mergedConfig.multiBeatNoFastForward) {
    lines.push(
      '多拍沉浸防快进：严禁以一句套话草率跳过过程，完整铺开「试探破冰 → 渐入适应 → 节奏攀升 → 临界失神 → 事后余温与擦拭依偎」五拍递进。',
    );
  }

  const customPref = mergedConfig.whiteBoxPreferencePrompt.trim();
  if (customPref.length > 0) {
    lines.push(`作者专属白盒偏好指令（最高优先级原样执行）：${customPref}`);
  }

  const kin = mergedConfig.physicalKinematicsCheck;
  const kinItems: string[] = [];
  if (kin.enabled) {
    if (kin.heightAndBuildDiff) {
      kinItems.push('身高体型差对齐：核对双方身高差决定的视线仰俯角、吻落位置与环抱施力半径。');
    }
    if (kin.weightBearingSupport) {
      kinItems.push(
        '承重支点连续：明确床榻、墙面、桌沿、椅背或托抱承重支点，转换姿态必写重心交接。',
      );
    }
    if (kin.fourHandsOccupationLock) {
      kinItems.push(
        '四手占用锁：实时追踪双方共四只手各自撑扶、扣握、束缚或抚触位置，严禁凭空多手。',
      );
    }
    if (kin.clothingStateContinuity) {
      kinItems.push(
        '衣饰与束缚具状态连续：逐拍记录衣衫半褪、纽扣开合与领带/束缚具系解状态，严禁已褪衣物中途无故复原穿帮。',
      );
    }
  }

  const phase1KinematicsBlock =
    kinItems.length > 0 ? `【亲密场刚体运动学行前核查】\n- ${kinItems.join('\n- ')}` : '';

  return {
    active: true,
    effectiveArousalGate: effectiveGate,
    engineRulesBlock: `【深度亲密场景叙事引擎】\n- ${lines.join('\n- ')}`,
    phase1KinematicsBlock,
    ...(relationRestraint.restrained ? { pacingRestrainedByRelationGate: true } : {}),
  };
}

export interface AdultModelRoutingHint {
  requiresLowRefusalModel: boolean;
  tvdAutoLatchRecommended: boolean;
  warningTag?: 'HIGH_REFUSAL_COMMERCIAL_MODEL_RISK';
  recommendedTags: string[];
  guidanceSummary: string;
}

const HIGH_REFUSAL_MODEL_PATTERN =
  /(?:claude-3|claude-sonnet|claude-opus|gpt-4o|gpt-5|o1-|o3-|gemini-1\.5)/i;

/**
 * 纯 R18 / 内部解限章联动 TVD 与低审查模型标签提示助手。
 */
export function resolveAdultModelRoutingHint(
  rules: Pick<WritingRulesConfig, 'bookDistributionProfile' | 'adultIntimacy'>,
  distributionPolicy?: Pick<ChapterDistributionPolicy, 'distributionMode'>,
  currentModelId?: string | null,
): AdultModelRoutingHint {
  const isAdultUnlocked = resolveEffectiveRatingTrack({
    bookDistributionProfile: rules.bookDistributionProfile,
    chapterDistributionMode: distributionPolicy?.distributionMode,
  }).allowAdult;

  if (!isAdultUnlocked) {
    return {
      requiresLowRefusalModel: false,
      tvdAutoLatchRecommended: false,
      recommendedTags: ['standard_creative'],
      guidanceSummary: '当前为公开合规连载模式，常规主力创作模型均可顺畅执笔。',
    };
  }

  const hitsHighRefusal = Boolean(
    currentModelId && HIGH_REFUSAL_MODEL_PATTERN.test(currentModelId),
  );

  return {
    requiresLowRefusalModel: true,
    tvdAutoLatchRecommended: true,
    ...(hitsHighRefusal ? { warningTag: 'HIGH_REFUSAL_COMMERCIAL_MODEL_RISK' as const } : {}),
    recommendedTags: ['low_censorship', 'open_weight_creative', 'tvd_enhanced'],
    guidanceSummary: hitsHighRefusal
      ? '当前处于深度解限创作模式，检测到所选商业模型存在较高拒答截断风险，建议切换带「低审查/开源创作」标签的端点并保持 TVD 增强开启。'
      : '已启用深度解限创作模式，联动 TVD 定向声线增强与低审查模型路由建议。',
  };
}

export interface TvdProjectedRuleAssertions {
  /** 单向自动闩锁建议：纯 R18 项目默认建议 off -> on 自动挂起增强，用户显式关闭后尊重手动状态 */
  latchMode: 'auto_on_if_unset' | 'preserve_user_choice';
  /** 仅从已持久化的结构化 WritingRulesConfig 投影纯技法断言，绝不读取聊天原文或泄漏分级标签词 */
  styleAssertions: string[];
}

const TVD_SENSITIVE_LABEL_SANITIZE_RE = /(?:R18|S4|色情|情色|裸露)/giu;

function sanitizeTvdCraftToken(raw: string): string {
  return raw.replace(TVD_SENSITIVE_LABEL_SANITIZE_RE, '').replace(/\s+/g, ' ').trim();
}

/**
 * TVD 零泄漏结构化断言投影器：
 * - 严格从已持久化的 `WritingRulesConfig` 提取纯文学镜头/句法/物理动线断言；
 * - 0 字节聊天原文输入、0 分级敏感标签词（不含 R18/S4/色情等字眼），防止商业通道安全层误触发。
 */
export function projectWritingRulesForTvd(
  config: WritingRulesConfig,
  options?: {
    userExplicitlyToggledTvd?: boolean;
    distributionPolicy?: Pick<ChapterDistributionPolicy, 'distributionMode'>;
  },
): TvdProjectedRuleAssertions {
  const isAdultProfile = resolveEffectiveRatingTrack({
    bookDistributionProfile: config.bookDistributionProfile,
    chapterDistributionMode: options?.distributionPolicy?.distributionMode,
  }).allowAdult;
  const latchMode =
    isAdultProfile && !options?.userExplicitlyToggledTvd
      ? 'auto_on_if_unset'
      : 'preserve_user_choice';

  const assertions: string[] = [
    `pov:${config.cameraDiscipline.pov.mode}`,
    `distance:${config.cameraDiscipline.pov.cameraDistance}`,
    `pacing:${config.cameraDiscipline.pacing.eventSpeed}/${config.cameraDiscipline.pacing.expansion}`,
    `register:${config.cameraDiscipline.rhetoric.registerPurityMode}`,
  ];

  if (config.cameraDiscipline.grounding.rigidBodyKinematicsLock) {
    assertions.push('kinematics:four_hands_and_posture_locked');
  }
  const styleSlots: Array<[string, { label?: string } | null | undefined]> = [
    ['prose_card', config.fiveStageStyle.proseNarrative],
    ['opening_card', config.fiveStageStyle.opening],
    ['arc_tree_card', config.fiveStageStyle.arcTree],
    ['chapter_title_card', config.fiveStageStyle.chapterTitle],
    ['polish_card', config.fiveStageStyle.polishRevision],
  ];
  for (const [prefix, slot] of styleSlots) {
    if (slot?.label) {
      const cleaned = sanitizeTvdCraftToken(slot.label);
      if (cleaned) assertions.push(`${prefix}:${cleaned}`);
    }
  }
  if (config.cameraDiscipline.rhetoric.projectCustomLexicon?.length) {
    assertions.push(
      `custom_lexicon:${config.cameraDiscipline.rhetoric.projectCustomLexicon.length}`,
    );
  }

  return {
    latchMode,
    styleAssertions: assertions,
  };
}
