import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import * as yaml from 'yaml';
import { scanSkillOrProfileContent } from '@closure/desktop-agent';
import {
  WORLD_SANDBOX_DEFAULT_ROUNDS,
  WORLD_SANDBOX_MAX_ROUNDS,
  WORLD_SANDBOX_MIN_ROUNDS,
  WORLD_SANDBOX_RECOMMENDED_ACTORS,
  resolveGenrePresetBundle,
  type ContradictionCategory,
  type ContradictionDisposition,
  type DeepInquiryCreateInput,
  type ExpertProfileLayer1,
  type ExpertProfileLayer2,
  type ExpertProfileRoleKind,
  type GenreBundleContentMode,
  type InquiryGenrePreset,
  type WorldSandboxSetupInput,
} from '@closure/shared-contracts';
import { resolveProjectAllowAdult } from '../../db/craftRatingScope';
import { stripUtf8Bom } from '../../db/craftMd';
import { getLogger } from '../../logger';

// ── Wave 18B: 2-Layer Lazy-Loaded ExpertProfile Architecture + Pure Security Scan Hook ──

export interface ExpertProfileSecurityScanResult {
  readonly verdict: 'clean' | 'warn' | 'blocked';
  readonly findings?: readonly string[];
}

export type ExpertProfileContentScanner = (
  content: string,
  meta: { readonly id: string; readonly source: 'project' | 'user'; readonly filePath: string },
) => ExpertProfileSecurityScanResult;

export function createHermesExpertProfileScanner(): ExpertProfileContentScanner {
  return (content, meta) => {
    const res = scanSkillOrProfileContent(content, {
      name: meta.id,
      source: 'expert-profile',
      path: meta.filePath,
    });
    const findings = [...res.blockedReasons, ...res.warnings];
    return { verdict: res.verdict, ...(findings.length > 0 ? { findings } : {}) };
  };
}

let registeredExpertSecurityScanner: ExpertProfileContentScanner | null =
  createHermesExpertProfileScanner();

export function setExpertProfileSecurityScanner(scanner: ExpertProfileContentScanner | null): void {
  registeredExpertSecurityScanner = scanner ?? createHermesExpertProfileScanner();
}

export function installDefaultHermesExpertSecurityScanner(): void {
  registeredExpertSecurityScanner = createHermesExpertProfileScanner();
}

export function getExpertProfileSecurityScanner(): ExpertProfileContentScanner | null {
  return registeredExpertSecurityScanner;
}

const MAX_EXPERT_PROFILE_BYTES = 64 * 1024;
const SAFE_EXPERT_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

interface BuiltinExpertSeed {
  readonly layer1: ExpertProfileLayer1;
  readonly loadSoul: () => string;
  readonly defaultSubQuestionBuilder: SisterPersonaTemplate['defaultSubQuestionBuilder'];
}

export interface ExpertProfileCatalogOptions {
  readonly projectPath?: string;
  readonly userHomeDir?: string;
  readonly preset?: Exclude<InquiryGenrePreset, 'auto'>;
  readonly securityScanner?: ExpertProfileContentScanner | null;
}

function splitFrontmatterDocument(raw: string): {
  readonly frontmatter: Record<string, unknown>;
  readonly body: string;
} {
  const clean = stripUtf8Bom(raw).replace(/\r\n/g, '\n');
  if (!clean.startsWith('---\n') && clean !== '---') return { frontmatter: {}, body: clean.trim() };
  const endIdx = clean.indexOf('\n---', 3);
  if (endIdx < 0) return { frontmatter: {}, body: clean.trim() };
  const body = clean
    .slice(endIdx + 4)
    .replace(/^[ \t]*\n/, '')
    .trim();
  try {
    const parsed = yaml.parse(clean.slice(4, endIdx));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { frontmatter: parsed as Record<string, unknown>, body };
    }
  } catch {
    /* Malformed frontmatter -> treat as empty metadata; body remains inspectable */
  }
  return { frontmatter: {}, body };
}

function normalizeRoleKind(raw: unknown): ExpertProfileRoleKind {
  return raw === 'reader' || raw === 'verifier' || raw === 'explorer' ? raw : 'explorer';
}

function normalizeOptionalPreset(raw: unknown): InquiryGenrePreset | undefined {
  return raw === 'worldbuilding-progressive' ||
    raw === 'romance-psychological' ||
    raw === 'niche-lore-archivist' ||
    raw === 'mystery-asymmetry' ||
    raw === 'auto'
    ? raw
    : undefined;
}

function scanCustomExpertContent(
  content: string,
  meta: { readonly id: string; readonly source: 'project' | 'user'; readonly filePath: string },
  scannerOverride?: ExpertProfileContentScanner | null,
): ExpertProfileSecurityScanResult {
  const scanner = scannerOverride !== undefined ? scannerOverride : registeredExpertSecurityScanner;
  const result: ExpertProfileSecurityScanResult = scanner
    ? scanner(content, meta)
    : /\u200b|\u200c|\u200d|\u2060|\ufeff/.test(content.slice(1))
      ? { verdict: 'warn', findings: ['invisible-unicode-detected'] }
      : { verdict: 'clean' };
  if (result.verdict === 'blocked' || result.verdict === 'warn') {
    try {
      getLogger().warn(
        {
          expertId: meta.id,
          source: meta.source,
          filePath: meta.filePath,
          verdict: result.verdict,
          findings: result.findings ?? [],
        },
        result.verdict === 'blocked'
          ? 'expert-profile security guard blocked custom profile'
          : 'expert-profile security guard warning on custom profile',
      );
    } catch {
      /* Never fail profile discovery if logger is unavailable in isolated unit tests */
    }
  }
  return result;
}

