/**
 * Zero-LLM deterministic multi-culture morphological name candidate generator.
 * Pure TypeScript; zero external dependencies. Character names strictly pass `nameAudit`.
 */
import type { CharacterNamingTier } from '../contracts/creativeFields/assetCardDomainFields';
import {
  auditCandidateCharacterName,
  type NameAuditCardSummary,
  type NameAuditResult,
} from './nameAudit';

export const NAME_CULTURE_FAMILIES = [
  'cn_classical',
  'cn_wuxia',
  'west_latin',
  'west_nordic',
  'jp_classical',
  'fantasy_neutral',
] as const;

export type NameCultureFamily = (typeof NAME_CULTURE_FAMILIES)[number];
export type NameCandidateKind = 'character' | 'title_rank' | 'place';
export type NameStyleTag = 'neutral' | 'noble' | 'commoner' | 'martial' | 'arcane';

export interface GenerateNameCandidatesInput {
  culture: NameCultureFamily;
  kind: NameCandidateKind;
  count?: number;
  seed?: string;
  existingCards?: readonly NameAuditCardSummary[];
  existingNames?: readonly string[];
  styleTag?: NameStyleTag;
  strictAudit?: boolean;
  allowInfoOverlap?: boolean;
  tier?: CharacterNamingTier;
}

export interface GeneratedNameCandidate {
  name: string;
  culture: NameCultureFamily;
  kind: NameCandidateKind;
  morphemes: string[];
  suffixKey: string;
  audit?: NameAuditResult;
}

export interface GenerateNameCandidatesResult {
  culture: NameCultureFamily;
  kind: NameCandidateKind;
  seed: string;
  candidates: GeneratedNameCandidate[];
  rejectedByAuditCount: number;
  rejectedByDiversityCount: number;
  exhausted: boolean;
}

interface CultureLexicon {
  surnames: readonly string[];
  givenLead: readonly string[];
  givenTail: readonly string[];
  singleGiven: readonly string[];
  titleMod: readonly string[];
  titleCore: readonly string[];
  titleTail: readonly string[];
  placeMod: readonly string[];
  placeCore: readonly string[];
  placeTail: readonly string[];
  joiner: '' | ' ' | '·';
  twoPartJoin: '' | ' ';
  isPhoneticLatin: boolean;
}

const c = (s: string): readonly string[] => s.split('');
const w = (s: string): readonly string[] => s.split(' ');

