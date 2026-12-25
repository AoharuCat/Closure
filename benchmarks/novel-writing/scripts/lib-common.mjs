/**
 * Shared zero-dependency helpers and transparent public lexicons for the
 * independent novel-writing benchmark scripts.
 */
import fs from 'node:fs';
import path from 'node:path';

export const PREFERRED_GROUP_ORDER = ['baseline-natural', 'baseline-engineered', 'closure'];

export const CLICHE_NAMES = new Set(
  (
    '林辰,林墨,林渊,林风,林羽,陆沉,陆离,陆渊,苏婉,苏晚,苏清,苏晴,' +
    '沈砚,沈墨,沈清秋,顾衍,顾沉,顾景琛,叶凡,叶辰,萧炎,墨渊,夜寒,慕容,' +
    '楚云,江澄,江浸月,温言,白浅,洛尘,谢无咎,艾琳,莉莉丝,蕾娜,克洛伊,' +
    '亚历克斯,凯尔,艾莉丝,塞巴斯蒂安,维多利亚,卢卡斯,伊莎贝拉,爱丽丝,' +
    '莱昂,瑟琳娜,诺亚,埃琳娜,卡尔,薇拉'
  ).split(','),
);

export const STOPWORDS = new Set(
  (
    '我们,他们,她们,它们,自己,已经,没有,不是,什么,这样,那样,这个,那个,' +
    '知道,因为,所以,但是,如果,还是,可以,就是,出来,起来,下去,回去,过来,' +
    '进来,时候,现在,这里,那里,怎么,为什么,一个,一些,一点,一下,声音,眼睛,' +
    '看着,说道,问道,回答,点头,摇头,转身,然后,接着,忽然,突然,只是,只有,' +
    '不过,虽然,或者,而且,甚至,几乎,依然,终于,其实,确实,似乎,好像,仿佛,' +
    '或许,可能,应该,必须,需要,开始,结束,继续,决定,发现,觉得,感觉,认为,' +
    '明白,记住,时间,地方,世界,事情,问题,情况,东西,目光,脸色,表情'
  ).split(','),
);

export const COMPOUND_SURNAMES = '欧阳,司马,慕容,上官,南宫,诸葛,东方,独孤,皇甫,夏侯'.split(',');

export const AI_CLICHE_PATTERNS = [
  ['not-but', '不是……而是……', /不是[^。！？\n\u0000]{1,22}而是/g],
  ['rather-than', '与其说……不如说……', /与其说[^。！？\n\u0000]{1,22}不如说/g],
  ['mouth-curl', '嘴角勾起', /嘴角(?:微微)?勾起/g],
  ['mouth-up', '嘴角微微上扬', /嘴角(?:微微|缓缓)?上扬/g],
  ['air-freeze', '空气仿佛凝固', /空气(?:仿佛|好像|似乎)?凝固/g],
  ['time-freeze', '时间仿佛静止', /时间(?:仿佛|好像|似乎)?静止/g],
  ['pupil-shrink', '瞳孔骤缩', /瞳孔(?:骤缩|猛地一缩|微缩)/g],
  ['knuckle-white', '指节发白', /指节(?:微微)?(?:发白|泛白)/g],
  ['deep-breath', '深吸一口气', /深吸了?一口气/g],
  ['cold-gasp', '倒吸一口凉气', /倒吸了?一口凉气/g],
  ['fate-gear', '命运的齿轮', /命运的齿轮/g],
  ['cannot-help', '不由得', /不由得/g],
  ['surge-heart', '心中涌起一股', /心[中底里](?:涌起|升起|泛起)一股/g],
  ['indescribable', '难以言喻', /难以言喻/g],
  ['ultimately', '归根结底', /归根结底/g],
  ['finally-knew', '这一刻他终于明白', /这一刻[，,]?[他她我]终于明白/g],
  ['flash-in-eyes', '眼神中闪过一丝', /眼[神底眸](?:中|里)?闪过一丝/g],
  ['imperceptible', '不易察觉', /不易察觉/g],
  ['voice-hint', '声音里带着一丝', /声音(?:里|中)?带着一丝/g],
  ['brow-furrow', '眉头微蹙', /微微蹙眉|眉头微蹙/g],
  ['slowly-speak', '缓缓开口', /缓缓开口/g],
  ['unconsciously', '下意识地', /下意识地?/g],
  ['inexplicably', '莫名地', /莫名其妙地|莫名地/g],
  ['as-if-telling', '仿佛在诉说着', /仿佛在诉说着?/g],
  ['relief', '如释重负', /如释重负/g],
  ['heart-tight', '心脏猛地一缩', /心脏猛地一缩/g],
  ['mixed-feelings', '五味杂陈', /五味杂陈/g],
  ['tangled-thoughts', '千头万绪', /千头万绪/g],
  ['air-permeate', '空气中弥漫着', /空气中弥漫着/g],
  ['invisible-hand', '无形的手/网', /无形的(?:手|网|力量)/g],
].map(([id, label, re]) => ({ id, label, re }));

export const DEFAULT_L3_WEIGHTS = {
  hookAndPacing: 0.1,
  characterVoiceAndDepth: 0.15,
  proseCraftAndAntiSlop: 0.15,
  continuityAndCausality: 0.15,
  directiveIntegration: 0.15,
  emotionalAuthenticity: 0.1,
  trackSpecific1: 0.1,
  trackSpecific2: 0.1,
};

export const pad2 = (n) => String(n).padStart(2, '0');
export const round = (n, d = 4) => Number(n.toFixed(d));

export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function extractSurname(name) {
  const trimmed = String(name ?? '').trim();
  if (!trimmed) return '';
  if (/[·•]/.test(trimmed)) {
    const parts = trimmed.split(/[·•]+/).filter(Boolean);
    return parts[parts.length - 1].trim();
  }
  if (/^[A-Za-z]/.test(trimmed)) {
    const parts = trimmed.split(/\s+/).filter(Boolean);
    return parts[parts.length - 1].trim();
  }
  return COMPOUND_SURNAMES.find((cs) => trimmed.startsWith(cs)) || trimmed.slice(0, 1);
}

export function readJsonOptional(filePath, fallback = null) {
  if (!fs.existsSync(filePath)) return fallback;
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

export function readCharacters(groupDir) {
  const raw = readJsonOptional(path.join(groupDir, 'characters.json'), []);
  if (Array.isArray(raw)) return raw;
  return Array.isArray(raw?.characters) ? raw.characters : [];
}

export function sortGroupIds(ids) {
  return [...ids].sort((a, b) => {
    const ia = PREFERRED_GROUP_ORDER.indexOf(a);
    const ib = PREFERRED_GROUP_ORDER.indexOf(b);
    if (ia !== -1 || ib !== -1) return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
    return a.localeCompare(b);
  });
}

export function listCandidateGroups(runDir) {
  if (!fs.existsSync(runDir)) throw new Error(`Run directory not found: ${runDir}`);
  const ids = fs
    .readdirSync(runDir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && fs.existsSync(path.join(runDir, e.name, 'chapters')))
    .map((e) => e.name);
  return sortGroupIds(ids);
}

export function stripMarkdown(raw) {
  return raw
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n')
    .replace(/^---\n[\s\S]*?\n---\n?/, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/```[\s\S]*?```/g, '')
    .replace(/^#{1,6}\s+.*$/gm, '')
    .replace(/^\s*[-*_]{3,}\s*$/gm, '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .trim();
}