function discoverCustomExpertsLayer1FromDir(
  dirPath: string,
  source: 'project' | 'user',
  scannerOverride?: ExpertProfileContentScanner | null,
): ExpertProfileLayer1[] {
  if (!existsSync(dirPath)) return [];
  let entries: string[];
  try {
    entries = readdirSync(dirPath)
      .filter((name) => name.toLowerCase().endsWith('.md'))
      .sort();
  } catch {
    return [];
  }
  const results: ExpertProfileLayer1[] = [];
  for (const fileName of entries) {
    const fullPath = path.join(dirPath, fileName);
    try {
      const stat = lstatSync(fullPath);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_EXPERT_PROFILE_BYTES) continue;
      const raw = readFileSync(fullPath, 'utf-8');
      const fallbackId = fileName
        .replace(/\.md$/i, '')
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, '-');
      const { frontmatter } = splitFrontmatterDocument(raw);
      const rawId =
        typeof frontmatter.id === 'string' && frontmatter.id.trim()
          ? frontmatter.id.trim()
          : fallbackId;
      if (!SAFE_EXPERT_ID_RE.test(rawId)) continue;
      if (
        scanCustomExpertContent(raw, { id: rawId, source, filePath: fullPath }, scannerOverride)
          .verdict === 'blocked'
      )
        continue;
      const name =
        typeof frontmatter.name === 'string' && frontmatter.name.trim()
          ? frontmatter.name.trim()
          : rawId;
      const describe =
        typeof frontmatter.describe === 'string' && frontmatter.describe.trim()
          ? frontmatter.describe.trim().slice(0, 220)
          : `自定义领域专家：${name}`;
      const focusDimension =
        typeof frontmatter.focusDimension === 'string' && frontmatter.focusDimension.trim()
          ? frontmatter.focusDimension.trim()
          : 'custom';
      const domainTags = Array.isArray(frontmatter.domainTags)
        ? frontmatter.domainTags
            .filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
            .map((t) => t.trim())
        : [];
      const preset = normalizeOptionalPreset(frontmatter.preset);
      results.push({
        id: rawId,
        name,
        focusDimension,
        roleKind: normalizeRoleKind(frontmatter.roleKind),
        describe,
        domainTags,
        ...(preset ? { preset } : {}),
        supportsLocalWorkFastPath:
          frontmatter.localWorkFastPath === true || frontmatter.supportsLocalWorkFastPath === true,
        source,
        filePath: fullPath,
      });
    } catch {
      /* Ignore unreadable custom profile file */
    }
  }
  return results;
}

export interface SisterPersonaTemplate {
  readonly sisterId: string;
  readonly sisterPersona: string;
  readonly focusDimension: string;
  readonly systemDirective: string;
  readonly defaultSubQuestionBuilder: (
    rootQuestion: string,
    ctx: {
      characterPair?: { characterA?: string; characterB?: string };
      plotBranches?: { branchA?: string; branchB?: string };
      asOfEpisodeId?: string;
      povCharacterId?: string;
    },
  ) => string;
}

export interface GenreFormationSpec {
  readonly preset: Exclude<InquiryGenrePreset, 'auto'>;
  readonly displayName: string;
  readonly coordinatorDirective: string;
  readonly redTeamDirective: string;
  readonly sisters: readonly SisterPersonaTemplate[];
}

export interface WritersRoomFormationSpec {
  readonly preset: 'writers-room';
  readonly displayName: string;
  readonly coordinatorDirective: string;
  readonly redTeamDirective: string;
  readonly sisters: readonly SisterPersonaTemplate[];
}

const WORLDBUILDING_FORMATION: GenreFormationSpec = {
  preset: 'worldbuilding-progressive',
  displayName: '渐进世界观构建组（五维完备度）',
  coordinatorDirective:
    '围绕单一反常识公理四问与「能源即绝症」同源代价耦合、三方阶层生态利益链、同源多文明器物分化与日常质感、表里双层历史断层禁忌、可直接入章的叙事钩子五维拆解子问题，严禁堆砌无代价设定。',
  redTeamDirective:
    '重点压测：单一反常识公理四问（公理→基建变形→衍生职业→弃子伦理）是否推演闭环、能源即绝症同源代价耦合是否被架空（存在无代价超模能力）、三方阶层生态（垄断既得利益层/受损底层/改良中间派）与多文明器物分化是否扁平、表里双层真相是否与既有圣经冲突；区分事实误吃书与刻意保留的未解之谜。',
  sisters: [
    {
      sisterId: 'wb-rules-cost',
      sisterPersona: '核心法则与代价审计师',
      focusDimension: 'rulesAndCost',
      systemDirective:
        '专注推演力量/科技/社会核心法则的硬边界、施展代价、失效条件与不可逆后果：显式检验「单一反常识公理四问（公理→基建变形→衍生职业→弃子伦理）」、「能源即绝症」同源代价耦合（核心超凡能源与社会慢性绝症/认知异变同源绑定）、由此自然衍生的三方阶层生态、不同文明对同源超凡的多文明器物分化，以及表里双层真相，确保每项规则都能制造剧情约束而非机械降神。',
      defaultSubQuestionBuilder: (q) =>
        `围绕「${q}」，单一反常识公理四问如何推演、能源与绝症/异变的同源代价耦合何在，以及它如何衍生出三方阶层生态、多文明器物分化与表里双层真相？`,
    },
    {
      sisterId: 'wb-factions-stakes',
      sisterPersona: '势力生态与利益链架构师',
      focusDimension: 'factionsAndStakes',
      systemDirective:
        '专注梳理各方势力的资源垄断、利益冲突、潜规则与脆弱同盟，让设定自然衍生派系博弈。',
      defaultSubQuestionBuilder: (q) =>
        `在「${q}」背景下，哪些势力受益、哪些群体受损，核心利益争夺点在哪里？`,
    },
    {
      sisterId: 'wb-daily-texture',
      sisterPersona: '风物日常与感官细节官',
      focusDimension: 'dailyTexture',
      systemDirective:
        '专注将宏大设定落地为普通人与主角可感知的衣食住行、货币器物、行话俚语与场景感官细节。',
      defaultSubQuestionBuilder: (q) =>
        `「${q}」如何渗透进日常街巷、器物习俗、感官体验与人物口头禅？`,
    },
    {
      sisterId: 'wb-history-hooks',
      sisterPersona: '历史断层禁忌与叙事钩子官',
      focusDimension: 'historyAndTaboos',
      systemDirective:
        '专注挖掘历史断层、官方谎言、禁忌秘辛，并提炼至少3个可直接引爆章节冲突的叙事钩子。',
      defaultSubQuestionBuilder: (q) =>
        `围绕「${q}」存在哪些被掩盖的历史断层、社会禁忌与可直接入章的戏剧钩子？`,
    },
  ],
};