const LEXICONS: Readonly<Record<NameCultureFamily, CultureLexicon>> = {
  cn_classical: {
    surnames: c('杜梁孟徐裴卢薛韩崔韦陶郑孙严魏许邹彭窦殷贺姚宋冯潘蔡钱周褚蒋施卫'),
    givenLead: c('怀守思敬绍文廷景元崇仲叔季致明知承从定伯济启修敦衡惟'),
    givenTail: c('安礼衡平宁和诚达纲纪昌通成简章儒直方敏慎信康庆祥业裕'),
    singleGiven: c('博端让朴厚纯勤刚宽毅恭谦峻畅'),
    titleMod: c('宣平镇靖昭宁怀辅定抚监承理御督'),
    titleCore: c('边戎河渠漕盐律文仪度仓府郡关州'),
    titleTail: c('令尉郎使尹丞判史监卿佐簿正守司'),
    placeMod: c('北南长平曲白赤石松桑苇榆芦桐柳'),
    placeCore: c('河沙梁坪坂矶渡阜坡原坞坳渠湾津'),
    placeTail: c('郡县驿镇坊铺关塞堡里圩集口城乡'),
    joiner: '',
    twoPartJoin: '',
    isPhoneticLatin: false,
  },
  cn_wuxia: {
    surnames: c('卓阮鲍聂柴焦岳关段方龚郝瞿靳耿戚伍毕卜滕樊霍祝邓尹庞钟项邵谭'),
    givenLead: c('铁石青长横断烈飞逐破追斩疾惊劲苍孤独野猛雄稳快沉冷赤'),
    givenTail: c('山川岩松柏鹰豹虎狼刀剑枪戟弓盾拳掌风雷电浪波石峰崖镖'),
    singleGiven: c('刚烈豪奔飙莽猛横雄霸坚韧硬厉'),
    titleMod: c('铁青赤金银铜飞神绝疾伏镇追破奔'),
    titleCore: c('掌拳刀剑镖马虎豹鹰鹤猿蛇旗舵堂'),
    titleTail: c('手头主师使客卫杰雄豪首长尊将魁'),
    placeMod: c('断绝野黑荒老乱冷黄瘦陡狭急回横'),
    placeCore: c('马鹰狼风刀石骨沙泥苇竹松崖峡涧'),
    placeTail: c('岭坳堡寨庄渡铺栈口谷壑滩坪集庙'),
    joiner: '',
    twoPartJoin: '',
    isPhoneticLatin: false,
  },
  west_latin: {
    surnames: w(
      'Varga Morel Corti Salvi Bellin Ferran Calder Rovira Marchetti Sorin Albani Branca Doria Fabbri Gallo Lombard Mancini Neri Orsini Pellegrini Rinaldi Santi Tassi Valenti Zanini Castell Montan Ribera',
    ),
    givenLead: w(
      'Mar Cor Val Luc Ser Dom Oct Cam Fab Jul Gab Tiber Cael Pius Rom Cla Ver Ant Ben Cel Dac Flor Hon Ign',
    ),
    givenTail: w('cus ius us an en or on ia ina ella is as em al ir eo ar et io ul'),
    singleGiven: w('Titus Nero Sextus Cato Florus Remus Gaius Vitus Brutus Milo'),
    titleMod: w('High Grand Prime Outer Civic First Royal Lower Fleet March Crown Salt'),
    titleCore: w('Curia Consul Legate Edile Praet Tribun Quest Censor Vicar Prefect Senat Bail'),
    titleTail: w('or ar us ate er on en iff ist ex um is'),
    placeMod: w('Civ Port Pont Camp Font Mont Val Sal Cast Ferr Ver Sol'),
    placeCore: w('ari ov el or en an um in ul ac et is'),
    placeTail: w('ia um on os a is en es or ar us e'),
    joiner: ' ',
    twoPartJoin: ' ',
    isPhoneticLatin: true,
  },
  west_nordic: {
    surnames: w(
      'Haldor Skov Bergen Korsholm Dahl Foss Holmgren Nystrom Solbak Eikland Vester Lindqvist Sorensen Kallio Mikkelsen Tornberg Birkeland Ostlund Gronlund Lunden Strand Aasen Brekke Rydberg Hagen Vikstrom',
    ),
    givenLead: w(
      'Tor Bjor Sig Hal Ing Olav Rag Sven Ulf Eir Fre Gun Knut Leif Mik Nil Per Sten Torm Vid Asg Dag Frode Geir',
    ),
    givenTail: w('ir ar en or un olf mund var bjorn rik sten hild rid dis ger lof vald ny'),
    singleGiven: w('Skald Rolf Egil Bryn Kari Liva Siri Tove Odd Tryg'),
    titleMod: w('Fjord Hearth Iron Ice Pine Hull Shield Oar Gale Rime Peat Stone'),
    titleCore: w('Jarl Thane Skald Warden Skipper Reeve Huscarl Steer Hersir Law Moot Smith'),
    titleTail: w('man son wright guard keeper helm born folk chief hand watch mark'),
    placeMod: w('Fjord Nord Syd Ost Vest Hvit Svart Skog Fjell Myr Stein Kald'),
    placeCore: w('vik nes dal holm fjord mark berg sund strand li bak rud'),
    placeTail: w('en stad heim borg by torp vik oy gard tun fell havn'),
    joiner: ' ',
    twoPartJoin: ' ',
    isPhoneticLatin: true,
  },
  jp_classical: {
    surnames: w(
      '高桥 藤田 黑田 浅野 松平 细川 岛津 佐竹 北条 今川 长尾 真田 前田 上杉 武田 毛利 大友 伊达 德川 丰臣 柴田 明智 丹羽 泷川 筒井 小早川 蜂须贺 森川 片桐 本多',
    ),
    givenLead: c('信秀家政忠义直康盛景晴辉长胜重定俊清高成正良广兼通照'),
    givenTail: c('长康宗政忠元光直胜隆晴景盛之成实弘秀赖纲行方房泰经规'),
    singleGiven: c('悟彻诚忍勇慎恭敬谦武刚宽顺稳'),
    titleMod: c('右左中大小勘评军总目普作郡町浦'),
    titleCore: c('奉代笔头目监卫兵马膳仓船城番使'),
    titleTail: c('行官头役众助丞守司正介掾尉督方'),
    placeMod: c('东西南北上下赤青白黑松竹杉滨岩'),
    placeCore: c('坂川谷冈田原崎岛浦泽津野峰桥井'),
    placeTail: c('宿城町村关滨港庄郡国津谷原崎川'),
    joiner: '',
    twoPartJoin: '',
    isPhoneticLatin: false,
  },
  fantasy_neutral: {
    surnames: w(
      'Kelmar Dorin Tavrik Belvar Orlin Mirek Solvik Garrin Halvar Fenwick Bracken Corvin Alden Verrin Tamlin Rohan Oswin Bramwell Harrow Kestrel Larkin Mercer Penn Quill Redd Sorrel Thorn Warden',
    ),
    givenLead: w(
      'Kar Bel Dor Tal Mor Sel Vek Ren Jor Lan Nor Pell Quin Rik Sar Tov Ver Wey Yor Zel Bram Cael Dax Fen',
    ),
    givenTail: w('en ar in or ul ak ek ik ok an is as em et on un ia oa ra na'),
    singleGiven: w('Bram Keld Tarn Vex Sorn Dusk Fael Gale Moss Rusk'),
    titleMod: w('Amber Basalt Copper Flint Granite Iron Nickel Quartz Slate Tin Zinc Ashen'),
    titleCore: w(
      'Archon Bursar Cantor Delver Factor Keeper Lictor Mason Proctor Scribe Tally Verger',
    ),
    titleTail: w('en ar er or on ix um al ist eer ate ry'),
    placeMod: w('Ald Briar Cairn Dell Ember Firth Glen Heath Ing Jut Knoll Loam'),
    placeCore: w('barr crag dike edge ford gate holt isle moor nook port rill'),
    placeTail: w('ham ton wick ley by more stead well mere shill crag run'),
    joiner: ' ',
    twoPartJoin: ' ',
    isPhoneticLatin: true,
  },
};

