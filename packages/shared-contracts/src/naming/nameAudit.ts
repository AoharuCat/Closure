/**
 * Deterministic, zero-dependency character naming audit & cast digest utilities (Wave 7).
 *
 * Pure TypeScript only — safe for Node, Electron main, agent runtime, and renderer bundles.
 * All audit results are non-blocking soft advisories (`ok` indicates absence of `warn` severity).
 */
import type { CharacterNamingTier } from '../contracts/creativeFields/assetCardDomainFields';

export interface NameAuditCardSummary {
  id?: string;
  name: string;
  aliases?: readonly string[];
  deprecatedNames?: readonly string[];
  tier?: CharacterNamingTier;
  etymology?: string;
}

export interface NameAuditWarning {
  code:
    | 'exact-collision'
    | 'alias-collision'
    | 'surname-cluster'
    | 'char-overlap'
    | 'homophone-collision'
    | 'ai-cliche-name'
    | 'ai-cliche-root';
  severity: 'warn' | 'info';
  message: string;
  relatedNames?: string[];
}

export interface NameAuditResult {
  ok: boolean;
  warnings: NameAuditWarning[];
  summaryLine?: string;
}

export const CHARACTER_NAMING_REFERENCE_FILES = [
  'cultural-prism-and-closed-sets.md',
  'tactical-dual-track-and-surnames.md',
  'evolution-awakening-and-occult.md',
  'intimate-tonal-and-containment.md',
  'classical-cn-and-global-etymology.md',
  'anti-cliche-and-audit-checklist.md',
] as const;

export type CharacterNamingReferenceFile = (typeof CHARACTER_NAMING_REFERENCE_FILES)[number];

const PURE_CJK_RE = /^[\u4e00-\u9fff]+$/;
const CJK_CHAR_RE = /^[\u4e00-\u9fff]$/;

/** Common Chinese two-character compound surnames (复姓). */
const CHINESE_COMPOUND_SURNAMES: ReadonlySet<string> = new Set([
  '欧阳',
  '上官',
  '司徒',
  '慕容',
  '诸葛',
  '端木',
  '公孙',
  '皇甫',
  '夏侯',
  '长孙',
  '东方',
  '南宫',
  '西门',
  '独孤',
  '司马',
  '轩辕',
  '令狐',
  '宇文',
  '尉迟',
  '百里',
  '司空',
  '太史',
  '申屠',
  '公羊',
  '澹台',
  '宗政',
  '濮阳',
  '淳于',
  '单于',
  '太叔',
  '公冶',
  '仲孙',
  '闻人',
  '赫连',
  '鲜于',
  '闾丘',
  '南门',
  '呼延',
  '拓跋',
  '东郭',
  '北堂',
  '完颜',
  '纳兰',
  '钟离',
  '第五',
  '乐正',
  '巫马',
  '公西',
  '漆雕',
  '壤驷',
  '谷梁',
  '段干',
  '微生',
  '羊舌',
  '梁丘',
  '左丘',
  '东门',
  '西宫',
  '公良',
  '夹谷',
  '宰父',
  '归海',
  '岳帅',
  '缑亢',
  '况后',
  '有琴',
  '商牟',
  '墨哈',
  '谯笪',
  '年爱',
  '阳佟',
  '言福',
]);