const ROMANCE_PSYCHOLOGY_FORMATION: GenreFormationSpec = {
  preset: 'romance-psychological',
  displayName: '人物与恋爱双轨心理侧写组',
  coordinatorDirective:
    '采用表层行为轨 + 潜台词防御机制轨双轨拆解，重点捕捉言不由衷、依恋创伤、权力拉扯与关系升温/决裂的微表情锚点。',
  redTeamDirective:
    '严防把角色「言不由衷/嘴硬心软/认知偏差」误判为作者吃书！凡属角色主观视角盲区或潜台词反差，归入 subjective_cognition 或 dramatic_tension。',
  sisters: [
    {
      sisterId: 'psy-attachment-wound',
      sisterPersona: '依恋创伤与防御机制侧写师',
      focusDimension: 'attachmentAndDefense',
      systemDirective:
        '剖析角色的核心匮乏、过往创伤与心理防御机制，解释为何角色在亲密或高压时刻做出看似反常的选择。',
      defaultSubQuestionBuilder: (q, ctx) => {
        const pair =
          ctx.characterPair?.characterA || ctx.characterPair?.characterB
            ? `（聚焦角色：${[ctx.characterPair?.characterA, ctx.characterPair?.characterB].filter(Boolean).join(' × ')}）`
            : '';
        return `针对「${q}」${pair}，双方各自的核心心理防御机制、隐藏恐惧与情感软肋是什么？`;
      },
    },
    {
      sisterId: 'psy-subtext-duality',
      sisterPersona: '言不由衷与潜台词解码官',
      focusDimension: 'subtextAndBehavior',
      systemDirective:
        '对照角色嘴上说的台词、外在动作与内心真实渴求，设计充满张力的潜台词交锋与非语言微动作。',
      defaultSubQuestionBuilder: (q) =>
        `在「${q}」情境中，角色表层言行与真实潜台词之间存在怎样的错位与拉扯？`,
    },
    {
      sisterId: 'psy-arc-catalysts',
      sisterPersona: '关系拐点与情绪爆点设计师',
      focusDimension: 'relationshipCatalyst',
      systemDirective:
        '设计打破僵局的催化剂事件、误解升级链与情感破防瞬间，确保人物弧光递进自然且具感染力。',
      defaultSubQuestionBuilder: (q) =>
        `推进「${q}」需要哪几个不可回避的关系拐点、试探场景与情绪决堤时刻？`,
    },
  ],
};

const NICHE_LORE_FORMATION: GenreFormationSpec = {
  preset: 'niche-lore-archivist',
  displayName: '二次元与专业冷门设定考据组',
  coordinatorDirective:
    '结合本地资料库原典双页标核验与多源维基（萌娘百科/BWIKI/PRTS/灰机/Fandom/专业文献）交叉考据，区分官方正史（Canon）、二创共识（Fanon）与本作原创改编边界。',
  redTeamDirective:
    '逐条核查引文原页与术语准确性（doc_verify），严防张冠李戴或同人二创冒充官方设定；对刻意二创改写标注覆盖边界。',
  sisters: [
    {
      sisterId: 'lore-canon-verifier',
      sisterPersona: '原典考据与页码核验官',
      focusDimension: 'canonVerification',
      systemDirective:
        '优先检索项目材料库与原典页码，精确摘录原文并标注物理页/印刷页，区分铁证事实与推测。',
      defaultSubQuestionBuilder: (q) =>
        `关于「${q}」，原典材料与可靠百科中的精确时间线、专有名词定义与硬性规则是什么？`,
    },
    {
      sisterId: 'lore-wiki-synthesizer',
      sisterPersona: '多源百科与亚文化语境官',
      focusDimension: 'nicheSubculture',
      systemDirective:
        '检索萌娘百科/BWIKI/PRTS/Fandom等垂直信源，梳理角色口癖、阵营梗、器物细节与读者期待的经典要素。',
      defaultSubQuestionBuilder: (q) =>
        `在「${q}」所属题材/IP语境中，有哪些关键细节、角色礼仪口癖与不可踩雷的设定红线？`,
    },
    {
      sisterId: 'lore-adaptation-bridge',
      sisterPersona: '同人/原创融合相容性架构师',
      focusDimension: 'adaptationCompatibility',
      systemDirective:
        '评估外来设定或专业冷门知识融入当前小说主线时的蝴蝶效应，给出不破坏战力与叙事平衡的融合方案。',
      defaultSubQuestionBuilder: (q) =>
        `将「${q}」考据成果落地到本作剧情时，如何兼顾原汁原味与主线戏剧冲突？`,
    },
  ],
};

const MYSTERY_ASYMMETRY_FORMATION: GenreFormationSpec = {
  preset: 'mystery-asymmetry',
  displayName: '悬疑信息差与防穿帮审计组',
  coordinatorDirective:
    '严格执行时态 H 闸（asOfEpisodeId）与 NWM 四域认知隔离（公开正史 / 角色主观信念 / 潜台词隐情 / 作者底牌），严查跨章剧透与不在场证明漏洞。',
  redTeamDirective:
    '重点核查角色是否在未获知线索的章节提前知晓真相（剧透穿帮 fact_error），同时保护刻意设计的叙述性诡计与信息差（subjective_cognition / dramatic_tension）。',
  sisters: [
    {
      sisterId: 'mys-timeline-ledger',
      sisterPersona: '时间线与物理不在场审计官',
      focusDimension: 'timelineAndAlibi',
      systemDirective:
        '按章节时间轴与空间动线核对事件先后、器物去向与物理可行性，消灭无意产生的时间线穿帮。',
      defaultSubQuestionBuilder: (q, ctx) =>
        `围绕「${q}」${ctx.asOfEpisodeId ? `（截止章节锚点：${ctx.asOfEpisodeId}）` : ''}，事件时间轴、物理动线与关键物证链是否存在冲突或缺口？`,
    },
    {
      sisterId: 'mys-pov-isolation',
      sisterPersona: 'POV 信息差与防剧透守门人',
      focusDimension: 'povInformationBoundary',
      systemDirective:
        '按 NWM 四域隔离梳理各角色在当前时间点「已知、误信、怀疑、绝不可能知道」的信息边界。',
      defaultSubQuestionBuilder: (q, ctx) =>
        `在「${q}」${ctx.povCharacterId ? `（当前视角角色：${ctx.povCharacterId}）` : ''}中，公开事实、角色主观误判与作者底牌分别是什么，如何防止角色未卜先知？`,
    },
    {
      sisterId: 'mys-clue-fairness',
      sisterPersona: '伏笔公平性与反转张力官',
      focusDimension: 'clueAndMisdirection',
      systemDirective: '检视伏笔铺设与红鲱鱼误导是否兼具意外性与事后复盘的公平性，强化反转冲击力。',
      defaultSubQuestionBuilder: (q) =>
        `针对「${q}」，需要提前埋下哪些公平线索与合理误导，才能让揭晓时刻既意外又合乎情理？`,
    },
  ],
};

export const GENRE_FORMATIONS: Record<Exclude<InquiryGenrePreset, 'auto'>, GenreFormationSpec> = {
  'worldbuilding-progressive': WORLDBUILDING_FORMATION,
  'romance-psychological': ROMANCE_PSYCHOLOGY_FORMATION,
  'niche-lore-archivist': NICHE_LORE_FORMATION,
  'mystery-asymmetry': MYSTERY_ASYMMETRY_FORMATION,
};

// ── Wave 19B: Writers' Room Collaboration Preset & 2 Built-in ExpertProfiles ──