function fnv1a32(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0 || 0x9e3779b9;
}

function makeRng(seed: string): () => number {
  let s = fnv1a32(seed);
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return (s >>> 0) / 0x100000000;
  };
}

function pick<T>(arr: readonly T[], rng: () => number): T {
  return arr[Math.floor(rng() * arr.length) % arr.length]!;
}

function hasDegeneratePattern(name: string, isPhoneticLatin: boolean): boolean {
  if (!name.trim()) return true;
  if (/(.)\1{2,}/.test(name)) return true;
  if (!isPhoneticLatin) {
    // Reject adjacent duplicate CJK characters such as "林林" or "山山"
    if (/([\u4e00-\u9fff])\1/.test(name)) return true;
    return false;
  }
  // Reject harsh 3+ consecutive vowels or 5+ consecutive consonants in Latin tokens
  for (const token of name.split(/[\s·-]+/)) {
    if (!token) continue;
    if (/[aeiouy]{3,}/i.test(token)) return true;
    if (/[bcdfghjklmnpqrstvwxz]{5,}/i.test(token)) return true;
    if (token.length >= 4 && token.toLowerCase().slice(0, 2) === token.toLowerCase().slice(2, 4)) {
      return true;
    }
  }
  return false;
}

function normalizeKey(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[\s·\-_]+/g, '');
}

function composeCandidate(
  lex: CultureLexicon,
  kind: NameCandidateKind,
  styleTag: NameStyleTag,
  rng: () => number,
): { name: string; morphemes: string[]; suffixKey: string } {
  if (kind === 'character') {
    const surname = pick(lex.surnames, rng);
    const useSingle =
      styleTag === 'commoner' ? rng() < 0.45 : styleTag === 'noble' ? rng() < 0.12 : rng() < 0.22;
    if (useSingle) {
      const single = pick(lex.singleGiven, rng);
      const name = `${surname}${lex.joiner}${single}`;
      return { name, morphemes: [surname, single], suffixKey: single.slice(-1).toLowerCase() };
    }
    const lead = pick(lex.givenLead, rng);
    const tail = pick(lex.givenTail, rng);
    const given =
      lex.isPhoneticLatin && lead.toLowerCase().slice(-1) === tail.toLowerCase().slice(0, 1)
        ? `${lead}${tail.slice(1)}`
        : `${lead}${tail}`;
    const name = `${surname}${lex.joiner}${given}`;
    return {
      name,
      morphemes: [surname, lead, tail],
      suffixKey: tail.slice(-Math.min(2, tail.length)).toLowerCase(),
    };
  }
  if (kind === 'title_rank') {
    const mod = pick(lex.titleMod, rng);
    const core = pick(lex.titleCore, rng);
    const tail = pick(lex.titleTail, rng);
    if (lex.isPhoneticLatin) {
      const mergedCore =
        core.toLowerCase().endsWith(tail.toLowerCase().slice(0, 1)) && tail.length > 1
          ? `${core}${tail.slice(1)}`
          : `${core}${tail}`;
      return {
        name: `${mod}${lex.twoPartJoin}${mergedCore}`,
        morphemes: [mod, core, tail],
        suffixKey: tail.toLowerCase(),
      };
    }
    return { name: `${mod}${core}${tail}`, morphemes: [mod, core, tail], suffixKey: tail };
  }
  const mod = pick(lex.placeMod, rng);
  const core = pick(lex.placeCore, rng);
  const tail = pick(lex.placeTail, rng);
  const mergedPlace =
    lex.isPhoneticLatin && core.toLowerCase().endsWith(tail[0]?.toLowerCase() ?? '')
      ? `${core.slice(0, -1)}${tail}`
      : `${core}${tail}`;
  const name = `${mod}${mergedPlace}`;
  return { name, morphemes: [mod, core, tail], suffixKey: tail.toLowerCase() };
}