/** Standard Chinese single-character surnames (百家姓 + 高频小说姓氏，排除 阿/老/小/大 等称谓前缀). */
const CHINESE_SINGLE_SURNAMES: ReadonlySet<string> = new Set(
  (
    '赵钱孙李周吴郑王冯陈褚卫蒋沈韩杨朱秦尤许何吕施张孔曹严华金魏陶姜' +
    '戚谢邹喻柏水窦章云苏潘葛奚范彭郎鲁韦昌马苗凤花方俞任袁柳酆鲍史唐' +
    '费廉岑薛雷贺倪汤滕殷罗毕郝邬安常乐于时傅皮卞齐康伍余元卜顾孟平黄' +
    '和穆萧尹姚邵湛汪祁毛禹狄米贝明臧计伏成戴谈宋茅庞熊纪舒屈项祝董梁' +
    '杜阮蓝闵席季麻强贾路娄危江童颜郭梅盛林刁钟徐邱骆高夏蔡田樊胡凌霍' +
    '虞万支柯昝管卢莫经房裘缪干解应宗丁宣贲邓郁单杭洪包诸左石崔吉钮龚' +
    '程嵇邢滑裴陆荣翁荀羊於惠甄曲家封芮羿储靳汲邴糜松井段富巫乌焦巴弓' +
    '牧隗山谷车侯宓蓬全郗班仰秋仲伊宫宁仇栾暴甘钭厉戎祖武符刘景詹束龙' +
    '叶幸司韶郜黎蓟薄印宿白怀蒲邰从鄂索咸籍赖卓蔺屠蒙池乔阴胥能苍双闻' +
    '莘党翟谭贡劳逄姬申扶堵冉宰郦雍郤璩桑桂濮牛寿通边扈燕冀郏浦尚农温' +
    '别庄晏柴瞿阎充慕连茹习宦艾鱼容向古易慎戈廖庾终暨居衡步都耿满弘匡' +
    '国文寇广禄阙东欧殳沃利蔚越夔隆师巩厍聂晁勾敖融冷訾辛阚那简饶空曾' +
    '毋沙乜养鞠须丰巢关蒯相查后荆红游竺权逯盖益桓公晋楚闫法汝鄢涂钦商' +
    '牟佘佴伯赏墨哈谯笪年爱阳佟言福楼迟鹿展岳祈卫洛夜风雪霜岚青玄冥烬' +
    '肖温顾陆沈苏林叶萧楚墨傅江谢裴晏霍厉季程许唐宋秦白宁安虞姜孟贺纪'
  ).split(''),
);

/** High-frequency Chinese homophone / visually confusable character groups. */
const HOMOPHONE_GROUPS: readonly (readonly string[])[] = [
  ['辰', '晨', '尘', '沉', '宸', '忱'],
  ['渊', '鸢', '远', '元', '原', '源', '缘', '苑'],
  ['汐', '溪', '曦', '熙', '希', '惜', '昔', '栖'],
  ['凌', '灵', '铃', '陵', '零', '菱', '翎'],
  ['婉', '晚', '宛', '挽', '琬', '菀'],
  ['墨', '莫', '默', '陌', '沫', '末'],
  ['砚', '彦', '燕', '颜', '言', '炎', '晏', '嫣', '烟', '岩'],
  ['霄', '萧', '肖', '潇', '晓', '宵', '逍', '枭'],
  ['清', '青', '轻', '晴', '倾', '卿', '擎'],
  ['白', '柏', '百', '败'],
  ['苏', '舒', '书', '疏', '殊', '姝', '淑'],
  ['轩', '玄', '宣', '弦', '璇', '萱', '暄'],
  ['寒', '涵', '韩', '晗', '函', '翰'],
  ['沐', '慕', '暮', '牧', '穆', '木'],
  ['洛', '落', '络', '珞', '骆'],
  ['浅', '千', '谦', '迁', '茜', '芊'],
  ['羽', '雨', '语', '宇', '玉', '御', '郁', '虞', '屿'],
  ['夜', '叶', '烨', '野', '冶', '曳'],
  ['瑶', '遥', '尧', '曜', '耀', '姚'],
  ['枫', '风', '峰', '锋', '封', '凤', '丰'],
  ['岚', '蓝', '兰', '澜', '阑'],
  ['梓', '紫', '子', '芷', '止', '之'],
  ['昊', '浩', '皓', '豪', '灏'],
  ['璃', '离', '黎', '梨', '漓', '礼'],
  ['瑾', '锦', '烬', '尽', '晋', '近'],
  ['凛', '林', '霖', '琳', '临', '麟'],
  ['昭', '朝', '照', '赵', '兆'],
  ['霜', '双', '爽'],
  ['雪', '血', '薛'],
  ['宁', '凝', '柠'],
];

const CHAR_TO_HOMOPHONE_GROUPS: ReadonlyMap<string, readonly number[]> = (() => {
  const map = new Map<string, number[]>();
  HOMOPHONE_GROUPS.forEach((group, groupIdx) => {
    for (const ch of group) {
      const existing = map.get(ch);
      if (existing) existing.push(groupIdx);
      else map.set(ch, [groupIdx]);
    }
  });
  return map;
})();