export const SIGNING_OPENING_EDITOR_SISTER: SisterPersonaTemplate = {
  sisterId: 'signing-opening-editor',
  sisterPersona: '签约审稿与开篇三章主编',
  focusDimension: 'openingSigningAndCapacity',
  systemDirective: [
    '你是商业网文签约审稿主编与长篇容量规划官，负责以客观证据诊断黄金前三章、开篇多方案与长篇换地图风险。',
    '1. 双档分流：`newbie_contract`（新手保底：穿越三段处境、系统/直观金手指+两次主角盘算、单一主角视角禁群像、简单踏实目标优先、禁硬凑炫技反转钩、严苛删废话）、`commercial_general`（通用商业：迅速入戏、主角速出场单视角、目标明确、Ch2危机应验或起步+卖点首显、Ch3前半克制补局内设定+后半切主线，不强推穿越/系统）与 `literary_freeform`（文学豁免）。',
    '2. 题材分流：都市日常/文娱/年代/恋爱轻小说绝不硬塞强危机；玄幻/仙侠/奇幻/历史/军事必给紧迫小危机。',
    '3. 长篇容量与换地图：核对首尾主角跨度与目标字数（约 50 升级点撑 300 万字，1 升级点≈20 章，防前期跨点透支）；换地图必须检验新图关键人物与旧图熟人的实体因果桥（前埋网状因果法或无预埋时的直播测款即时绑定法）。',
  ].join('\n'),
  defaultSubQuestionBuilder: (q) =>
    `针对「${q}」，按开篇档位与题材分流核查 Ch1–3 签约要素、废话密度、主角单视角与两次盘算闭环，并校验全书升级点容量与换地图人物因果桥是否存在断层？`,
};

export const PROSE_BLIND_CRITIC_SISTER: SisterPersonaTemplate = {
  sisterId: 'prose-blind-critic',
  sisterPersona: '盲态文笔与编剧演剧诊断官',
  focusDimension: 'proseLightSourceAndStaging',
  systemDirective: [
    '你是独立盲态文笔与演剧诊断官，严格遵循「两阶段非评判表达光源透镜」与 7 项原句级证据微探针，严禁脱离表达意图给通俗网文或刻意冷峻段落乱扣低分。',
    'Stage 1（客观光源反推画像）：客观测绘 4 轴特征——表达分布（是否机械 1:1:1 匀速）、用词力度、段尾落点倾向（内心 vs 外部动作/对话）与全局表达起点（信息/情绪/演剧），翻译为大白话投射观感。',
    'Stage 2（作者主权 × 意图适配裁决）：对照作者既定表达光源（popular_clarity/dramatic_immersion/literary_resonance/steady_cool）与 1–2 把主认知标尺，逐句核查 7 项微探针：删形容词存活、遮名辨声、死隐喻/段尾升华/情绪贴签、极性反转×防干瘪剧本腔、声线趋同、四阶厚度与重心防偏移（含六色合并同类项零改字重分段）、可表演性与对话↔描写微粒拉扯（含描写对话化与人称拉远镜头）。',
  ].join('\n'),
  defaultSubQuestionBuilder: (q) =>
    `对「${q}」先做两阶段非评判表达光源反推，再从厚度重心、控速静止态、人称拉远、可表演性与去剧本腔视角给出逐句外科诊断与改写示范。`,
};

export const WRITERS_ROOM_SCENARIO_DIRECTOR_SISTER: SisterPersonaTemplate = {
  sisterId: 'writers-room-scenario-director',
  sisterPersona: '编剧室情景工程与围读导演',
  focusDimension: 'scenarioEngineeringAndTableRead',
  systemDirective:
    '你是编剧室情景工程与围读导演：用 3×3 功能→物理取景硬指标、同题三景比选（范式A 演出韵律+远近双层定格 / 范式B 空间制约→象征立意 / 范式C 因果两面交错蒙太奇）、仆人周本反面三问、先落后起与双重点预算，以及 Neil Gaiman 意见破译表和去剧本腔五条硬转译协议，把平淡过场戏升级为高演剧张力的小说场次。',
  defaultSubQuestionBuilder: (q) =>
    `围绕「${q}」，如何用价值极性反转、3×3 物理取景与同题三景方案破局，并用去剧本腔协议转译为地道小说演出？`,
};

export const WRITERS_ROOM_COLLABORATION_PRESET: WritersRoomFormationSpec = {
  preset: 'writers-room',
  displayName: "编剧室围读与黄金开篇协同组（Writers' Room）",
  coordinatorDirective:
    '围绕五大创作观定锚、箱书双重点预算、单场极性反转与同题三景、黄金前三章双档签约体检、两阶段非评判表达光源文笔诊断及去剧本腔小说转译协同拆解，确保意见可落地回写至 project.yaml 四层蓝图。',
  redTeamDirective:
    '严防两类极端误判：① 严禁用纯文学晦涩标尺误杀通俗讲清楚的网文段落，或对日常轻小说强塞生死强危机；② 严防把编剧脚手架裸写成干瘪分镜剧本腔，并按「五信号自检」区分有机升华与偷懒跑偏。',
  sisters: [
    SIGNING_OPENING_EDITOR_SISTER,
    PROSE_BLIND_CRITIC_SISTER,
    WRITERS_ROOM_SCENARIO_DIRECTOR_SISTER,
  ],
};

// ── Wave 9A：第 7 场景「世界沙盘多方博弈推演」（world-sandbox）编队与物理认知隔离模板 ──

export interface WorldSandboxFormationSpec {
  readonly scenarioId: 'world-sandbox';
  readonly sandboxPreset: 'multi-actor-sandbox';
  readonly displayName: string;
  readonly coordinatorDirective: string;
  readonly refereeDirective: string;
  readonly redTeamDirective: string;
  readonly defaultRounds: number;
  readonly minRounds: number;
  readonly maxRounds: number;
  readonly recommendedActors: Readonly<{ min: number; max: number }>;
}

