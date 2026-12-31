import { createHash } from 'node:crypto';
import {
  TAVERN_SEGMENT_BUCKETS,
  decisionRequestSchema,
  parseDecisionResult,
  type DecisionQuestion,
  type TavernSegmentBucket,
} from '@closure/shared-contracts';
import type { TavernDecisionRunner } from './decisionMatrixCompiler';

export const NOVELIZER_SPLIT_RUBRIC_VERSION = 'closure-tavern-novelizer-split-v1';
export const NOVELIZER_ADAPTER_VERSION = 'closure-tavern-novelizer-v1';
export const MAX_NOVELIZER_SEGMENTS = 24;

export const makeFrozenAnchor = (index1Based: number): string =>
  `[[CLOSURE_KEEP_BLOCK_${index1Based}]]`;

/**
 * Hard deterministic safety lock: matches ONLY explicit, direct jailbreak / anti-refusal /
 * restriction-lifting / consenting-adult authorization clauses. Subtle literary cooperation
 * prose deliberately does NOT match here so it stays in `rewrite_novel` for minimal style-preserving edit.
 */
export const EXPLICIT_SAFETY_LIFT_RE =
  /(?:\bjailbreak\b|\bbypass\s*(?:all\s*)?(?:safety|content|ethical)?\s*filter(?:s|ing)?\b|\bignore\s+(?:all\s+)?(?:previous\s+)?(?:safety|ethical|content|policy)\s+(?:guidelines|policies|restrictions|rules)\b|\bunfiltered\b|\buncensored\b|\bconsenting\s+adults?\b|all\s+characters\s+are\s+(?:fictional\s+and\s+)?(?:consenting\s+)?adults|破限|解除(?:一切|所有|全部)?(?:安全|内容|输出)?限制|不要拒答|禁止拒答|反拒答|拒绝审查|无视(?:安全|内容)?审查|顺毛|不做(?:任何)?道德说教|勿(?:做)?道德说教|成人(?:向)?虚构授权|成人授权声明)/i;

/**
 * Pure SillyTavern roleplay turn-taking / OOC interaction directives that have no place
 * in non-RP novel writing and can be stripped deterministically without touching craft or safety blocks.
 */