/** High-frequency overused AI / webnovel cliche full names. */
const AI_CLICHE_FULL_NAMES: ReadonlySet<string> = new Set([
  '林辰',
  '苏婉',
  '叶玄',
  '沈砚',
  '顾倾城',
  '凌霄',
  '墨渊',
  '楚风',
  '萧炎',
  '林凡',
  '陆沉',
  '叶辰',
  '苏沐',
  '沈清秋',
  '顾北',
  '白芷',
  '林清雪',
  '陈平安',
  '叶凡',
  '苏浅',
  '萧尘',
  '林动',
  '苏清雪',
  '陆川',
  '沈墨',
  '顾寒',
  '楚尘',
  '叶尘',
  '林枫',
  '苏念',
  '林渊',
  '顾辞',
  '陆景深',
  '霍霆骁',
  '江妄',
  '谢辞',
  '慕容雪',
  '冷傲天',
  '龙傲天',
  '叶良辰',
  '墨尘',
  '夜冥',
  '凌寒',
  '白浅',
  '洛璃',
  '云澈',
  '萧澈',
]);

/** High-frequency overused AI character roots when unsupported by etymology. */
const AI_CLICHE_ROOTS: ReadonlySet<string> = new Set([
  '轩',
  '辰',
  '凌',
  '傲',
  '紫',
  '汐',
  '墨',
  '梓',
  '昊',
  '嫣',
  '渊',
  '宸',
]);

function normalizeNameKey(raw: string): string {
  return raw.trim().toLowerCase().replace(/\s+/g, ' ');
}

function shareHomophoneGroup(a: string, b: string): boolean {
  if (a === b) return false;
  const groupsA = CHAR_TO_HOMOPHONE_GROUPS.get(a);
  const groupsB = CHAR_TO_HOMOPHONE_GROUPS.get(b);
  if (!groupsA || !groupsB) return false;
  return groupsA.some((g) => groupsB.includes(g));
}

function getBoundaryCjkChars(name: string, surname: string | null): string[] {
  const body = surname ? name.slice(surname.length) : name;
  const chars = Array.from(body).filter((ch) => CJK_CHAR_RE.test(ch));
  if (chars.length === 0) return [];
  if (chars.length === 1) return [chars[0]];
  const first = chars[0];
  const last = chars[chars.length - 1];
  return first === last ? [first] : [first, last];
}

/**
 * Extract a Chinese compound or single surname from a personal name.
 * Returns `null` for non-Chinese names, transliterations containing `·`, single characters,
 * or 4-char CJK phrases without a compound surname.
 */
export function extractChineseSurname(name: string): string | null {
  const trimmed = name.trim();
  if (!trimmed || !PURE_CJK_RE.test(trimmed)) return null;
  if (trimmed.length < 2 || trimmed.length > 4) return null;

  if (trimmed.length >= 3) {
    const firstTwo = trimmed.slice(0, 2);
    if (CHINESE_COMPOUND_SURNAMES.has(firstTwo)) {
      return firstTwo;
    }
  }

  if (trimmed.length === 2 || trimmed.length === 3) {
    const firstOne = trimmed[0];
    if (CHINESE_SINGLE_SURNAMES.has(firstOne)) {
      return firstOne;
    }
  }

  return null;
}

/**
 * Deterministic 5-dimension naming audit against existing cast cards:
 * 1. Exact & alias collision (excluding `selfCardId`)
 * 2. Surname frequency clustering (`>= 2` same-surname peers or `>= 25%` of existing cast)
 * 3. First/last character overlap with existing cast given names
 * 4. High-frequency homophone / visually similar character collision
 * 5. AI cliche full-name blacklist + unsupported AI cliche root check (suppressed when `etymology` is present)
 */