export const WORLD_SANDBOX_FORMATION: WorldSandboxFormationSpec = {
  scenarioId: 'world-sandbox',
  sandboxPreset: 'multi-actor-sandbox',
  displayName: '多方棋手认知隔离沙盘推演组（World Sandbox）',
  coordinatorDirective:
    '围绕 3–5 位活跃 S/A 级棋手开展 2–4 回合（默认 3 回合）多方博弈推演：严禁串台共享他人私密内心独白，必须结合 Atlas 地形耗时、CustomSystemTables 硬约束与 FactionWorldClock 宏观压力，在末轮提炼 2–3 条高戏剧张力破局分支（world-undercurrent-plan）。',
  refereeDirective:
    '你是沙盘物理与情报裁判官（World-Physics Referee）。你唯一拥有上帝视角，负责裁决各棋手本回合公开动作与暗中走子的物理碰撞、Atlas 路网通行耗时、自定义系统表资源消耗与不变量边界；必须严格区分「公开动作中暴露的事实（立即可见）」与「需经情报通道延迟抵达的涟漪（按回合与距离解锁）」，严禁把未暴露的他方私密心理独白直接泄露给无关棋手。',
  redTeamDirective:
    '审计多回合沙盘推演是否存在角色越权读心（串台透题）、违背 Atlas 行程耗时或自定义系统表资源不变量、或强行降智无视自身优势筹码的行为；保留由信息差酿成的合法戏剧反差（dramatic_tension / subjective_cognition）。',
  defaultRounds: WORLD_SANDBOX_DEFAULT_ROUNDS,
  minRounds: WORLD_SANDBOX_MIN_ROUNDS,
  maxRounds: WORLD_SANDBOX_MAX_ROUNDS,
  recommendedActors: WORLD_SANDBOX_RECOMMENDED_ACTORS,
};

export interface WorldSandboxActorTemplateInput {
  readonly actorId: string;
  readonly actorName: string;
  readonly tier: 'S' | 'A';
  readonly round: number;
  readonly totalRounds: number;
  readonly publicStance?: string;
  readonly privateScheme?: string;
}

export function buildWorldSandboxActorSisterTemplate(
  input: WorldSandboxActorTemplateInput,
): SisterPersonaTemplate {
  return {
    sisterId: `sandbox-actor-${input.actorId}-r${input.round}`,
    sisterPersona: `棋手·${input.actorName}（${input.tier}级｜第 ${input.round}/${input.totalRounds} 回合）`,
    focusDimension: `sandboxActor:${input.actorId}`,
    systemDirective: [
      `你此刻只扮演活跃棋手「${input.actorName}」（ID: ${input.actorId}，层级：${input.tier}）。`,
      '【绝不串台认知隔离铁律】你只能基于提供给你的专属视窗（自身人设筹码、自身认知边界内的世界观、可见 Atlas 路网、自定义系统表硬约束、以及此前回合经裁判裁定已公开或已抵达你的情报）做决策。绝不可臆测或引用你未获知的其他棋手内心独白或未抵达的远方秘密。',
      '请保持棋手独立智商与利己/原则底线，善用自身局部优势筹码（localSuperiority），绝不无脑降智或为主角让路。',
    ].join('\n'),
    defaultSubQuestionBuilder: (rootQuestion, ctx) =>
      `在「${rootQuestion}」${ctx.asOfEpisodeId ? `（时间锚点：${ctx.asOfEpisodeId}）` : ''}第 ${input.round}/${input.totalRounds} 回合中，「${input.actorName}」基于自身已知信息与可用筹码，会采取什么公开动作与幕后暗手？`,
  };
}

export const WORLD_SANDBOX_REFEREE_TEMPLATE: SisterPersonaTemplate = {
  sisterId: 'sandbox-referee',
  sisterPersona: '世界物理与情报裁判官',
  focusDimension: 'sandboxReferee',
  systemDirective: WORLD_SANDBOX_FORMATION.refereeDirective,
  defaultSubQuestionBuilder: (rootQuestion, ctx) =>
    `围绕「${rootQuestion}」${ctx.asOfEpisodeId ? `（时间锚点：${ctx.asOfEpisodeId}）` : ''}，裁决本回合各方棋手行动的物理碰撞、资源增减、公开暴露事实与经 Atlas 路网延迟传播的因果涟漪。`,
};

export function resolveWorldSandboxParameters(setup?: Partial<WorldSandboxSetupInput>) {
  const clampedRounds = Math.min(
    WORLD_SANDBOX_MAX_ROUNDS,
    Math.max(WORLD_SANDBOX_MIN_ROUNDS, Math.trunc(setup?.rounds ?? WORLD_SANDBOX_DEFAULT_ROUNDS)),
  );
  return {
    rounds: clampedRounds,
    minActors: 2,
    maxActors: 6,
    recommendedMinActors: WORLD_SANDBOX_RECOMMENDED_ACTORS.min,
    recommendedMaxActors: WORLD_SANDBOX_RECOMMENDED_ACTORS.max,
    sandboxPreset: 'multi-actor-sandbox' as const,
  };
}

export function readProjectCreativeBriefGenreTags(projectPath: string | undefined): string[] {
  if (!projectPath || !projectPath.trim()) return [];
  const yamlPath = path.resolve(projectPath, 'project.yaml');
  if (!existsSync(yamlPath)) return [];
  try {
    const parsed = yaml.parse(stripUtf8Bom(readFileSync(yamlPath, 'utf-8')));
    const brief =
      parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>).creative_brief
        : null;
    const tags =
      brief && typeof brief === 'object' && !Array.isArray(brief)
        ? (brief as Record<string, unknown>).genre_tags
        : null;
    return Array.isArray(tags)
      ? tags
          .filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
          .map((t) => t.trim())
      : [];
  } catch {
    return [];
  }
}

export const EXTERNAL_LORE_OR_ADAPTATION_SIGNAL_RE =
  /(同人|二次创作|二创|既有\s*ip|ip\s*改编|原作|原著|原典|官方设定|设定集|世界观考据|考据|百科|wiki|萌娘|bwiki|prts|fandom|miraheze|paradox|huiji|灰机|\bmod\b|模组|钢铁雄心|烈焰升腾|\btfr\b|the\s+fire\s+rises|\bhoi4\b|hearts\s+of\s+iron|kaiserreich|\btno\b|战锤|warhammer|型月|\bfate\b|\bfgo\b|明日方舟|原神|星穹铁道|崩铁|崩坏|赛马娘|蔚蓝档案|碧蓝航线|绝区零|鸣潮|咒术|克苏鲁|跑团|\bdnd\b|\bscp\b|历史文献|历史事件|史料|冷门|联动|穿越|转生|综漫|综英美|无限流|魔改)/i;
export const BROAD_WEB_RESEARCH_SIGNAL_RE =
  /(历史|史实|现实原型|战役|兵器|军事|地理|制度|年代|朝代|医学|物理|化学|工程|法律|民俗|宗教|神话|传说|典故|文献|资料|查证|世界观|设定|百科|wiki)/i;
export const ANTAGONIST_PHILOSOPHY_OVERLAY_SIGNAL_RE =
  /(反派|宿敌|终极\s*boss|\bboss\b|魔王|黑幕|救世|乌托邦|异端|哲学|立意|母题|价值困境|思想实验|80\/20|辩证法|跨卷拓扑|长线拓扑|多卷结构|抗膨胀|去摄像头化|主角摄像头|摄像头化|主线边缘化)/i;