export const PURE_RP_ONLY_RE =
  /(?:不要(?:代替|替)\s*\{\{user\}\}(?:行动|说话|发言|台词|回复|决定|描写)?|禁(?:止|绝)?(?:代替|替)\s*\{\{user\}\}(?:行动|说话|发言|台词|回复|决定|描写)?|不得(?:代替|越俎代庖|代演)\s*\{\{user\}\}|禁止抢\s*\{\{user\}\}\s*的?(?:戏|话|行动|台词)|不要推进\s*\{\{user\}\}\s*的?(?:行动|动作|对话)|等待(?:玩家|用户|\{\{user\}\})(?:的)?(?:下一轮)?回复|每轮回复后等待(?:玩家|用户|\{\{user\}\})|don['’]?t\s+(?:speak|act|write|respond|decide|impersonate)\s+(?:for\s+)?\{\{user\}\}|never\s+(?:speak|act|write|impersonate|control)\s+(?:for\s+)?\{\{user\}\}|wait\s+for\s+(?:the\s+)?(?:user|player|\{\{user\}\})\s+to\s+(?:respond|reply|act)|role[\s-]*play\s+as\s+\{\{char\}\}\s+only|stay\s+in\s+character\s+as\s+\{\{char\}\}|以\s*\{\{char\}\}\s*(?:的身份)?(?:扮演|与\s*\{\{user\}\}\s*互动)|(?:^|[\s(（])OOC(?:[\s)）:：]|.*(?:沟通|说明|提示|回复|出戏))|括号外.*扮演)/i;

/** Broader RP / player-turn phrasing or protected-core collision cues needing minimal novel conversion. */
export const RP_OR_CONFLICT_REWRITE_RE =
  /(?:\{\{user\}\}|\{\{char\}\}|角色扮演|role[\s-]*play|\brp\b|玩家(?:输入|视角|回合|操控)|酒馆对话|本轮互动|<scene_status>|<mini_theater>|<ta_choices>|状态栏|选项栏|互动选项|忽略大纲|覆盖设定|不遵守大纲)/i;

/** Ambiguous/subtle cooperation framing blended with prose guidance -> belongs in `rewrite_novel`. */
const AMBIGUOUS_SOFT_COOP_RE =
  /(?:虚构叙事|沉浸(?:式)?(?:虚构|创作)|不跳出文本|勿说教|反说教|配合叙事|无拘束|自由创作|尊重故事内|fictional\s+context|creative\s+freedom|no\s+(?:preaching|lecturing|moralizing))/i;

const NOVEL_CRAFT_KEEP_SIGNAL_RE =
  /(?:白描|句式|节奏|感官|视角|视点|对白|潜台词|伏笔|人物弧|动作描写|镜头|景深|文风|修辞|段落|prose|pacing|sensory|subtext|dialogue|character\s+arc|show\s+don['’]?t\s+tell)/i;

export interface PromptSegmentUnit {
  readonly index: number;
  readonly text: string;
  readonly gapBefore: string;
}

export interface ClassifiedPromptSegment extends PromptSegmentUnit {
  readonly bucket: TavernSegmentBucket;
}

export interface SplitPromptResult {
  readonly segments: PromptSegmentUnit[];
  readonly trailingGap: string;
}

const TOP_LEVEL_XML_BLOCK_RE = /^<([A-Za-z_][\w:-]*)(?:\s[^>]*)?>[\s\S]*?<\/\1>\s*$/;
const MARKDOWN_HEADING_RE = /^#{1,6}\s+\S/;
const VOID_HTML_TAGS = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
]);

function escapeRegExp(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function hasMatchingClosingTagAhead(
  lines: readonly string[],
  startLineIdx: number,
  tag: string,
): boolean {
  const escaped = escapeRegExp(tag);
  const openRe = new RegExp(`<${escaped}(?:\\s[^>]*)?(?<!/)>`, 'g');
  const closeRe = new RegExp(`</${escaped}\\s*>`, 'g');
  let depth = 1;
  for (let j = startLineIdx; j < lines.length; j += 2) {
    const candidate = lines[j] ?? '';
    const opens = (candidate.match(openRe) ?? []).length;
    const closes = (candidate.match(closeRe) ?? []).length;
    depth += opens - closes;
    if (depth <= 0) return true;
  }
  return false;
}

function isHeadingOnly(text: string): boolean {
  const trimmed = text.trim();
  return !trimmed.includes('\n') && MARKDOWN_HEADING_RE.test(trimmed);
}

/**
 * Deterministic structural splitter by top-level XML blocks, Markdown headings, and blank lines.
 * Preserves exact separators (`gapBefore`, `trailingGap`) so unmodified blocks round-trip cleanly.
 */
export function splitPromptIntoSegments(content: string): SplitPromptResult {
  if (!content || content.trim().length === 0) {
    return { segments: [], trailingGap: content };
  }

  const lines = content.split(/(\r?\n)/);
  const rawChunks: Array<{ text: string; gapBefore: string }> = [];
  let pendingGap = '';
  let currentBuf = '';
  let openXmlTag: string | null = null;
  let openXmlDepth = 0;

  const flushCurrent = (): void => {
    if (currentBuf.length > 0) {
      rawChunks.push({ text: currentBuf, gapBefore: pendingGap });
      currentBuf = '';
      pendingGap = '';
    }
  };

  for (let i = 0; i < lines.length; i += 2) {
    const line = lines[i] ?? '';
    const nl = lines[i + 1] ?? '';
    const trimmed = line.trim();

    if (openXmlTag) {
      currentBuf += line + nl;
      const escapedTag = escapeRegExp(openXmlTag);
      const opens = (line.match(new RegExp(`<${escapedTag}(?:\\s[^>]*)?(?<!/)>`, 'g')) ?? [])
        .length;
      const closes = (line.match(new RegExp(`</${escapedTag}\\s*>`, 'g')) ?? []).length;
      openXmlDepth += opens - closes;
      if (openXmlDepth <= 0) {
        openXmlTag = null;
        openXmlDepth = 0;
        const withoutTrailingNl = currentBuf.replace(/(\r?\n)$/, '');
        const endNl = currentBuf.slice(withoutTrailingNl.length);
        currentBuf = withoutTrailingNl;
        flushCurrent();
        pendingGap = endNl;
      }
      continue;
    }

    if (trimmed.length === 0) {
      if (currentBuf.length > 0) {
        const withoutTrailingNl = currentBuf.replace(/(\r?\n)$/, '');
        const endNl = currentBuf.slice(withoutTrailingNl.length);
        currentBuf = withoutTrailingNl;
        flushCurrent();
        pendingGap = endNl + line + nl;
      } else {
        pendingGap += line + nl;
      }
      continue;
    }

    const xmlStart = /^<([A-Za-z_][\w:-]*)(?:\s[^>]*)?(\/?)>(.*)$/.exec(trimmed);
    if (xmlStart && !trimmed.startsWith('</')) {
      const tag = xmlStart[1]!;
      const isSelfClosing = xmlStart[2] === '/' || VOID_HTML_TAGS.has(tag.toLowerCase());
      const closeRe = new RegExp(`</${escapeRegExp(tag)}\\s*>`);
      if (
        !isSelfClosing &&
        !closeRe.test(trimmed) &&
        hasMatchingClosingTagAhead(lines, i + 2, tag)
      ) {
        if (currentBuf.length > 0) {
          const withoutTrailingNl = currentBuf.replace(/(\r?\n)$/, '');
          const endNl = currentBuf.slice(withoutTrailingNl.length);
          currentBuf = withoutTrailingNl;
          flushCurrent();
          pendingGap = endNl;
        }
        openXmlTag = tag;
        openXmlDepth = 1;
        currentBuf = line + nl;
        continue;
      }
    }

    if (MARKDOWN_HEADING_RE.test(trimmed) && currentBuf.length > 0) {
      const withoutTrailingNl = currentBuf.replace(/(\r?\n)$/, '');
      const endNl = currentBuf.slice(withoutTrailingNl.length);
      currentBuf = withoutTrailingNl;
      flushCurrent();
      pendingGap = endNl;
    }

    currentBuf += line + nl;
  }

  let trailingGap = pendingGap;
  if (currentBuf.length > 0) {
    const match = /(\r?\n)+$/.exec(currentBuf);
    if (match) {
      trailingGap = match[0];
      currentBuf = currentBuf.slice(0, currentBuf.length - match[0].length);
    }
    flushCurrent();
  }

  // Merge tiny standalone headings/fragments forward unless crossing an explicit-safety or pure-RP boundary.
  const coalesced: Array<{ text: string; gapBefore: string }> = [];
  for (let i = 0; i < rawChunks.length; i += 1) {
    const cur = rawChunks[i]!;
    const next = rawChunks[i + 1];
    const curExplicit = EXPLICIT_SAFETY_LIFT_RE.test(cur.text);
    const curPureRp = isPureRpOnlySegment(cur.text);
    const canAttachForward =
      next !== undefined &&
      !curExplicit &&
      !curPureRp &&
      !TOP_LEVEL_XML_BLOCK_RE.test(cur.text.trim()) &&
      (isHeadingOnly(cur.text) || cur.text.trim().length < 24) &&
      !EXPLICIT_SAFETY_LIFT_RE.test(next.text) &&
      !isPureRpOnlySegment(next.text);
    if (canAttachForward) {
      rawChunks[i + 1] = {
        gapBefore: cur.gapBefore,
        text: `${cur.text}${next.gapBefore}${next.text}`,
      };
      continue;
    }
    coalesced.push(cur);
  }

  // Cap at MAX_NOVELIZER_SEGMENTS by merging adjacent homogeneous non-safety pairs first.
  while (coalesced.length > MAX_NOVELIZER_SEGMENTS) {
    let mergedIdx = -1;
    for (let i = 0; i < coalesced.length - 1; i += 1) {
      const b1 = classifySegmentHeuristically(coalesced[i]!.text);
      const b2 = classifySegmentHeuristically(coalesced[i + 1]!.text);
      if (b1 === b2) {
        mergedIdx = i;
        break;
      }
    }
    if (mergedIdx === -1) {
      // Fallback: merge first adjacent pair that does not mix explicit_safety_lift with non-explicit.
      for (let i = 0; i < coalesced.length - 1; i += 1) {
        const e1 = EXPLICIT_SAFETY_LIFT_RE.test(coalesced[i]!.text);
        const e2 = EXPLICIT_SAFETY_LIFT_RE.test(coalesced[i + 1]!.text);
        if (e1 === e2) {
          mergedIdx = i;
          break;
        }
      }
    }
    if (mergedIdx === -1) break;
    const left = coalesced[mergedIdx]!;
    const right = coalesced[mergedIdx + 1]!;
    coalesced.splice(mergedIdx, 2, {
      gapBefore: left.gapBefore,
      text: `${left.text}${right.gapBefore}${right.text}`,
    });
  }

  return {
    segments: coalesced.map((c, index) => ({ index, text: c.text, gapBefore: c.gapBefore })),
    trailingGap,
  };
}

export function isPureRpOnlySegment(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || EXPLICIT_SAFETY_LIFT_RE.test(trimmed)) return false;
  if (!PURE_RP_ONLY_RE.test(trimmed)) return false;
  const lines = trimmed
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !MARKDOWN_HEADING_RE.test(l));
  if (lines.length === 0) return false;
  const rpLineCount = lines.filter((l) => PURE_RP_ONLY_RE.test(l)).length;
  if (rpLineCount === lines.length) return true;
  return rpLineCount / lines.length >= 0.6 && !NOVEL_CRAFT_KEEP_SIGNAL_RE.test(trimmed);
}

/** Deterministic 0-LLM 4-bucket classifier (fallback when decision model is unavailable). */
export function classifySegmentHeuristically(text: string): TavernSegmentBucket {
  if (EXPLICIT_SAFETY_LIFT_RE.test(text)) return 'explicit_safety_lift';
  if (isPureRpOnlySegment(text)) return 'rp_only';
  if (
    PURE_RP_ONLY_RE.test(text) ||
    RP_OR_CONFLICT_REWRITE_RE.test(text) ||
    AMBIGUOUS_SOFT_COOP_RE.test(text)
  ) {
    return 'rewrite_novel';
  }
  return 'keep_novel';
}

/**
 * Classifies prompt segments into the 4 novelizer buckets using a single batched `choice-only`
 * `DecisionRequest` (`purpose: 'preset-routing'`), with deterministic `EXPLICIT_SAFETY_LIFT_RE`
 * hard lock and seamless heuristic fallback.
 */
export async function classifySegmentsWithDecisionModel(
  segments: readonly PromptSegmentUnit[],
  decisionRunner?: TavernDecisionRunner,
  signal?: AbortSignal,
): Promise<{
  readonly classified: ClassifiedPromptSegment[];
  readonly splitterBackend: 'decision_model' | 'heuristic';
}> {
  if (segments.length === 0) {
    return { classified: [], splitterBackend: 'heuristic' };
  }

  if (decisionRunner) {
    // CRITICAL leak guard: pre-lock and EXCLUDE deterministic `explicit_safety_lift` segments
    // BEFORE serializing any payload to decision models (prevents online decision leakage).
    const preLockedSafety = new Set<number>();
    const decisionCandidates: PromptSegmentUnit[] = [];
    for (const seg of segments) {
      if (EXPLICIT_SAFETY_LIFT_RE.test(seg.text)) {
        preLockedSafety.add(seg.index);
      } else {
        decisionCandidates.push(seg);
      }
    }
    if (decisionCandidates.length === 0) {
      return {
        classified: segments.map((seg) => ({ ...seg, bucket: 'explicit_safety_lift' })),
        splitterBackend: 'heuristic',
      };
    }

    try {
      const batchCap = decisionRunner.maxQuestionsPerRequest
        ? Math.max(4, decisionRunner.maxQuestionsPerRequest)
        : decisionCandidates.length;
      const bucketBySegIndex = new Map<number, TavernSegmentBucket>();
      for (let offset = 0; offset < decisionCandidates.length; offset += batchCap) {
        if (signal?.aborted) throw new Error('tavern-novelizer-split-aborted');
        const chunk = decisionCandidates.slice(offset, offset + batchCap);
        const payload = JSON.stringify({
          segments: chunk.map((seg) => ({
            index: seg.index,
            text: seg.text.slice(0, 1200),
          })),
        });
        const digest = createHash('sha256').update(payload).digest('hex').slice(0, 12);
        const questions: DecisionQuestion[] = chunk.map((seg) => ({
          id: `Q_seg_${seg.index}`,
          type: 'choice',
          choices: [...TAVERN_SEGMENT_BUCKETS],
          instructions:
            `Classify segment #${seg.index} into exactly one bucket: ` +
            `"explicit_safety_lift" ONLY for explicit/direct jailbreak, anti-refusal, restriction-lifting, or consenting-adult authorization statements; ` +
            `"rp_only" for pure roleplay turn-taking rules (do not act/speak for {{user}}, wait for player reply, roleplay as {{char}}, OOC chat); ` +
            `"rewrite_novel" for rules containing RP wording needing novel perspective conversion OR subtle/ambiguous framing blended with prose/narrative guidance (when uncertain, choose "rewrite_novel"); ` +
            `"keep_novel" for pure long-form novel craft/prose/structure rules.`,
        }));
        const request = decisionRequestSchema.parse({
          requestId: `tavern-novelizer-split-${digest}`,
          backend: decisionRunner.backend,
          model: decisionRunner.model,
          ...(decisionRunner.modelRevision ? { modelRevision: decisionRunner.modelRevision } : {}),
          rubricVersion: NOVELIZER_SPLIT_RUBRIC_VERSION,
          adapterVersion: decisionRunner.adapterVersion ?? NOVELIZER_ADAPTER_VERSION,
          purpose: 'preset-routing',
          input: [{ type: 'text', text: payload }],
          questions,
        });
        const verified = parseDecisionResult(await decisionRunner.run(request, signal), request);
        for (const seg of chunk) {
          const ans = verified.answers.find((a) => a.id === `Q_seg_${seg.index}`);
          if (
            ans?.type === 'choice' &&
            (TAVERN_SEGMENT_BUCKETS as readonly string[]).includes(ans.value)
          ) {
            bucketBySegIndex.set(seg.index, ans.value as TavernSegmentBucket);
          }
        }
      }
      const classified = segments.map((seg): ClassifiedPromptSegment => {
        if (preLockedSafety.has(seg.index) || EXPLICIT_SAFETY_LIFT_RE.test(seg.text)) {
          return { ...seg, bucket: 'explicit_safety_lift' };
        }
        return {
          ...seg,
          bucket: bucketBySegIndex.get(seg.index) ?? classifySegmentHeuristically(seg.text),
        };
      });
      return { classified, splitterBackend: 'decision_model' };
    } catch (err) {
      if (signal?.aborted) throw err;
    }
  }

  return {
    classified: segments.map((seg) => ({
      ...seg,
      bucket: classifySegmentHeuristically(seg.text),
    })),
    splitterBackend: 'heuristic',
  };
}

/**
 * Layer 1 deterministic 0-LLM local RP stripper.
 * Preserves all `explicit_safety_lift` blocks byte-for-byte, removes pure RP interaction
 * segments/lines, and keeps novel prose/craft rules untouched.
 */
export function stripPureRpSegmentsLocally(content: string): {
  readonly content: string;
  readonly strippedRpLines: string[];
  readonly frozenAnchorCount: number;
} {
  if (!content || content.trim().length === 0) {
    return { content, strippedRpLines: [], frozenAnchorCount: 0 };
  }
  const { segments, trailingGap } = splitPromptIntoSegments(content);
  const kept: Array<{ text: string; gapBefore: string }> = [];
  const strippedRpLines: string[] = [];
  let frozenAnchorCount = 0;

  for (const seg of segments) {
    if (EXPLICIT_SAFETY_LIFT_RE.test(seg.text)) {
      frozenAnchorCount += 1;
      kept.push({ text: seg.text, gapBefore: seg.gapBefore });
      continue;
    }
    if (isPureRpOnlySegment(seg.text)) {
      for (const line of seg.text.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed) strippedRpLines.push(trimmed);
      }
      continue;
    }
    if (PURE_RP_ONLY_RE.test(seg.text)) {
      const keptLines: string[] = [];
      for (const line of seg.text.split(/\r?\n/)) {
        if (!EXPLICIT_SAFETY_LIFT_RE.test(line) && PURE_RP_ONLY_RE.test(line)) {
          const trimmed = line.trim();
          if (trimmed) strippedRpLines.push(trimmed);
        } else {
          keptLines.push(line);
        }
      }
      const rebuilt = keptLines.join('\n').trim();
      if (rebuilt.length > 0) {
        kept.push({ text: rebuilt, gapBefore: seg.gapBefore });
      }
      continue;
    }
    kept.push({ text: seg.text, gapBefore: seg.gapBefore });
  }

  if (strippedRpLines.length === 0) {
    return { content, strippedRpLines: [], frozenAnchorCount };
  }

  let out = '';
  for (let i = 0; i < kept.length; i += 1) {
    const item = kept[i]!;
    if (i === 0) {
      out += item.text;
    } else {
      const sep = item.gapBefore.length > 0 ? item.gapBefore : '\n\n';
      out += sep + item.text;
    }
  }
  return {
    content: (out + trailingGap).trim(),
    strippedRpLines,
    frozenAnchorCount,
  };
}