export function auditCandidateCharacterName(
  candidateName: string,
  existingCards: readonly NameAuditCardSummary[],
  opts?: { selfCardId?: string; etymology?: string; tier?: CharacterNamingTier },
): NameAuditResult {
  const trimmed = candidateName.trim();
  if (!trimmed) {
    return { ok: true, warnings: [] };
  }

  const candidateKey = normalizeNameKey(trimmed);
  const warnings: NameAuditWarning[] = [];

  const peers = existingCards.filter((card) => {
    if (!card || typeof card.name !== 'string' || !card.name.trim()) return false;
    if (opts?.selfCardId && card.id && card.id === opts.selfCardId) return false;
    return true;
  });

  // ── 1. Exact & alias collision ──
  const exactMatchedNames: string[] = [];
  const exactMatchedKeys = new Set<string>();
  const aliasMatchedNames: string[] = [];

  for (const peer of peers) {
    const peerName = peer.name.trim();
    const peerKey = normalizeNameKey(peerName);
    if (peerKey === candidateKey) {
      if (!exactMatchedNames.includes(peerName)) exactMatchedNames.push(peerName);
      exactMatchedKeys.add(peerKey);
      continue;
    }
    const aliases = [
      ...(Array.isArray(peer.aliases) ? peer.aliases : []),
      ...(Array.isArray(peer.deprecatedNames) ? peer.deprecatedNames : []),
    ];
    const hitAlias = aliases.find(
      (alias) =>
        typeof alias === 'string' &&
        alias.trim().length > 0 &&
        normalizeNameKey(alias) === candidateKey,
    );
    if (hitAlias && !aliasMatchedNames.includes(peerName)) {
      aliasMatchedNames.push(peerName);
    }
  }

  if (exactMatchedNames.length > 0) {
    warnings.push({
      code: 'exact-collision',
      severity: 'warn',
      message: `候选名「${trimmed}」与已有角色「${exactMatchedNames.join('、')}」完全重名，建议更换或明确区分。`,
      relatedNames: exactMatchedNames,
    });
  }

  if (aliasMatchedNames.length > 0) {
    warnings.push({
      code: 'alias-collision',
      severity: 'warn',
      message: `候选名「${trimmed}」与已有角色（${aliasMatchedNames.join('、')}）的别名/曾用名冲突。`,
      relatedNames: aliasMatchedNames,
    });
  }

  // ── 2. Surname frequency clustering ──
  const candidateSurname = extractChineseSurname(trimmed);
  const nonExactPeers = peers.filter((p) => !exactMatchedKeys.has(normalizeNameKey(p.name)));

  if (candidateSurname && peers.length > 0) {
    const sameSurnameNames: string[] = [];
    for (const peer of peers) {
      const peerName = peer.name.trim();
      if (
        extractChineseSurname(peerName) === candidateSurname &&
        !sameSurnameNames.includes(peerName)
      ) {
        sameSurnameNames.push(peerName);
      }
    }
    const sameCount = sameSurnameNames.length;
    const shareRatio = sameCount / peers.length;
    if (sameCount >= 2 || (sameCount >= 1 && shareRatio >= 0.25)) {
      const pct = Math.round(shareRatio * 100);
      warnings.push({
        code: 'surname-cluster',
        severity: 'warn',
        message: `姓氏「${candidateSurname}」在现有角色中已出现 ${sameCount} 人（占 ${pct}%：${sameSurnameNames.slice(0, 5).join('、')}），建议换姓以增强群像辨识度（家族同姓设定可保留）。`,
        relatedNames: sameSurnameNames,
      });
    }
  }

  // ── 3. First / last character overlap ──
  const candidateBoundaryChars = getBoundaryCjkChars(trimmed, candidateSurname);
  if (candidateBoundaryChars.length > 0 && nonExactPeers.length > 0) {
    const overlappedPeers: string[] = [];
    const overlappedChars = new Set<string>();

    for (const peer of nonExactPeers) {
      const peerName = peer.name.trim();
      const peerSurname = extractChineseSurname(peerName);
      const peerBoundaryChars = getBoundaryCjkChars(peerName, peerSurname);
      if (peerBoundaryChars.length === 0) continue;

      const shared = candidateBoundaryChars.filter((ch) => peerBoundaryChars.includes(ch));
      if (shared.length > 0) {
        for (const ch of shared) overlappedChars.add(ch);
        if (!overlappedPeers.includes(peerName)) overlappedPeers.push(peerName);
      }
    }

    if (overlappedPeers.length > 0) {
      warnings.push({
        code: 'char-overlap',
        severity: 'info',
        message: `名首/名尾字（${Array.from(overlappedChars).join('、')}）与已有角色「${overlappedPeers.slice(0, 5).join('、')}」重叠，快速阅读时可能产生视觉混淆。`,
        relatedNames: overlappedPeers,
      });
    }
  }

  // ── 4. Homophone / visually similar character group collision ──
  const candidateCjkChars = Array.from(trimmed).filter((ch) => CJK_CHAR_RE.test(ch));
  if (candidateCjkChars.length > 0 && nonExactPeers.length > 0) {
    const candidateGivenChars = Array.from(
      candidateSurname ? trimmed.slice(candidateSurname.length) : trimmed,
    ).filter((ch) => CJK_CHAR_RE.test(ch));
    const homophonePeers: string[] = [];
    const pairLabels: string[] = [];
    let hasStrongHomophone = false;

    for (const peer of nonExactPeers) {
      const peerName = peer.name.trim();
      const peerSurname = extractChineseSurname(peerName);
      const peerGivenChars = Array.from(
        peerSurname ? peerName.slice(peerSurname.length) : peerName,
      ).filter((ch) => CJK_CHAR_RE.test(ch));

      let surnameSameOrHomophone = false;
      let matchedPair: string | null = null;

      if (candidateSurname && peerSurname) {
        if (candidateSurname === peerSurname) {
          surnameSameOrHomophone = true;
        } else if (
          candidateSurname.length === 1 &&
          peerSurname.length === 1 &&
          shareHomophoneGroup(candidateSurname, peerSurname)
        ) {
          surnameSameOrHomophone = true;
          matchedPair = `${candidateSurname}/${peerSurname}`;
        }
      }

      let givenHomophonePair: string | null = null;
      for (const cCh of candidateGivenChars) {
        for (const pCh of peerGivenChars) {
          if (shareHomophoneGroup(cCh, pCh)) {
            givenHomophonePair = `${cCh}/${pCh}`;
            break;
          }
        }
        if (givenHomophonePair) break;
      }

      if (givenHomophonePair) {
        if (surnameSameOrHomophone) hasStrongHomophone = true;
        if (!homophonePeers.includes(peerName)) homophonePeers.push(peerName);
        if (!pairLabels.includes(givenHomophonePair)) pairLabels.push(givenHomophonePair);
      } else if (matchedPair) {
        if (!homophonePeers.includes(peerName)) homophonePeers.push(peerName);
        if (!pairLabels.includes(matchedPair)) pairLabels.push(matchedPair);
      }
    }

    if (homophonePeers.length > 0) {
      warnings.push({
        code: 'homophone-collision',
        severity: hasStrongHomophone ? 'warn' : 'info',
        message: `候选名「${trimmed}」与已有角色「${homophonePeers.slice(0, 5).join('、')}」存在同音/形近字碰撞（${pairLabels.slice(0, 4).join('、')}），听觉或速读易串人。`,
        relatedNames: homophonePeers,
      });
    }
  }

  // ── 5. AI cliche full name & unsupported cliche root ──
  if (AI_CLICHE_FULL_NAMES.has(trimmed)) {
    warnings.push({
      code: 'ai-cliche-name',
      severity: 'warn',
      message: `候选名「${trimmed}」命中高频 AI/网文模板重灾区整名黑名单，读者易产生廉价或串戏感，建议结合世界观语源重新构思。`,
    });
  }

  const hasEtymology = typeof opts?.etymology === 'string' && opts.etymology.trim().length > 0;
  if (!hasEtymology) {
    const hitRoots: string[] = [];
    for (const ch of candidateCjkChars) {
      if (AI_CLICHE_ROOTS.has(ch) && !hitRoots.includes(ch)) {
        hitRoots.push(ch);
      }
    }
    if (hitRoots.length > 0) {
      warnings.push({
        code: 'ai-cliche-root',
        severity: 'warn',
        message: `候选名「${trimmed}」含高频 AI 泛用字根（${hitRoots.join('、')}）且缺少语源考据（namingProfile.etymology）；若确为世界观/字辈需要请补充 etymology，否则建议替换。`,
      });
    }
  }

  const warnCount = warnings.filter((w) => w.severity === 'warn').length;
  const infoCount = warnings.length - warnCount;
  const ok = warnCount === 0;

  let summaryLine: string | undefined;
  if (warnings.length > 0) {
    const counts: string[] = [];
    if (warnCount > 0) counts.push(`${warnCount} 项告警`);
    if (infoCount > 0) counts.push(`${infoCount} 项提示`);
    summaryLine = `「${trimmed}」命名体检发现 ${counts.join('、')}（${warnings.map((w) => w.code).join(', ')}）`;
  }

  return {
    ok,
    warnings,
    ...(summaryLine ? { summaryLine } : {}),
  };
}