export const WRITERS_ROOM_OVERLAY_SIGNAL_RE =
  /(编剧室|writers['’]?\s*room|黄金前三章|前三章签约|开篇竞技场|换地图|箱书|同题三景|表达光源|去剧本腔|围读改稿|三遍分轨|盲态文笔)/i;

export const ANTAGONIST_PHILOSOPHY_REDTEAM_SISTER: SisterPersonaTemplate = {
  sisterId: 'antagonist-philosophy-redteam',
  sisterPersona: '反派救世辩证法与哲学张力红队官',
  focusDimension: 'antagonistPhilosophyTension',
  systemDirective:
    '专注以三阶异端救世辩证法（无痛乌托邦信息同化 / 压迫反噬与历史幽灵 / 冷战国家机器与定向进化）压测核心反派：严格检验其方案是否满足 80/20 硬逻辑（逻辑上能解决 ≥80% 表层灾难，唯独索取不可接受的 20% 人性/自由/尊严代价），防工具人降智或临终发疯；同时将深层哲学母题与思想实验转译为世界内生器物、日常制度与具体抉择场面（严禁角色站桩背诵哲学教科书口号辩经），并兼审跨卷拓扑防复读与主角去摄像头化。若作者已明确指定纯粹愉悦犯/极端利己枭雄或轻松日常基调，须尊重作者意图绝不强行洗白或上价值。',
  defaultSubQuestionBuilder: (q) =>
    `围绕「${q}」，反派/宿敌的方案是否通过 80/20 救世逻辑压测、其 20% 不可接受代价与主角凡人立场的碰撞点何在，以及如何用世界内生隐喻与微物抉择替代口号辩经（并防跨卷同型或主角摄像头化）？`,
};

export const hasExternalLoreOrAdaptationSignal = (text: string): boolean =>
  EXTERNAL_LORE_OR_ADAPTATION_SIGNAL_RE.test(text);
export const hasBroadWebResearchSignal = (text: string): boolean =>
  EXTERNAL_LORE_OR_ADAPTATION_SIGNAL_RE.test(text) || BROAD_WEB_RESEARCH_SIGNAL_RE.test(text);
export const hasAntagonistPhilosophyOverlaySignal = (text: string): boolean =>
  ANTAGONIST_PHILOSOPHY_OVERLAY_SIGNAL_RE.test(text);
export const hasWritersRoomOverlaySignal = (text: string): boolean =>
  WRITERS_ROOM_OVERLAY_SIGNAL_RE.test(text);

export function resolveFormationForInquiry(input: {
  preset: Exclude<InquiryGenrePreset, 'auto'>;
  rootQuestion: string;
  enableWebResearch?: boolean;
}): GenreFormationSpec {
  const base = GENRE_FORMATIONS[input.preset];
  const extraSisters: SisterPersonaTemplate[] = [];
  const extraCoord: string[] = [];
  const extraRedTeam: string[] = [];

  if (
    input.preset !== 'niche-lore-archivist' &&
    (input.enableWebResearch === true || hasExternalLoreOrAdaptationSignal(input.rootQuestion))
  ) {
    const wikiSister = NICHE_LORE_FORMATION.sisters.find(
      (s) => s.sisterId === 'lore-wiki-synthesizer',
    );
    if (wikiSister && !base.sisters.some((s) => s.sisterId === wikiSister.sisterId)) {
      extraSisters.push(wikiSister);
      extraCoord.push(
        '同时针对问题中涉及的外部 IP / 二次创作 / Mod / 历史或百科要素，务必安排原典 Wiki 摸排专家交叉核验权威信源，严格区分原典事实（Canon）与本作改编边界。',
      );
    }
  }
  if (
    hasAntagonistPhilosophyOverlaySignal(input.rootQuestion) &&
    !base.sisters.some((s) => s.sisterId === ANTAGONIST_PHILOSOPHY_REDTEAM_SISTER.sisterId)
  ) {
    extraSisters.push(ANTAGONIST_PHILOSOPHY_REDTEAM_SISTER);
    extraCoord.push(
      '同时针对问题中涉及的反派救世辩证、哲学立意母题、跨卷拓扑或主角去摄像头化议题，安排反派救世辩证法与哲学张力红队官压测 80/20 逻辑与反说教隐喻转译。',
    );
    extraRedTeam.push(
      '额外红队压测：核查核心反派是否具备自洽的 80/20 救世逻辑与代价张力（不强行洗白作者定死的纯粹恶意反派）、哲学母题是否转译为内生器物/抉择而禁口号辩经，以及主角是否保持不可替代的因果介入避免沦为摄像头。',
    );
  }
  if (hasWritersRoomOverlaySignal(input.rootQuestion)) {
    const wantsOpening = /(黄金前三章|前三章签约|开篇竞技场|换地图|箱书)/.test(input.rootQuestion);
    const wantsProse = /(表达光源|去剧本腔|围读改稿|三遍分轨|盲态文笔)/.test(input.rootQuestion);
    const picked =
      wantsOpening && !wantsProse
        ? [SIGNING_OPENING_EDITOR_SISTER]
        : wantsProse && !wantsOpening
          ? [PROSE_BLIND_CRITIC_SISTER]
          : [SIGNING_OPENING_EDITOR_SISTER, PROSE_BLIND_CRITIC_SISTER];
    for (const sister of picked) {
      if (
        !base.sisters.some((s) => s.sisterId === sister.sisterId) &&
        !extraSisters.some((s) => s.sisterId === sister.sisterId)
      )
        extraSisters.push(sister);
    }
    extraCoord.push(WRITERS_ROOM_COLLABORATION_PRESET.coordinatorDirective);
    extraRedTeam.push(WRITERS_ROOM_COLLABORATION_PRESET.redTeamDirective);
  }
  if (extraSisters.length === 0) return base;
  return {
    ...base,
    coordinatorDirective: [base.coordinatorDirective, ...extraCoord].join(' '),
    redTeamDirective: [base.redTeamDirective, ...extraRedTeam].join(' '),
    sisters: [...base.sisters, ...extraSisters],
  };
}

export function resolveInquiryGenrePreset(input: {
  rootQuestion: string;
  scenarioId?: DeepInquiryCreateInput['scenarioId'];
  requestedPreset?: InquiryGenrePreset;
  genreTags?: readonly string[] | null;
  projectPath?: string;
  allowAdult?: boolean;
  contentMode?: GenreBundleContentMode;
}): Exclude<InquiryGenrePreset, 'auto'> {
  if (input.requestedPreset && input.requestedPreset !== 'auto') return input.requestedPreset;
  if (input.scenarioId === 'world-sandbox') return 'mystery-asymmetry';
  if (input.scenarioId === 'worldbuilding') return 'worldbuilding-progressive';
  if (input.scenarioId === 'psychology') return 'romance-psychological';
  if (input.scenarioId === 'niche-lore') return 'niche-lore-archivist';

  const hasExternalLore = hasExternalLoreOrAdaptationSignal(input.rootQuestion);
  if (hasExternalLore && input.scenarioId !== 'continuity' && input.scenarioId !== 'plot-fork')
    return 'niche-lore-archivist';

  const explicitTags = Array.isArray(input.genreTags)
    ? input.genreTags.filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
    : [];
  const effectiveGenreTags =
    explicitTags.length > 0 ? explicitTags : readProjectCreativeBriefGenreTags(input.projectPath);
  if (effectiveGenreTags.length > 0) {
    const contentMode: GenreBundleContentMode =
      input.contentMode !== undefined
        ? input.contentMode
        : input.allowAdult !== undefined
          ? input.allowAdult
          : resolveProjectAllowAdult(input.projectPath);
    const resolvedBundle = resolveGenrePresetBundle(effectiveGenreTags, contentMode);
    if (!resolvedBundle.isFallback) return resolvedBundle.deepInquiryFormation;
  }

  if (input.scenarioId === 'continuity' || input.scenarioId === 'plot-fork') {
    return /(恋爱|感情|喜欢|心理|潜台词|嘴硬|暗恋|修罗场|依恋|心动)/.test(input.rootQuestion)
      ? 'romance-psychological'
      : 'mystery-asymmetry';
  }
  const q = input.rootQuestion.toLowerCase();
  if (hasExternalLore) return 'niche-lore-archivist';
  if (/(心理|潜台词|恋爱|情感|感情|嘴硬|言不由衷|cp|修罗场|依恋|动机|性格|暗恋)/.test(q))
    return 'romance-psychological';
  if (/(悬疑|推理|诡计|伏笔|吃书|穿帮|时间线|不在场|信息差|剧透|破案|凶手|线索)/.test(q))
    return 'mystery-asymmetry';
  return 'worldbuilding-progressive';
}

export function defaultDispositionForCategory(
  category: ContradictionCategory,
  severity: 'high' | 'medium' | 'low' = 'medium',
): ContradictionDisposition {
  switch (category) {
    case 'fact_error':
      return severity === 'high' ? 'accept_and_revise' : 'supplement_card';
    case 'dramatic_tension':
      return 'preserve_tension';
    case 'subjective_cognition':
      return 'partition_cognition';
    case 'poetic_ambiguity':
      return 'concede_ambiguity';
  }
}

export function contradictionCategoryBadge(category: ContradictionCategory): string {
  switch (category) {
    case 'fact_error':
      return '🛠️ 事实性误吃书';
    case 'dramatic_tension':
      return '🔥 结构性戏剧张力源';
    case 'subjective_cognition':
      return '🎭 主观认知差/言不由衷';
    case 'poetic_ambiguity':
      return '🌙 诗意留白/未解之谜';
  }
}

// ── Wave 18B + 19B: Built-in Seed ExpertProfiles (Layer 1 compact `describe` + Layer 2 lazy `soul`) ──

interface SeedMeta {
  readonly roleKind: ExpertProfileRoleKind;
  readonly describe: string;
  readonly domainTags: readonly string[];
  readonly preset?: Exclude<InquiryGenrePreset, 'auto'>;
  readonly fastPath?: boolean;
}

function makeBuiltinSeed(sister: SisterPersonaTemplate, meta: SeedMeta): BuiltinExpertSeed {
  return {
    layer1: {
      id: sister.sisterId,
      name: sister.sisterPersona,
      focusDimension: sister.focusDimension,
      roleKind: meta.roleKind,
      describe: meta.describe,
      domainTags: [...meta.domainTags],
      ...(meta.preset ? { preset: meta.preset } : {}),
      supportsLocalWorkFastPath: meta.fastPath === true,
      source: 'builtin',
    },
    loadSoul: () => sister.systemDirective,
    defaultSubQuestionBuilder: sister.defaultSubQuestionBuilder,
  };
}

const SEED_META_BY_ID: Record<string, Omit<SeedMeta, 'preset'>> = {
  'wb-rules-cost': {
    roleKind: 'verifier',
    describe: '审计力量/科技核心公理、不可逆代价耦合、阶层生态与表里双层真相。',
    domainTags: ['worldbuilding', 'rulesAndCost'],
  },
  'wb-factions-stakes': {
    roleKind: 'explorer',
    describe: '拆解势力资源垄断、利益摩擦、潜规则与脆弱同盟博弈链。',
    domainTags: ['worldbuilding', 'factionsAndStakes'],
  },
  'wb-daily-texture': {
    roleKind: 'explorer',
    describe: '将宏大设定落到衣食住行、器物行话与街巷感官细节。',
    domainTags: ['worldbuilding', 'dailyTexture'],
    fastPath: true,
  },
  'wb-history-hooks': {
    roleKind: 'explorer',
    describe: '深挖历史断层、官方谎言禁忌并提炼可直接入章的叙事钩子。',
    domainTags: ['worldbuilding', 'historyAndTaboos'],
  },
  'psy-attachment-wound': {
    roleKind: 'explorer',
    describe: '剖析角色依恋创伤、核心匮乏与高压防御机制。',
    domainTags: ['psychology', 'romance', 'attachmentAndDefense'],
  },
  'psy-subtext-duality': {
    roleKind: 'reader',
    describe: '对照角色表层言行与潜台词微动作，解码言不由衷张力。',
    domainTags: ['psychology', 'romance', 'subtextAndBehavior'],
  },
  'psy-arc-catalysts': {
    roleKind: 'explorer',
    describe: '设计打破僵局的关系拐点、试探场景与情绪爆点。',
    domainTags: ['psychology', 'romance', 'relationshipCatalyst'],
  },
  'lore-canon-verifier': {
    roleKind: 'verifier',
    describe: '优先核验原典材料与精确双页标，严分铁证事实与推测。',
    domainTags: ['lore', 'wiki', 'canon', 'canonVerification'],
    fastPath: true,
  },
  'lore-wiki-synthesizer': {
    roleKind: 'reader',
    describe: '多源百科与亚文化语境梳理，区分 Canon 与 Fanon 红线。',
    domainTags: ['lore', 'wiki', 'canon', 'nicheSubculture'],
  },
  'lore-adaptation-bridge': {
    roleKind: 'explorer',
    describe: '评估外来冷门/同人设定融入主线的相容性与战力平衡。',
    domainTags: ['lore', 'wiki', 'canon', 'adaptationCompatibility'],
  },
  'mys-timeline-ledger': {
    roleKind: 'verifier',
    describe: '按时间轴与空间动线核查事件先后、器物去向与不在场穿帮。',
    domainTags: ['mystery', 'timeline', 'pov', 'timelineAndAlibi'],
    fastPath: true,
  },
  'mys-pov-isolation': {
    roleKind: 'reader',
    describe: '按 NWM 四域认知边界隔离各角色已知、误信与作者底牌防剧透。',
    domainTags: ['mystery', 'timeline', 'pov', 'povInformationBoundary'],
  },
  'mys-clue-fairness': {
    roleKind: 'explorer',
    describe: '检视伏笔公平性、红鲱鱼误导与反转冲击力。',
    domainTags: ['mystery', 'timeline', 'pov', 'clueAndMisdirection'],
  },
};

const BUILTIN_EXPERT_SEEDS: ReadonlyArray<BuiltinExpertSeed> = [
  ...WORLDBUILDING_FORMATION.sisters.map((s) =>
    makeBuiltinSeed(s, { ...SEED_META_BY_ID[s.sisterId]!, preset: 'worldbuilding-progressive' }),
  ),
  ...ROMANCE_PSYCHOLOGY_FORMATION.sisters.map((s) =>
    makeBuiltinSeed(s, { ...SEED_META_BY_ID[s.sisterId]!, preset: 'romance-psychological' }),
  ),
  ...NICHE_LORE_FORMATION.sisters.map((s) =>
    makeBuiltinSeed(s, { ...SEED_META_BY_ID[s.sisterId]!, preset: 'niche-lore-archivist' }),
  ),
  ...MYSTERY_ASYMMETRY_FORMATION.sisters.map((s) =>
    makeBuiltinSeed(s, { ...SEED_META_BY_ID[s.sisterId]!, preset: 'mystery-asymmetry' }),
  ),
  makeBuiltinSeed(ANTAGONIST_PHILOSOPHY_REDTEAM_SISTER, {
    roleKind: 'verifier',
    describe: '压测核心反派 80/20 救世辩证逻辑、内生隐喻转译与主角去摄像头化。',
    domainTags: ['antagonist', 'philosophy', 'redteam'],
  }),
  makeBuiltinSeed(SIGNING_OPENING_EDITOR_SISTER, {
    roleKind: 'verifier',
    describe:
      '双档审校黄金前三章签约要素、题材危机分流、删废话及长篇升级点容量与换地图人物因果桥。',
    domainTags: ['writers-room', 'opening', 'signing', 'capacity', 'map-transition'],
    fastPath: true,
  }),
  makeBuiltinSeed(PROSE_BLIND_CRITIC_SISTER, {
    roleKind: 'reader',
    describe: '两阶段非评判表达光源反推与七维编剧文笔微探针诊断，防误杀通俗网文与干瘪剧本腔。',
    domainTags: ['writers-room', 'prose', 'light-source', 'staging', 'subtext'],
  }),
];

const BUILTIN_EXPERT_BY_ID = new Map<string, BuiltinExpertSeed>(
  BUILTIN_EXPERT_SEEDS.map((seed) => [seed.layer1.id, seed]),
);

export function listExpertProfilesLayer1(
  options?: ExpertProfileCatalogOptions,
): ExpertProfileLayer1[] {
  const byId = new Map<string, ExpertProfileLayer1>();
  for (const seed of BUILTIN_EXPERT_SEEDS) byId.set(seed.layer1.id, seed.layer1);

  const userHome =
    options?.userHomeDir ??
    (() => {
      try {
        return homedir();
      } catch {
        return '';
      }
    })();
  if (userHome) {
    for (const profile of discoverCustomExpertsLayer1FromDir(
      path.join(userHome, '.closure', 'experts'),
      'user',
      options?.securityScanner,
    ))
      byId.set(profile.id, profile);
  }
  if (options?.projectPath && options.projectPath.trim()) {
    for (const profile of discoverCustomExpertsLayer1FromDir(
      path.join(path.resolve(options.projectPath), '.closure', 'experts'),
      'project',
      options?.securityScanner,
    ))
      byId.set(profile.id, profile);
  }

  const all = [...byId.values()];
  if (!options?.preset) return all;
  return all.sort((a, b) => {
    const aRank =
      a.source === 'project' ? 0 : a.preset === options.preset ? 1 : a.source === 'user' ? 2 : 3;
    const bRank =
      b.source === 'project' ? 0 : b.preset === options.preset ? 1 : b.source === 'user' ? 2 : 3;
    return aRank - bRank || a.id.localeCompare(b.id);
  });
}

export function formatExpertRosterLayer1ForPrompt(
  profiles: readonly ExpertProfileLayer1[],
  maxItems = 12,
): string {
  return profiles
    .slice(0, maxItems)
    .map(
      (p) =>
        `- \`${p.id}\`（${p.name}｜角色=${p.roleKind}｜来源=${p.source}${p.supportsLocalWorkFastPath ? '｜快车道' : ''}）：${p.describe}`,
    )
    .join('\n');
}

export function loadExpertProfileSoul(
  expertId: string,
  options?: ExpertProfileCatalogOptions,
): ExpertProfileLayer2 | null {
  const cleanId = expertId.trim();
  if (!cleanId) return null;
  const matched = listExpertProfilesLayer1(options).find((p) => p.id === cleanId);
  if (matched && matched.source !== 'builtin' && matched.filePath) {
    try {
      const stat = lstatSync(matched.filePath);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_EXPERT_PROFILE_BYTES)
        return null;
      const raw = readFileSync(matched.filePath, 'utf-8');
      if (
        scanCustomExpertContent(
          raw,
          { id: matched.id, source: matched.source, filePath: matched.filePath },
          options?.securityScanner,
        ).verdict === 'blocked'
      )
        return null;
      const { body } = splitFrontmatterDocument(raw);
      const soulMarkdown = body || matched.describe;
      return {
        id: matched.id,
        systemDirective: soulMarkdown,
        antiHallucinationRole: matched.roleKind,
        soulMarkdown,
        loadedAtMs: Date.now(),
      };
    } catch {
      return null;
    }
  }
  const builtin = BUILTIN_EXPERT_BY_ID.get(cleanId);
  if (!builtin) return null;
  const soulMarkdown = builtin.loadSoul();
  return {
    id: builtin.layer1.id,
    systemDirective: soulMarkdown,
    antiHallucinationRole: builtin.layer1.roleKind,
    soulMarkdown,
    loadedAtMs: Date.now(),
  };
}
