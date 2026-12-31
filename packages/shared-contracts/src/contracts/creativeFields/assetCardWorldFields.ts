import { z } from 'zod';

export const propFieldsSchema = z.object({
  basics: z
    .object({
      aliases: z.array(z.string()).optional(),
      type: z.string().optional(), // 武器/防具/消耗品/…（PROP_TYPE_VOCAB）
      rarity: z.string().optional(),
      system: z.string().optional(), // 所属体系
      ownerId: z.string().trim().optional(), // 合法归属者角色卡 ID 或称呼
      holderId: z.string().trim().optional(), // 当前实际持有人角色卡 ID 或称呼
    })
    .nullish(),
  appearance: z
    .object({
      dimensions: z.string().optional(), // 外观感官：尺寸/重量/材质/结构
      visual: z.string().optional(),
      sound: z.string().optional(),
      touch: z.string().optional(),
      smell: z.string().optional(),
      moodKeywords: z.array(z.string()).optional(),
    })
    .nullish(),
  mechanics: z
    .object({
      coreFunction: z.string().optional(), // 功能机制
      workingPrinciple: z.string().optional(),
      useConditions: z.string().optional(), // 使用条件（使用者要求/消耗/充能/环境限制）
      limitations: z.string().optional(), // 限制与代价（硬性限制/副作用/禁忌）
    })
    .nullish(),
  origin: z
    .object({
      creation: z.string().optional(), // 制造（者/时间/地点/目的/工艺/原材料）
      keyPastEvents: z.array(z.string()).optional(),
      currentState: z.string().optional(),
    })
    .nullish(),
  value: z
    .object({
      // 价值生态（贵重/争夺物）
      economic: z.string().optional(),
      scarcity: z.string().optional(),
      demanders: z.array(z.string()).optional(),
    })
    .nullish(),
  socioCulture: z
    .object({
      // 社会文化（文化重物）
      symbolism: z.string().optional(),
      perception: z.string().optional(), // 社会认知（信息差）
      culturalLinks: z.array(z.string()).optional(),
    })
    .nullish(),
});

// §4.4 组织卡 organization：统一 power_structures[]；领袖/核心成员→角色卡引用。
// CR-002：nested object 组用 .nullish()（memberProfile 为 string 保持 .optional 不动）。
export const organizationFieldsSchema = z.object({
  basics: z
    .object({
      aliases: z.array(z.string()).optional(),
      shortName: z.string().optional(),
      type: z.string().optional(), // 国家/宗教/军事/…（ORGANIZATION_TYPE_VOCAB）
      scale: z.string().optional(), // 规模等级
      domain: z.string().optional(), // 领域
      headquarters: z.string().optional(), // 总部地点（引用地点卡）
    })
    .nullish(),
  ideology: z
    .object({
      // 理念 ⭐（公众vs隐藏=信息差核心）
      coreBelief: z.string().optional(),
      goalHierarchy: z.string().optional(),
      publicImage: z.string().optional(), // 对外叙事：公众形象（官方）
      hiddenFace: z.string().optional(), // 隐藏面目（真实）
      bottomLine: z.array(z.string()).optional(), // 绝对底线·禁忌（组织级 OOC）
      internalDisputes: z.array(z.string()).optional(),
    })
    .nullish(),
  structure: z
    .object({
      powerStructure: z.string().optional(),
      decisionMechanism: z.string().optional(),
      factions: z.array(z.string()).optional(), // 内部派系
    })
    .nullish(),
  resources: z
    .object({
      manpower: z.string().optional(),
      economy: z.string().optional(), // 含弱点
      military: z.string().optional(), // 含王牌·弱点
      technology: z.string().optional(),
      intelligence: z.string().optional(), // 含盲区=信息差
    })
    .nullish(),
  history: z
    .object({
      origin: z.string().optional(),
      keyPastEvents: z.array(z.string()).optional(),
    })
    .nullish(),
  culture: z
    .object({
      // 文化 ⭐一致性
      symbols: z.array(z.string()).optional(), // 符号系统
      internalCulture: z.string().optional(),
      taboos: z.array(z.string()).optional(),
    })
    .nullish(),
  narrativeRole: z.string().optional(), // 五类势力叙事功能生态位（ORGANIZATION_NARRATIVE_ROLE_VOCAB）
  externalizedEdge: z.string().optional(), // 外化的独占知识/设施/工具差距（写作思维原理 :259）
  memberProfile: z.string().optional(), // 成员画像（典型基层成员；具体人物→引用角色卡）
});

// §4.5 规则卡 rule：边界例外·漏洞=爽点矿；vs WorldConstitution=project-level 承诺。
// CR-002：nested object 组用 .nullish()（ecologicalImpact 为 string 保持 .optional 不动）。
// CR-005：basics 删 name（与 base 顶层必填 name 重复，双 name 漂移）。
export const ruleFieldsSchema = z.object({
  basics: z
    .object({
      type: z.string().optional(), // 自然法则/神定律法/…（RULE_TYPE_VOCAB）
      scope: z.string().optional(), // 适用范围
      level: z.string().optional(), // 层级（底层公理/派生规则/表层现象）
    })
    .nullish(),
  definition: z
    .object({
      // 定义 ⭐
      description: z.string().optional(),
      formalExpression: z.string().optional(), // 形式化表述（选填）
      nature: z.string().optional(), // 规则性质（绝对性·可感知·可理解·可操控）
    })
    .nullish(),
  mechanism: z
    .object({
      trigger: z.string().optional(), // 触发条件
      process: z.string().optional(), // 运作过程
      result: z.string().optional(),
      executor: z.string().optional(), // 执行者
    })
    .nullish(),
  boundaries: z
    .object({
      // 边界例外 ⭐爽点矿
      applicableBoundary: z.string().optional(),
      knownExceptions: z.array(z.string()).optional(),
      loopholes: z.array(z.string()).optional(), // 漏洞·灰色地带
      paradoxes: z.array(z.string()).optional(),
    })
    .nullish(),
  costs: z
    .object({
      // 代价后果 ⭐
      violationConsequence: z.string().optional(),
      exploitationCost: z.string().optional(), // 利用代价
      abuseConsequence: z.string().optional(), // 滥用后果
    })
    .nullish(),
  ecologicalImpact: z.string().optional(), // 生态影响（规则如何塑造世界）
  cognition: z
    .object({
      // 认知分布 ⭐信息差
      levels: z.string().optional(), // 认知层级（不知→知其然→所以然→知边界→可改写）
      misconceptions: z.array(z.string()).optional(),
      infoControl: z.string().optional(), // 信息管控
    })
    .nullish(),
  origin: z
    .object({
      origin: z.string().optional(),
      keyPastEvents: z.array(z.string()).optional(),
    })
    .nullish(),
});