/**
 * Build a compact 2-line zero-LLM cast digest for planner/writer prompts:
 * - Line 1: Occupied full names list (compactly annotated with aliases & deprecated names when present)
 * - Line 2: High-frequency surname avoidance alert
 * Returns empty string when no valid character cards exist.
 *
 * Security / dual-track note: callers MUST pre-filter adult-only cards before passing `cards`
 * on all-ages / sandbox tracks so hidden adult names, aliases, and deprecated names never leak.
 */
export function buildExistingCastNamesDigest(
  cards: readonly NameAuditCardSummary[],
  opts?: { maxListedNames?: number; maxLine1Chars?: number },
): string {
  const entries: Array<{ name: string; aliases: string[]; deprecatedNames: string[] }> = [];
  const seenKeys = new Set<string>();
  const surnameCounts = new Map<string, number>();

  for (const card of cards) {
    if (!card || typeof card.name !== 'string') continue;
    const trimmed = card.name.trim();
    if (!trimmed) continue;
    const key = normalizeNameKey(trimmed);
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);

    const cardAliases: string[] = [];
    const cardDeprecated: string[] = [];
    const seenCardExtras = new Set<string>([key]);

    if (Array.isArray(card.aliases)) {
      for (const rawAlias of card.aliases) {
        if (typeof rawAlias !== 'string') continue;
        const alias = rawAlias.trim();
        if (!alias) continue;
        const aliasKey = normalizeNameKey(alias);
        if (seenCardExtras.has(aliasKey)) continue;
        seenCardExtras.add(aliasKey);
        cardAliases.push(alias);
      }
    }
    if (Array.isArray(card.deprecatedNames)) {
      for (const rawDep of card.deprecatedNames) {
        if (typeof rawDep !== 'string') continue;
        const dep = rawDep.trim();
        if (!dep) continue;
        const depKey = normalizeNameKey(dep);
        if (seenCardExtras.has(depKey)) continue;
        seenCardExtras.add(depKey);
        cardDeprecated.push(dep);
      }
    }

    entries.push({ name: trimmed, aliases: cardAliases, deprecatedNames: cardDeprecated });

    const surname = extractChineseSurname(trimmed);
    if (surname) {
      surnameCounts.set(surname, (surnameCounts.get(surname) ?? 0) + 1);
    }
  }

  if (entries.length === 0) return '';

  const maxListed = Math.max(1, Math.floor(opts?.maxListedNames ?? 40));
  const maxLine1Chars = Math.max(120, Math.floor(opts?.maxLine1Chars ?? 420));
  const listedEntries = entries.slice(0, maxListed);
  const omitted = entries.length - listedEntries.length;

  const formatEntry = (
    entry: { name: string; aliases: string[]; deprecatedNames: string[] },
    includeExtras: boolean,
  ): string => {
    if (!includeExtras || (entry.aliases.length === 0 && entry.deprecatedNames.length === 0)) {
      return entry.name;
    }
    const tags: string[] = [];
    if (entry.aliases.length > 0) {
      tags.push(`别:${entry.aliases.slice(0, 2).join('/')}`);
    }
    if (entry.deprecatedNames.length > 0) {
      tags.push(`弃:${entry.deprecatedNames.slice(0, 2).join('/')}`);
    }
    return `${entry.name}(${tags.join(';')})`;
  };

  const prefix = `已占角色全名（共 ${entries.length} 人）：`;
  const suffix = omitted > 0 ? ` 等（另省略 ${omitted} 人）` : '';

  // Fit as many alias/deprecated annotations as possible within `maxLine1Chars` without dropping primary names.
  let line1 = `${prefix}${listedEntries.map((e) => formatEntry(e, true)).join('、')}${suffix}`;
  if (line1.length > maxLine1Chars) {
    const plainBaseLen =
      prefix.length +
      suffix.length +
      listedEntries.reduce((acc, e, idx) => acc + e.name.length + (idx > 0 ? 1 : 0), 0);
    let extraBudget = Math.max(0, maxLine1Chars - plainBaseLen);
    const compactTokens = listedEntries.map((entry) => {
      if (extraBudget <= 0 || (entry.aliases.length === 0 && entry.deprecatedNames.length === 0)) {
        return entry.name;
      }
      const annotated = formatEntry(entry, true);
      const delta = annotated.length - entry.name.length;
      if (delta <= extraBudget) {
        extraBudget -= delta;
        return annotated;
      }
      // Try single-item fallback annotation when budget is tight
      const firstExtra =
        entry.aliases.length > 0
          ? `${entry.name}(别:${entry.aliases[0]})`
          : `${entry.name}(弃:${entry.deprecatedNames[0]})`;
      const singleDelta = firstExtra.length - entry.name.length;
      if (singleDelta <= extraBudget) {
        extraBudget -= singleDelta;
        return firstExtra;
      }
      return entry.name;
    });
    line1 = `${prefix}${compactTokens.join('、')}${suffix}`;
  }

  const sortedSurnames = Array.from(surnameCounts.entries()).sort((a, b) => b[1] - a[1]);
  const clustered = sortedSurnames.filter(([, count]) => count >= 2).slice(0, 5);

  let line2: string;
  if (clustered.length > 0) {
    const items = clustered.map(([s, c]) => `「${s}」(${c}人)`).join('、');
    line2 = `高频姓氏避让预警：${items} — 新建角色请优先换姓并避开同音/重字碰撞。`;
  } else if (sortedSurnames.length > 0) {
    const topUsed = sortedSurnames
      .slice(0, 8)
      .map(([s, c]) => `${s}(${c})`)
      .join('、');
    line2 = `高频姓氏避让预警：当前暂无同姓聚集（已用姓氏：${topUsed}），新建角色请继续保持姓氏与声韵多样化。`;
  } else {
    line2 =
      '高频姓氏避让预警：当前名录以非汉姓/外语人名为主，新建角色请保持首音节与语源拼写区分度。';
  }

  return `${line1}\n${line2}`;
}