export function generateNameCandidates(
  input: GenerateNameCandidatesInput,
): GenerateNameCandidatesResult {
  const count = Math.max(0, Math.min(100, Math.floor(input.count ?? 8)));
  const styleTag: NameStyleTag = input.styleTag ?? 'neutral';
  const strictAudit = input.strictAudit !== false;
  const allowInfoOverlap = input.allowInfoOverlap !== false;
  const seed = input.seed?.trim() || `${input.culture}:${input.kind}:${styleTag}:${count}`;
  const lex = LEXICONS[input.culture];
  const rng = makeRng(seed);

  if (count === 0) {
    return {
      culture: input.culture,
      kind: input.kind,
      seed,
      candidates: [],
      rejectedByAuditCount: 0,
      rejectedByDiversityCount: 0,
      exhausted: false,
    };
  }

  const maxPerSuffix = Math.max(1, Math.floor(count * 0.3));
  const maxAttempts = Math.max(count * 12, 48);
  const seenKeys = new Set<string>();
  const suffixCounts = new Map<string, number>();
  const rollingPeers: NameAuditCardSummary[] = [
    ...(input.existingCards ?? []),
    ...(input.existingNames ?? []).filter(Boolean).map((name) => ({ name })),
  ];
  for (const peer of rollingPeers) {
    if (peer.name?.trim()) seenKeys.add(normalizeKey(peer.name));
  }

  const candidates: GeneratedNameCandidate[] = [];
  let rejectedByAuditCount = 0;
  let rejectedByDiversityCount = 0;
  let lastSuffixKey = '';

  for (let attempt = 0; attempt < maxAttempts && candidates.length < count; attempt += 1) {
    const raw = composeCandidate(lex, input.kind, styleTag, rng);
    const key = normalizeKey(raw.name);
    if (seenKeys.has(key) || hasDegeneratePattern(raw.name, lex.isPhoneticLatin)) {
      rejectedByDiversityCount += 1;
      continue;
    }
    const curSuffixCount = suffixCounts.get(raw.suffixKey) ?? 0;
    if (curSuffixCount >= maxPerSuffix || (raw.suffixKey === lastSuffixKey && count >= 3)) {
      rejectedByDiversityCount += 1;
      continue;
    }

    let audit: NameAuditResult | undefined;
    if (input.kind === 'character') {
      audit = auditCandidateCharacterName(
        raw.name,
        rollingPeers,
        input.tier ? { tier: input.tier } : undefined,
      );
      const hasWarn = !audit.ok;
      const hasOverlap = !allowInfoOverlap && audit.warnings.some((w) => w.code === 'char-overlap');
      if ((strictAudit && hasWarn) || hasOverlap) {
        rejectedByAuditCount += 1;
        continue;
      }
      rollingPeers.push({ name: raw.name, ...(input.tier ? { tier: input.tier } : {}) });
    }

    seenKeys.add(key);
    suffixCounts.set(raw.suffixKey, curSuffixCount + 1);
    lastSuffixKey = raw.suffixKey;
    candidates.push({
      name: raw.name,
      culture: input.culture,
      kind: input.kind,
      morphemes: raw.morphemes,
      suffixKey: raw.suffixKey,
      ...(audit ? { audit } : {}),
    });
  }

  return {
    culture: input.culture,
    kind: input.kind,
    seed,
    candidates,
    rejectedByAuditCount,
    rejectedByDiversityCount,
    exhausted: candidates.length < count,
  };
}