// §4.6 视觉母题卡 visual_motif：统一 visual_language[]；出现记录→状态引擎。
// CR-002：nested object 组用 .nullish()（narrativeFunction 为数组保持 .optional 不动）。
// CR-005：basics 删 name（与 base 顶层必填 name 重复，双 name 漂移）。
// CR-001a：顶层 themeMapping（三层 object）保留为该类专字段（base narrative.themeMapping 已退场）。
export const visualMotifFieldsSchema = z.object({
  basics: z
    .object({
      type: z.string().optional(), // 视觉/听觉/触觉/…（VISUAL_MOTIF_TYPE_VOCAB）
      senseChannel: z.string().optional(), // 感官通道
      level: z.string().optional(), // 层级（全书核心/章节弧线/角色专属/地点专属）
      frequency: z.string().optional(), // 出现频率
    })
    .nullish(),
  definition: z
    .object({
      // 定义 ⭐
      coreImagery: z.string().optional(),
      abstractMeaning: z.string().optional(), // 抽象含义（主/次/反）
      rationale: z.string().optional(), // 为什么是这个意象
    })
    .nullish(),
  sensoryDetails: z
    .object({
      // 感官细节 ⭐
      visual: z.string().optional(),
      sound: z.string().optional(),
      touch: z.string().optional(),
      smell: z.string().optional(),
      synesthesia: z.string().optional(), // 通感
    })
    .nullish(),
  variants: z
    .object({
      // 变体系统 ⭐
      list: z.array(z.string()).optional(), // 变体列表（语境/感官差异/含义偏移/情绪色彩）
      evolutionLogic: z.string().optional(), // 变体演化逻辑
    })
    .nullish(),
  narrativeFunction: z.array(z.string()).optional(), // 叙事功能（预示/呼应/强化/转折/揭示/收束）
  themeMapping: z
    .object({
      // 主题映射 ⭐（表层·中层·深层）
      surface: z.string().optional(),
      middle: z.string().optional(),
      deep: z.string().optional(),
    })
    .nullish(),
  designConstraints: z
    .object({
      // 设计约束
      antiAbuse: z.string().optional(), // 防滥用
      taboos: z.array(z.string()).optional(),
      degradationWarning: z.string().optional(), // 退化预警
    })
    .nullish(),
});

// §4.7 传说卡 lore：信息差最富（≈Epic 6）；关联网络→relationship_graph。
// CR-002：nested object 组用 .nullish()（impact/unsolvedMysteries/emotionalAtmosphere 为 string/array 保持 .optional 不动）。
export const loreFieldsSchema = z.object({
  basics: z
    .object({
      type: z.string().optional(), // 创世神话/英雄传说/…（LORE_TYPE_VOCAB）
      genre: z.string().optional(), // 体裁
      spread: z.string().optional(), // 流传范围
      credibility: z.string().optional(), // 可信度标签（公认史实→纯虚构→未知）
      period: z.string().optional(), // 时段
    })
    .nullish(),
  storyBody: z
    .object({
      // 故事本体 ⭐
      fullVersion: z.string().optional(), // 完整版本（prose）
      coreElements: z.array(z.string()).optional(), // 核心元素（不可缺少）
      storyType: z.string().optional(),
    })
    .nullish(),
  versionSystem: z
    .object({
      // 版本系统 ⭐信息差
      versions: z.array(z.string()).optional(), // 版本列表（讲述者/差异/差异原因/可信度）
      relations: z.string().optional(), // 版本间关系（最古老/最接近真相/最广流传/最危险）
    })
    .nullish(),
  transmission: z
    .object({
      // 传播生态
      tellingMethod: z.string().optional(),
      distortionPattern: z.string().optional(), // 传播变形规律
      infoControl: z.string().optional(), // 信息管控（地下版本）
    })
    .nullish(),
  truth: z
    .object({
      // 真相 ⭐信息差核心（per-type 专字段，为准）
      levels: z.string().optional(), // 真相层级（表面大众/中层知情者/深层作者设定/最深层留白）
      gap: z.string().optional(), // 真相与传说差距
      evidence: z.array(z.string()).optional(),
    })
    .nullish(),
  impact: z.string().optional(), // 影响（"相信即力量"）
  unsolvedMysteries: z.array(z.string()).optional(), // 未解之谜（谜题型）
  emotionalAtmosphere: z.string().optional(), // 情感氛围
});

// §4.8 金手指卡 golden_finger（第 8 类，最厚）：核心公式=不对称优势+明确边界+叙事代价（反玛丽苏）。
// 金手指成长（外挂变强）vs growth_curve（角色弧）distinct。持有者 sentient→考虑角色卡。
