import type { Issue } from './vendor/llmlint/src/types';

// ── 小说语境 L1 静态去八股精度校准器（零侵入 vendor/llmlint 外层适配） ──
//
// 仅在内存后处理阶段对少数由泛用/成人语料导入、在写实/军事/医疗散文中易产生
// 误杀的规则施加「语境豁免 + 局部/全章密度门槛」，不改动 vendored llmlint 任何字节。
// 真 AI 套话（如 `不易察觉地`、`微微`、短距高密 `一丝`、`并非…而是…` 等）100% 保留命中。

const CLAUSE_BOUNDARY_RE = /[。！？；\n]/;
const LAST_CLAUSE_BREAK_RE = /[。！？；\n][^。！？；\n]*$/;

// 暗红/紫黑/发紫 等颜色修饰在创伤、冻疮、血痂、锈迹、器物、环境光线等物理语境中属写实表达
const GROUNDED_COLOR_NOUN_RE =
  /冻疮|瘀|淤|血|痂|疤|伤|肿|斑|疮|疹|烫|烧|焦|灼|烂|溃|腐|毒|霉|脓|裂|青紫|乌青|锈|铁|铜|钢|锡|铅|漆|木|砖|墙|石|泥|土|灰|炭|煤|烟|火|烛|灯|云|霞|天|日|月|夜|雾|海|水|衣|袍|袖|甲|革|布|缎|纱|毯|帐|旗|印|蜡|封|墨|茶|酒|药|汁|果|花|叶|树|藤|矿|晶|管|绳|皮靴|手背|耳廓|左耳|右耳|指端|脚趾/;
const GROUNDED_BODY_COLOR_EXTREMITY_RE = /耳|指|手|脸|颊|唇|肤|皮|脚|趾|膝|肘|鼻/;
const GROUNDED_COLD_OR_TRAUMA_CUE_RE = /冻|冷|寒|雪|风|冰|伤|血|瘀|淤|肿|烂|烧|烫|磨|擦|撞|击/;

// `压实` 仅在抽象管理/调试腔语境下拦截，物理动作（手掌压实纸角、沙袋/泥土/积雪压实）放行
const JARGON_PRESS_SOLID_ABSTRACT_RE =
  /压实(?=.{0,2}(?:责任|指标|任务|要求|工作|方案|举措|措施|主体|口径|链条|底线|基础|闭环|管理|目标|机制|考核|风控|权责|进度|节点|数据|质量|标准|层级|环节|预算|风险|落地))/;
const JARGON_PRESS_SOLID_PREFIX_RE = /(?:进一步|继续|切实|全面|层层|逐级|真正|扎实)(?:压实)/;

// `脊椎/脊柱` 在解剖、医疗、伤情、导流接口、义体/护甲等语境下是标准术语
const ANATOMICAL_SPINE_CONTEXT_RE =
  /导流|接口|神经|骨裂|骨折|骨刺|骨膜|骨盆|锁骨|肋骨|肩胛|颅骨|骨密度|椎间|椎管|椎体|颈椎|胸椎|腰椎|尾椎|骶椎|脊髓|髓腔|髓液|损伤|错位|压迫|穿刺|麻醉|植入|义体|中枢|节段|手术|诊断|创口|伤口|弹片|贯穿|断裂|畸形|畸变|侧弯|生理|解剖|标本|切片|导管|排液|阀|槽|管|舱|护甲|甲胄|铠/;
const SPINE_CLICHE_CONTEXT_RE = /沿着脊[椎柱]|滑过脊[椎柱]|抚过脊[椎柱]|蹭过脊[椎柱]|酥麻/;

// `指节` 的真套话是「发白/泛白/发紧/咯吱」，具体物理敲击、弯曲、冻伤等写实动作放行
const FINGER_SEGMENT_CLICHE_RE =
  /发白|泛白|青白|惨白|发青|发紧|咯吱|作响|捏得|攥得|死握|紧握|骨节分明/;
const FINGER_SEGMENT_GROUNDED_RE =
  /曲起|屈起|轻敲|叩|敲|磕|抵|顶|刮|擦|按|压|探|钩|勾|划|弹|冻|裂|肿|磨|粗|茧|伤|血|瘀|淤|关节|第[一二三四五]/;