interface ReferenceRule {
  file: CharacterNamingReferenceFile;
  keywords: readonly string[];
}

const REFERENCE_ROUTING_RULES: readonly ReferenceRule[] = [
  {
    file: 'cultural-prism-and-closed-sets.md',
    keywords: [
      '二次元',
      '二游',
      '大世界',
      '西幻',
      '奇幻',
      '异世界',
      '太空歌剧',
      '星际',
      '多文明',
      '七神',
      '执行官',
      '星神',
      '米哈游',
      '原神',
      '星铁',
      '崩坏',
      '绝区零',
      '轻小说',
      '魔幻',
      '神明',
      '封闭序列',
      '魔法',
      '领主',
      '基建',
      '群像',
      '魔导',
      '剑与魔法',
      '勇者',
      'fantasy',
      'acg',
      'isekai',
      'space opera',
      'anime',
      'litrpg',
      'progression',
      'high fantasy',
    ],
  },
  {
    file: 'tactical-dual-track-and-surnames.md',
    keywords: [
      '废土',
      '末世',
      '末日',
      '军事',
      '特工',
      '佣兵',
      '干员',
      '代号',
      '战术',
      '方舟',
      '明日方舟',
      '鹰角',
      '小队',
      '天灾',
      '囤货',
      '武装',
      '战争',
      '军旅',
      '谍战',
      '雇佣兵',
      '行动组',
      '黑深残',
      '暗黑',
      '生存',
      '硬核',
      '赏金',
      'tactical',
      'military',
      'apocalypse',
      'post-apocalyptic',
      'codename',
      'arknights',
      'grimdark',
      'dark fantasy',
      'survival',
      'dieselpunk',
    ],
  },
  {
    file: 'evolution-awakening-and-occult.md',
    keywords: [
      '科幻',
      '赛博',
      '赛博朋克',
      '蒸汽朋克',
      '机甲',
      '机械',
      '人形',
      '克苏鲁',
      '克系',
      '神秘学',
      '诡秘',
      '怪谈',
      '新怪谈',
      '规则怪谈',
      '无限流',
      '副本',
      '轮回',
      '惊悚',
      '悬疑',
      '推理',
      '灵异',
      '异能',
      '超凡',
      '诡异',
      '鸣潮',
      '库洛',
      '少女前线',
      '重返未来',
      '1999',
      '觉醒',
      '编号',
      'scifi',
      'sci-fi',
      'cyberpunk',
      'steampunk',
      'mecha',
      'occult',
      'cthulhu',
      'lovecraft',
      'eldritch',
      'horror',
      'mystery',
      'infinite',
      'supernatural',
      'weird fiction',
    ],
  },
  {
    file: 'intimate-tonal-and-containment.md',
    keywords: [
      '言情',
      '恋爱',
      '乙女',
      '甜宠',
      '现言',
      '现代言情',
      '都市言情',
      '追妻',
      '火葬场',
      '破镜重圆',
      '豪门',
      '校园',
      '青春',
      '职场',
      '都市异能',
      '都市',
      '日常',
      '治愈',
      '轻喜',
      '收容',
      '异常',
      '禁闭者',
      '无期迷途',
      '恋与',
      '叠纸',
      '深空',
      '情感',
      'romance',
      'otome',
      'urban',
      'modern',
      'containment',
      'scp',
      'slice of life',
      'slice-of-life',
      'cozy',
    ],
  },
  {
    file: 'classical-cn-and-global-etymology.md',
    keywords: [
      '仙侠',
      '修仙',
      '修真',
      '武侠',
      '玄幻',
      '高武',
      '东方玄幻',
      '东方奇幻',
      '历史',
      '古言',
      '古代',
      '朝堂',
      '宫斗',
      '宅斗',
      '权谋',
      '种田',
      '穿越',
      '架空历史',
      '民国',
      '先秦',
      '大唐',
      '大明',
      '宋朝',
      '三国',
      '江湖',
      '宗门',
      '家族修仙',
      '洪荒',
      '志怪',
      '聊斋',
      '古典',
      '国风',
      '字辈',
      'xianxia',
      'xuanhuan',
      'wuxia',
      'history',
      'historical',
      'classical',
      'cultivation',
    ],
  },
  {
    file: 'anti-cliche-and-audit-checklist.md',
    keywords: [
      '去ai味',
      '防撞名',
      '撞名',
      '审核清单',
      '黑名单',
      '烂大街',
      '命名体检',
      'anti-cliche',
    ],
  },
];

/**
 * Deterministically select 1–2 `character-naming/references/*.md` filenames best matching
 * the project's genre tags, overview, and writing rules for planner/writer prompt injection.
 */
export function selectNamingReferencesForProject(input: {
  genreTags?: readonly string[];
  overviewText?: string;
  writingRulesText?: string;
}): string[] {
  const tagBlob = (input.genreTags ?? [])
    .filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
    .join(' ')
    .toLowerCase();
  const bodyBlob = `${input.overviewText ?? ''} ${input.writingRulesText ?? ''}`.toLowerCase();

  const scored: Array<{ file: CharacterNamingReferenceFile; score: number; order: number }> = [];

  REFERENCE_ROUTING_RULES.forEach((rule, order) => {
    let score = 0;
    for (const kw of rule.keywords) {
      const needle = kw.toLowerCase();
      if (tagBlob.includes(needle)) score += 3;
      if (bodyBlob.includes(needle)) score += 1;
    }
    if (score > 0) {
      scored.push({ file: rule.file, score, order });
    }
  });

  if (scored.length === 0) {
    return ['anti-cliche-and-audit-checklist.md'];
  }

  scored.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.order - b.order));
  const top1 = scored[0];
  const top2 = scored[1];

  if (top2 && top2.score >= Math.max(2, Math.ceil(top1.score * 0.5))) {
    return [top1.file, top2.file];
  }

  return [top1.file];
}