// `背脊` / `喉咙里` 的常见套话搭配保留单次命中，普通物理用法仅在高频重复时提示
const BACK_RIDGE_CLICHE_RE = /发凉|一凉|生寒|发寒|窜上/;
const THROAT_INSIDE_CLICHE_RE = /溢出一声|滚动|挤出.{0,6}(?:低哑|沙哑|嘶哑|闷哼)/;

// `一丝` 后接抽象情绪/气息/意味时单次也属套话；物理丝线/微风仅在密集复现时拦截
const ONE_SILK_CLICHE_RE =
  /一丝丝|一丝.{0,4}(?:笑意|冷意|寒意|暖意|凉意|怒意|杀意|恨意|歉意|倦意|睡意|痛意|涩意|苦涩|讥诮|嘲讽|玩味|不耐|烦躁|尴尬|无奈|欣慰|失望|惊慌|慌乱|恐惧|不安|疑惑|怀疑|警惕|松动|犹豫|迟疑|怜悯|同情|温柔|柔情|暧昧|危险|诡异|异样|怪异|违和|波动|涟漪|波澜|情绪|氛围|气息|意味|念头|可能|希望|绝望|期待|侥幸|庆幸|遗憾|愧疚|委屈|不甘|得意|炫耀|骄傲|傲慢|不屑|轻蔑|嫌恶|厌恶|嫉妒|羡慕|渴望|贪婪|欲望|情欲|动摇|动容|裂痕|破绽|喘息|生机|声息|疲惫|焦躁|冷笑|苦笑|嘲弄)/;

// 普通物理量词（一层/一缕/一点/一道/一声/一种）仅在空泛抽象搭配或密集重复时提示
const ORDINARY_MEASURE_CLICHE_RE =
  /[一某][层缕抹点道声种].{0,4}(?:薄红|阴霾|隔膜|疏离|意味|情绪|笑意|弧度|苦涩|冷意|暖意|幽香|暗香|微光|希望|绝望|杀机|杀意|威压|压迫|诡异|微妙|异样|酸楚|苍白|寒意|暖意|波澜)/;

// 普通高频程度副词仅在短距复现或全章高频时提示；核心 AI 副词（微微/死死/紧紧等）保持单次即报
const ORDINARY_DEGREE_ADVERBS = new Set(['完全', '彻底', '格外', '分外', '乃至', '全然', '轻微']);

const TIGHT_WINDOW_CHARS = 350;
const YI_SI_WINDOW_CHARS = 450;
const SOUND_ONCE_WINDOW_CHARS = 300;
const MIN_DOC_REPETITION = 3;

interface IndexedIssue {
  issue: Issue;
  offset: number;
  clauseBefore: string;
  clauseAfter: string;
}

function buildLineStartsUtf16(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) {
      starts.push(i + 1);
    }
  }
  return starts;
}

/** 将 1-based Unicode 码点行列转为 UTF-16 偏移（兼容 Emoji 代理对，零漂移）。 */
function codePointLineColToOffset(
  text: string,
  lineStarts: readonly number[],
  line: number,
  column: number,
): number {
  const lineIdx = Math.max(0, Math.min(line - 1, lineStarts.length - 1));
  let pos = lineStarts[lineIdx] ?? 0;
  let remaining = Math.max(0, column - 1);
  while (remaining > 0 && pos < text.length) {
    const cp = text.codePointAt(pos);
    if (cp === undefined || cp === 10) break;
    pos += cp > 0xffff ? 2 : 1;
    remaining -= 1;
  }
  return pos;
}

function extractClauseWindow(
  text: string,
  startOffset: number,
  matchLen: number,
  maxBefore: number,
  maxAfter: number,
): { clauseBefore: string; clauseAfter: string } {
  const beforeStart = Math.max(0, startOffset - maxBefore);
  const rawBefore = text.slice(beforeStart, startOffset);
  const lastBreak = rawBefore.search(LAST_CLAUSE_BREAK_RE);
  const clauseBefore = lastBreak >= 0 ? rawBefore.slice(lastBreak + 1) : rawBefore;

  const afterStart = startOffset + matchLen;
  const afterEnd = Math.min(text.length, afterStart + maxAfter);
  const rawAfter = text.slice(afterStart, afterEnd);
  const nextBreak = rawAfter.search(CLAUSE_BOUNDARY_RE);
  const clauseAfter = nextBreak >= 0 ? rawAfter.slice(0, nextBreak) : rawAfter;

  return { clauseBefore, clauseAfter };
}

function hasCloseNeighbor(
  offsets: readonly number[],
  target: number,
  windowChars: number,
): boolean {
  for (const pos of offsets) {
    if (pos !== target && Math.abs(pos - target) <= windowChars) {
      return true;
    }
  }
  return false;
}

function stripTrailingParticle(text: string): string {
  return text.replace(/[的地]$/, '');
}

function extractMeasureStem(match: string): string {
  return match.slice(0, 2);
}

/**
 * 对静态扫描产出的 `Issue[]` 执行小说语境精度校准。
 * 纯同步纯函数，不修改输入数组，不改动 `vendor/llmlint/`。
 */
export function filterFictionPrecisionIssues(issues: readonly Issue[], text: string): Issue[] {
  if (issues.length === 0 || text.length === 0) return [...issues];

  const lineStarts = buildLineStartsUtf16(text);
  const indexed: IndexedIssue[] = issues.map((issue) => {
    const offset = codePointLineColToOffset(text, lineStarts, issue.line, issue.column);
    const { clauseBefore, clauseAfter } = extractClauseWindow(
      text,
      offset,
      issue.match.length,
      14,
      16,
    );
    return { issue, offset, clauseBefore, clauseAfter };
  });

  // 预收集需要做密度/短距复现判定的偏移表
  const measureOffsets = new Map<string, number[]>();
  const degreeOffsets = new Map<string, number[]>();
  const bodyRuleOffsets = new Map<string, number[]>();
  const soundOnceRuleOffsets = new Map<string, number[]>();
  const soundOnceDistinctOffsets = new Set<number>();

  for (const entry of indexed) {
    const ruleId = entry.issue.rule.id;
    const match = entry.issue.match;
    if (ruleId === 'cn.modifier.measure.specific-measure-word') {
      const stem = match.startsWith('一丝') ? '一丝' : extractMeasureStem(match);
      const list = measureOffsets.get(stem) ?? [];
      list.push(entry.offset);
      measureOffsets.set(stem, list);
    } else if (ruleId === 'cn.modifier.stacked-degree-adverbs') {
      const stem = stripTrailingParticle(match);
      const list = degreeOffsets.get(stem) ?? [];
      list.push(entry.offset);
      degreeOffsets.set(stem, list);
    } else if (
      ruleId === 'cn.vocabulary.body.spine-column' ||
      ruleId === 'cn.vocabulary.body.finger-segment' ||
      ruleId === 'cn.vocabulary.body.back-ridge' ||
      ruleId === 'cn.vocabulary.body.throat-inside'
    ) {
      const list = bodyRuleOffsets.get(ruleId) ?? [];
      list.push(entry.offset);
      bodyRuleOffsets.set(ruleId, list);
    } else if (ruleId.startsWith('cn.sound.once.')) {
      const list = soundOnceRuleOffsets.get(ruleId) ?? [];
      list.push(entry.offset);
      soundOnceRuleOffsets.set(ruleId, list);
      soundOnceDistinctOffsets.add(entry.offset + match.length);
    }
  }

  const out: Issue[] = [];
  for (const entry of indexed) {
    const { issue, offset, clauseBefore, clauseAfter } = entry;
    const ruleId = issue.rule.id;
    const localWindow = `${clauseBefore}${issue.match}${clauseAfter}`;

    if (ruleId === 'cn.color-description.purple-dark-color-modifier') {
      const hasGroundedNoun = GROUNDED_COLOR_NOUN_RE.test(localWindow);
      const hasBodyColdTrauma =
        GROUNDED_BODY_COLOR_EXTREMITY_RE.test(localWindow) &&
        GROUNDED_COLD_OR_TRAUMA_CUE_RE.test(localWindow);
      if (hasGroundedNoun || hasBodyColdTrauma) continue;
      out.push(issue);
      continue;
    }

    if (ruleId === 'jargon-engineer-debug' && issue.match === '压实') {
      const isAbstract =
        JARGON_PRESS_SOLID_ABSTRACT_RE.test(`${issue.match}${clauseAfter}`) ||
        JARGON_PRESS_SOLID_PREFIX_RE.test(`${clauseBefore}${issue.match}`);
      if (!isAbstract) continue;
      out.push(issue);
      continue;
    }

    if (ruleId === 'cn.vocabulary.body.spine-column') {
      if (ANATOMICAL_SPINE_CONTEXT_RE.test(localWindow)) continue;
      if (SPINE_CLICHE_CONTEXT_RE.test(localWindow)) {
        out.push(issue);
        continue;
      }
      const offsets = bodyRuleOffsets.get(ruleId) ?? [];
      if (
        offsets.length >= MIN_DOC_REPETITION ||
        hasCloseNeighbor(offsets, offset, TIGHT_WINDOW_CHARS)
      ) {
        out.push(issue);
      }
      continue;
    }

    if (ruleId === 'cn.vocabulary.body.finger-segment') {
      if (FINGER_SEGMENT_CLICHE_RE.test(localWindow)) {
        out.push(issue);
        continue;
      }
      if (FINGER_SEGMENT_GROUNDED_RE.test(localWindow)) continue;
      const offsets = bodyRuleOffsets.get(ruleId) ?? [];
      if (
        offsets.length >= MIN_DOC_REPETITION ||
        hasCloseNeighbor(offsets, offset, TIGHT_WINDOW_CHARS)
      ) {
        out.push(issue);
      }
      continue;
    }

    if (ruleId === 'cn.vocabulary.body.back-ridge') {
      if (BACK_RIDGE_CLICHE_RE.test(localWindow)) {
        out.push(issue);
        continue;
      }
      const offsets = bodyRuleOffsets.get(ruleId) ?? [];
      if (
        offsets.length >= MIN_DOC_REPETITION ||
        hasCloseNeighbor(offsets, offset, TIGHT_WINDOW_CHARS)
      ) {
        out.push(issue);
      }
      continue;
    }

    if (ruleId === 'cn.vocabulary.body.throat-inside') {
      if (THROAT_INSIDE_CLICHE_RE.test(localWindow)) {
        out.push(issue);
        continue;
      }
      const offsets = bodyRuleOffsets.get(ruleId) ?? [];
      if (
        offsets.length >= MIN_DOC_REPETITION ||
        hasCloseNeighbor(offsets, offset, TIGHT_WINDOW_CHARS)
      ) {
        out.push(issue);
      }
      continue;
    }

    if (ruleId.startsWith('cn.sound.once.')) {
      const ruleOffsets = soundOnceRuleOffsets.get(ruleId) ?? [];
      if (
        soundOnceDistinctOffsets.size >= MIN_DOC_REPETITION ||
        ruleOffsets.length >= MIN_DOC_REPETITION ||
        hasCloseNeighbor(ruleOffsets, offset, SOUND_ONCE_WINDOW_CHARS)
      ) {
        out.push(issue);
      }
      continue;
    }

    if (ruleId === 'cn.modifier.measure.specific-measure-word') {
      const isYiSi = issue.match.startsWith('一丝');
      if (isYiSi) {
        const offsets = measureOffsets.get('一丝') ?? [];
        if (
          ONE_SILK_CLICHE_RE.test(`${issue.match}${clauseAfter}`) ||
          offsets.length >= MIN_DOC_REPETITION ||
          hasCloseNeighbor(offsets, offset, YI_SI_WINDOW_CHARS)
        ) {
          out.push(issue);
        }
        continue;
      }
      if (issue.match === '几分') {
        out.push(issue);
        continue;
      }
      const stem = extractMeasureStem(issue.match);
      const offsets = measureOffsets.get(stem) ?? [];
      if (
        ORDINARY_MEASURE_CLICHE_RE.test(`${issue.match}${clauseAfter}`) ||
        offsets.length >= MIN_DOC_REPETITION ||
        hasCloseNeighbor(offsets, offset, TIGHT_WINDOW_CHARS)
      ) {
        out.push(issue);
      }
      continue;
    }

    if (ruleId === 'cn.modifier.stacked-degree-adverbs') {
      const stem = stripTrailingParticle(issue.match);
      if (!ORDINARY_DEGREE_ADVERBS.has(stem)) {
        out.push(issue);
        continue;
      }
      const offsets = degreeOffsets.get(stem) ?? [];
      if (
        offsets.length >= MIN_DOC_REPETITION ||
        hasCloseNeighbor(offsets, offset, TIGHT_WINDOW_CHARS)
      ) {
        out.push(issue);
      }
      continue;
    }

    out.push(issue);
  }

  return out;
}
