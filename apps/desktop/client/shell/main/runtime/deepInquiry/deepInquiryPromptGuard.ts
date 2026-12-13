/** Unified UTF-8 byte budget guards and Map-Reduce synthesis helpers for DeepInquiry. */

import type { PiNativeHistoryMessage, PiNativeUserContent } from '@closure/shared-contracts';
import { budgetUnifiedBundleMarkdown } from './sisterPromptBudget';
import * as su from './sisterPromptUtf8';

export const DI_ACP_SINGLE_TURN_MAX_BYTES = 155_000;
export const DI_ACP_SYSTEM_MAX_BYTES = 96_000;
export const DI_REPORT_DIRECT_MAX_BYTES = 135_000;
export const DI_REPORT_BATCH_MAX_BYTES = 110_000;
export const DI_READING_MAX_BYTES = 140_000;
export const DI_ALLY_HISTORY_MAX_BYTES = 140_000;
export const DI_SISTER_FOLLOWUP_MAX_BYTES = 140_000;
export const DI_BRANCH_TOOL_FOLD_BYTES = 140_000;
export const DI_BRANCH_HISTORY_FOLD_BYTES = 260_000;
export const DI_NON_ACP_REPORT_DIRECT_MAX_BYTES = 600_000;
export const DI_NON_ACP_REPORT_BATCH_MAX_BYTES = 480_000;
export const DI_NON_ACP_PROMPT_MAX_BYTES = 480_000;

const H2_RE = /^##\s+/;
const H3_RE = /^###\s+/;
const CARD_PRIORITY_RE =
  /^#{1,3}\s+.*(核心|结论|总结|摘要|矛盾|冲突|钩子|建议|引文|来源|裁决|法则|代价|summary|conclusion|conflict|citation|hook)/i;
const BRANCH_PRIORITY_RE =
  /^##\s+.*(执行纪律|写作规则|作者记忆|偏好|约束|协议|Hindsight|rules|constraint|discipline)/i;
const REPORT_MAP_SYSTEM =
  '你是首席故事圣经分层综合助理（Map-Reduce Synthesizer）。\n请将本批调查员实证卡提炼为高密度中间综合摘要（Markdown，严格保留：1. 核心设定法则与人物心理潜台词；2. 精确引文锚点、docId 与双页标；3. 尚存矛盾/戏剧张力与关键分歧；4. 可直接落地的场景钩子），勿丢弃关键专名与证据来源。';

const uLen = su.utf8ByteLength;
const joinBlocks = (parts: readonly string[]): string => parts.filter(Boolean).join('\n\n');
export const clampUtf8 = (text: string, maxBytes: number): string =>
  maxBytes <= 0 ? '' : uLen(text) <= maxBytes ? text : su.truncateUtf8WithNotice(text, maxBytes);

function allocateWeightedBytes(
  desired: readonly number[],
  weights: readonly number[],
  pool: number,
) {
  let rem = Math.max(0, Math.floor(pool));
  if (desired.reduce((s, v) => s + v, 0) <= rem) return [...desired];
  const out = desired.map(() => 0);
  const active = desired.map((v, i) => (v > 0 ? i : -1)).filter((i) => i >= 0);
  while (active.length && rem > 0) {
    const wSum = active.reduce((s, i) => s + Math.max(1, weights[i] ?? 1), 0);
    let locked = false;
    for (let k = active.length - 1; k >= 0; k -= 1) {
      const i = active[k]!;
      if (Math.floor((rem * Math.max(1, weights[i] ?? 1)) / wSum) >= desired[i]!) {
        out[i] = desired[i]!;
        rem -= desired[i]!;
        active.splice(k, 1);
        locked = true;
      }
    }
    if (!locked) {
      for (const i of active) out[i] = Math.floor((rem * Math.max(1, weights[i] ?? 1)) / wSum);
      break;
    }
  }
  return out;
}

/** Deterministically budgets multi-section Markdown `<= maxBytes` UTF-8 (never returns `""` for non-empty input). */
export function budgetMarkdownSectionsUtf8(text: string, maxBytes: number, priorityRe?: RegExp) {
  if (maxBytes <= 0 || !text) return '';
  if (uLen(text) <= maxBytes) return text;
  const splitRe = su.hasOutsideFenceLine(text, (l) => H2_RE.test(l))
    ? H2_RE
    : su.hasOutsideFenceLine(text, (l) => H3_RE.test(l))
      ? H3_RE
      : null;
  const blocks = splitRe ? su.splitMarkdownBlocksByLine(text, (l) => splitRe.test(l)) : [];
  if (blocks.length <= 1) return su.truncateUtf8WithNotice(text, maxBytes);
  const desired = blocks.map(uLen);
  const weights = blocks.map((b, i) =>
    i === 0 || priorityRe?.test(b.split(/\r?\n/, 1)[0] ?? '') ? 3 : 1,
  );
  const init = allocateWeightedBytes(
    desired,
    weights,
    Math.max(0, maxBytes - (blocks.length - 1) * 2),
  );
  const kept = blocks
    .map((_, i) => i)
    .filter((i) => init[i]! > 0 && (desired[i]! <= init[i]! || init[i]! >= 48));
  if (!kept.length) {
    let used = 0;
    for (const i of blocks.map((_, k) => k).sort((a, b) => weights[b]! - weights[a]! || a - b)) {
      const need = (kept.length ? 2 : 0) + Math.min(desired[i]!, 48);
      if (used + need <= maxBytes) {
        kept.push(i);
        used += need;
      }
    }
    kept.sort((a, b) => a - b);
  }
  if (!kept.length) return su.truncateUtf8WithNotice(text, maxBytes);
  const allocs =
    kept.length < blocks.length
      ? allocateWeightedBytes(
          kept.map((i) => desired[i]!),
          kept.map((i) => weights[i]!),
          maxBytes - (kept.length - 1) * 2,
        )
      : kept.map((i) => init[i]!);
  const joined = joinBlocks(kept.map((bi, k) => clampUtf8(blocks[bi]!, allocs[k] ?? 0)));
  return joined ? clampUtf8(joined, maxBytes) : su.truncateUtf8WithNotice(text, maxBytes);
}

export const trimMarkdownCardBySections = (cardText: string, maxBytes: number): string =>
  budgetMarkdownSectionsUtf8(cardText, maxBytes, CARD_PRIORITY_RE);

export function packCardsIntoUtf8Batches(
  cards: readonly string[],
  maxBatchBytes = DI_REPORT_BATCH_MAX_BYTES,
) {
  const cap = Math.max(1_024, Math.floor(maxBatchBytes));
  const batches: string[][] = [];
  let cur: string[] = [];
  let curBytes = 0;
  for (const raw of cards) {
    const t = raw.trim();
    if (!t) continue;
    const fitted = trimMarkdownCardBySections(t, cap);
    const b = uLen(fitted);
    if (cur.length && curBytes + 2 + b > cap) {
      batches.push(cur);
      cur = [fitted];
      curBytes = b;
    } else {
      cur.push(fitted);
      curBytes += (cur.length > 1 ? 2 : 0) + b;
    }
  }
  if (cur.length) batches.push(cur);
  return batches;
}

export interface HierarchicalReportSynthesisInput {
  readonly rootQuestion: string;
  readonly userInstructionsBlock?: string;
  readonly gapTreeMarkdown?: string;
  readonly rulesSummary?: string;
  readonly disposSummary?: string;
  readonly cardsFullTexts: readonly string[];
  readonly reportSystem: string;
  readonly directMaxBytes?: number;
  readonly batchMaxBytes?: number;
  readonly maxCallBytes?: number;
  readonly invokeModel: (req: {
    readonly systemPrompt: string;
    readonly userPrompt: string;
    readonly maxOutputTokens: number;
    readonly idempotencySuffix: string;
  }) => Promise<string | null>;
}

/** Direct synthesis when `<= directMaxBytes`; otherwise multi-level Map-Reduce with monotonic convergence. */
export async function synthesizeFinalReportWithMapReduce(input: HierarchicalReportSynthesisInput) {
  const opt = (s: string | undefined, cap: number, pfx = '') =>
    s ? `${pfx}${cap ? clampUtf8(s, cap) : s}` : '';
  const mkReport = (heading: string, body: string, maxUser?: number): string => {
    const pre = (c: boolean) => [
      `## 根问题\n${input.rootQuestion}`,
      opt(input.userInstructionsBlock, c ? 8_000 : 0),
      opt(input.gapTreeMarkdown, c ? 10_000 : 0, '## 活体缺口树结构\n'),
      opt(input.rulesSummary, c ? 10_000 : 0),
    ];
    const suf = opt(input.disposSummary, maxUser ? 16_000 : 0, '## 红队矛盾四分法分流决议\n');
    const raw = joinBlocks([...pre(false), `${heading}\n${body}`, suf]);
    if (maxUser === undefined || uLen(raw) <= maxUser) return raw;
    const p = pre(true);
    const bodyCap = Math.max(0, maxUser - uLen(joinBlocks([...p, `${heading}\n`, suf])) - 16);
    return clampUtf8(
      joinBlocks([...p, `${heading}\n${trimMarkdownCardBySections(body, bodyCap)}`, suf]),
      maxUser,
    );
  };
  const directCap = input.directMaxBytes ?? DI_REPORT_DIRECT_MAX_BYTES;
  const maxCall =
    input.maxCallBytes ?? Math.max(DI_READING_MAX_BYTES, directCap + uLen(input.reportSystem));
  const maxDirect = Math.min(directCap, Math.max(16_000, maxCall - uLen(input.reportSystem)));
  const raw = mkReport('## 各层调查员定稿汇总', input.cardsFullTexts.join('\n\n'));
  if (uLen(raw) <= maxDirect) {
    const text = await input.invokeModel({
      systemPrompt: input.reportSystem,
      userPrompt: raw,
      maxOutputTokens: 8192,
      idempotencySuffix: 'final-report',
    });
    return { text: (text ?? '').trim(), budgetExhausted: text === null, mapRounds: 0 };
  }
  const maxMapUser = Math.max(16_000, maxCall - uLen(REPORT_MAP_SYSTEM));
  const mapHdr = joinBlocks([
    `## 根问题\n${clampUtf8(input.rootQuestion, 4_000)}`,
    opt(input.userInstructionsBlock, 4_000),
  ]);
  const batchCap = Math.max(
    16_000,
    Math.min(input.batchMaxBytes ?? DI_REPORT_BATCH_MAX_BYTES, maxMapUser - uLen(mapHdr) - 512),
  );
  let items = [...input.cardsFullTexts];
  let mapRounds = 0;
  for (let level = 1; level <= 3; level += 1) {
    let batches = packCardsIntoUtf8Batches(items, batchCap);
    if (items.length > 1 && batches.length >= items.length) {
      const pairCap = Math.max(2_048, Math.floor((batchCap - 4) / 2));
      batches = packCardsIntoUtf8Batches(
        items.map((it) => trimMarkdownCardBySections(it, pairCap)),
        batchCap,
      );
    }
    const summaries: string[] = [];
    for (let i = 0; i < batches.length; i += 1) {
      const b = batches[i]!;
      const body = `## 第 ${level} 层分批综合（批次 ${i + 1}/${batches.length}，含 ${b.length} 份实证素材）\n${b.join('\n\n')}`;
      const out = await input.invokeModel({
        systemPrompt: REPORT_MAP_SYSTEM,
        userPrompt: clampUtf8(`${mapHdr}\n\n${body}`, maxMapUser),
        maxOutputTokens: 4096,
        idempotencySuffix: `final-report-map-l${level}-b${i + 1}`,
      });
      if (out === null) return { text: '', budgetExhausted: true, mapRounds };
      mapRounds += 1;
      summaries.push(`### [第 ${level} 层批次 ${i + 1}/${batches.length} 综合摘要]\n${out.trim()}`);
    }
    items = summaries;
    const merged = mkReport('## 各层调查员分层综合摘要', items.join('\n\n'));
    if (uLen(merged) <= maxDirect || items.length <= 1) break;
  }
  const finalText = await input.invokeModel({
    systemPrompt: input.reportSystem,
    userPrompt: mkReport('## 各层调查员分层综合摘要', items.join('\n\n'), maxDirect),
    maxOutputTokens: 8192,
    idempotencySuffix: 'final-report',
  });
  return { text: (finalText ?? '').trim(), budgetExhausted: finalText === null, mapRounds };
}

export interface BudgetedPromptSlot {
  readonly header: string;
  readonly raw: string;
  readonly items?: readonly string[];
  readonly cap: number;
  readonly mode?: 'text' | 'unified' | 'card' | 'newest-blocks';
}

/** Shared water-filling 3-slot prompt assembler: protects `suffixSections` first, trims middle slots before suffix. */
export function assembleThreeSlotBudgetedPrompt(p: {
  readonly prefixSections: readonly string[];
  readonly suffixSections?: readonly string[];
  readonly slots: readonly [BudgetedPromptSlot, BudgetedPromptSlot, BudgetedPromptSlot];
  readonly systemBytes?: number;
  readonly maxBytes?: number;
}): string {
  const maxUser = Math.max(0, (p.maxBytes ?? DI_READING_MAX_BYTES) - (p.systemBytes ?? 0));
  if (maxUser <= 0) return '';
  const sufRaw = joinBlocks(p.suffixSections ?? []);
  const suf = sufRaw
    ? clampUtf8(sufRaw, Math.min(maxUser, Math.max(256, Math.floor(maxUser * 0.4))))
    : '';
  const preRaw = joinBlocks(p.prefixSections);
  const preLim = Math.max(0, maxUser - uLen(suf) - (suf ? 2 : 0));
  const pre = preRaw
    ? clampUtf8(preRaw, Math.min(uLen(preRaw), Math.floor(preLim * 0.55) || preLim))
    : '';
  const raws = p.slots.map((sl) => (sl.items ? joinBlocks(sl.items) : sl.raw.trim()));
  const hdrB = p.slots.reduce((s, sl, i) => s + (raws[i] ? 2 + uLen(sl.header) : 0), 0);
  const pool = Math.max(
    0,
    maxUser - uLen(pre) - uLen(suf) - (pre ? 2 : 0) - (suf ? 2 : 0) - hdrB - 16,
  );
  const des = (i: number) => (raws[i] ? Math.min(uLen(raws[i]!), p.slots[i]!.cap) : 0);
  const allocs = su.allocateVariableSectionBudgets([des(0), des(1), des(2)], pool);
  const midRaw = joinBlocks(
    p.slots.map((sl, i) => {
      const raw = raws[i]!;
      const cap = allocs[i] ?? 0;
      if (!raw || cap < su.MIN_MEANINGFUL_BODY_BYTES) return '';
      if (sl.mode === 'unified') {
        const b = budgetUnifiedBundleMarkdown(raw, cap);
        return b ? `${sl.header}${b}` : '';
      }
      if (sl.mode === 'card') return `${sl.header}${trimMarkdownCardBySections(raw, cap)}`;
      if (sl.mode === 'newest-blocks') {
        const recs = (sl.items ?? raw.split('\n\n'))
          .map((r) => r.trim())
          .filter(Boolean)
          .reverse();
        const kept: string[] = [];
        let used = 0;
        for (const rec of recs) {
          const rem = cap - used - (kept.length ? 2 : 0);
          if (rem < su.MIN_MEANINGFUL_BODY_BYTES) break;
          const f = clampUtf8(rec, rem);
          kept.unshift(f);
          used += (kept.length > 1 ? 2 : 0) + uLen(f);
        }
        return kept.length ? `${sl.header}${kept.join('\n\n')}` : '';
      }
      return `${sl.header}${clampUtf8(raw, cap)}`;
    }),
  );
  const midCap = Math.max(
    0,
    maxUser - uLen(pre) - uLen(suf) - (pre && midRaw ? 2 : 0) - (suf && (pre || midRaw) ? 2 : 0),
  );
  return joinBlocks([pre, midRaw && midCap > 0 ? clampUtf8(midRaw, midCap) : '', suf]);
}

/** Caps Shadow Branch systemPrompt `<= 96 KB` UTF-8 while preserving core protocol and rules. */
export function budgetBranchSystemPrompt(
  corePrefix: string,
  knowledgeMd: string,
  maxBytes = DI_ACP_SYSTEM_MAX_BYTES,
) {
  const safePrefix = clampUtf8(corePrefix, Math.floor(maxBytes * 0.5));
  if (!knowledgeMd.trim()) return safePrefix;
  if (uLen(safePrefix) + 2 + uLen(knowledgeMd) <= maxBytes)
    return `${safePrefix}\n\n${knowledgeMd}`;
  const k = budgetMarkdownSectionsUtf8(
    knowledgeMd,
    Math.max(0, maxBytes - uLen(safePrefix) - 2),
    BRANCH_PRIORITY_RE,
  );
  return clampUtf8(k ? `${safePrefix}\n\n${k}` : safePrefix, maxBytes);
}

const msgText = (m: PiNativeHistoryMessage): string =>
  m.role === 'tool'
    ? m.output
    : typeof m.content === 'string'
      ? m.content
      : m.content.map((p) => (p.type === 'text' ? p.text : JSON.stringify(p))).join('\n');

const historyBytes = (h: readonly PiNativeHistoryMessage[]): number =>
  h.reduce((s, m) => {
    const extra =
      m.role === 'assistant'
        ? uLen(m.reasoning ?? '') +
          (m.toolCalls ?? []).reduce((a, tc) => a + uLen(tc.name) + uLen(tc.arguments), 0)
        : 0;
    return s + uLen(msgText(m)) + 16 + extra;
  }, 0);

function fitHistoryMsg(m: PiNativeHistoryMessage, cap: number): PiNativeHistoryMessage {
  const safeCap = Math.max(0, cap);
  if (uLen(msgText(m)) <= safeCap) return m;
  if (m.role === 'tool') return { ...m, output: clampUtf8(m.output, safeCap) };
  if (m.role === 'assistant' || typeof m.content === 'string') {
    return { ...m, content: clampUtf8(m.content as string, safeCap) } as PiNativeHistoryMessage;
  }
  let rem = safeCap;
  const content: PiNativeUserContent = m.content.map((p) => {
    if (p.type !== 'text') {
      rem = Math.max(0, rem - uLen(JSON.stringify(p)));
      return p;
    }
    const text = clampUtf8(p.text, rem);
    rem = Math.max(0, rem - uLen(text));
    return { ...p, text };
  });
  return { ...m, content };
}

/** Sliding UTF-8 budget for multi-turn Ally / ACP history (`<= 140 KB` default): keeps Turn 1 + last 2 full turns, preserves metadata & role alternation. */
export function budgetAllyTurnHistory(input: {
  readonly systemPrompt: string;
  readonly history: readonly PiNativeHistoryMessage[];
  readonly currentUserPrompt: string;
  readonly maxBytes?: number;
  readonly maxSystemBytes?: number;
}) {
  const maxBytes = Math.max(0, input.maxBytes ?? DI_ALLY_HISTORY_MAX_BYTES);
  const maxSys = Math.min(
    input.maxSystemBytes ?? DI_ACP_SYSTEM_MAX_BYTES,
    Math.floor(maxBytes * 0.65),
  );
  const systemPrompt = budgetMarkdownSectionsUtf8(input.systemPrompt, maxSys);
  const sysBytes = uLen(systemPrompt);
  if (sysBytes + historyBytes(input.history) + uLen(input.currentUserPrompt) <= maxBytes) {
    return {
      systemPrompt,
      history: [...input.history],
      currentUserPrompt: input.currentUserPrompt,
    };
  }
  const afterSys = Math.max(0, maxBytes - sysBytes);
  const curLim = input.history.length
    ? Math.min(uLen(input.currentUserPrompt), Math.floor(afterSys * 0.45))
    : afterSys;
  const curUser = clampUtf8(input.currentUserPrompt, curLim);
  const hBudget = Math.max(0, afterSys - uLen(curUser) - 32);
  if (!input.history.length || hBudget < 160) {
    return {
      systemPrompt,
      history: [],
      currentUserPrompt: clampUtf8(input.currentUserPrompt, afterSys),
    };
  }
  const pairs: Array<[PiNativeHistoryMessage, PiNativeHistoryMessage | undefined]> = [];
  for (let i = 0; i < input.history.length; ) {
    const paired = input.history[i]!.role === 'user' && input.history[i + 1]?.role === 'assistant';
    pairs.push([input.history[i]!, paired ? input.history[i + 1] : undefined]);
    i += paired ? 2 : 1;
  }
  const recentStart = Math.max(1, pairs.length - 2);
  const middle = pairs.slice(1, recentStart);
  const firstPair = pairs[0]![1] ? [pairs[0]![0], pairs[0]![1]] : [pairs[0]![0]];
  const keptRaw = [
    ...firstPair,
    ...pairs.slice(recentStart).flatMap(([u, a]) => (a ? [u, a] : [u])),
  ];
  const sumRes = middle.length ? Math.min(8_000, Math.floor(hBudget * 0.16)) : 0;
  const allocs = allocateWeightedBytes(
    keptRaw.map((m) => uLen(msgText(m))),
    keptRaw.map((_, i) => (i === 1 && middle.length ? 1 : i >= keptRaw.length - 2 ? 3 : 2)),
    Math.max(0, hBudget - sumRes - keptRaw.length * 16),
  );
  const out: PiNativeHistoryMessage[] = firstPair.map((m, i) => fitHistoryMsg(m, allocs[i] ?? 0));
  if (middle.length) {
    const planned = allocs.slice(firstPair.length).reduce((s, v) => s + v + 16, 0);
    const avail = Math.max(0, hBudget - historyBytes(out) - planned);
    if (avail >= 200) {
      const per = Math.max(64, Math.floor((avail - 140) / middle.length));
      const clip = (m: PiNativeHistoryMessage, cap: number) =>
        clampUtf8(msgText(m).replace(/\s+/g, ' ').trim(), cap);
      const lines = middle.map(
        ([u, a], idx) =>
          `- [早先第 ${idx + 2} 轮] 问：${clip(u, Math.floor(per * 0.4))}${a ? ` ｜ 答：${clip(a, Math.floor(per * 0.55))}` : ''}`,
      );
      const body = `[早先 ${middle.length} 轮追问与回复压缩摘要]\n${lines.join('\n')}`;
      out.push(
        { role: 'user', content: clampUtf8(body, Math.max(64, avail - 80)) },
        { role: 'assistant', content: '已承接上述早先轮次核心结论，继续回应后续指令。' },
      );
    }
  }
  for (let i = firstPair.length; i < keptRaw.length; i += 1)
    out.push(fitHistoryMsg(keptRaw[i]!, allocs[i] ?? 0));
  while (out.length >= 4 && sysBytes + historyBytes(out) + uLen(curUser) > maxBytes) {
    const idx = out.length >= 6 ? 2 : 0;
    out.splice(idx, out[idx]?.role === 'user' && out[idx + 1]?.role === 'assistant' ? 2 : 1);
  }
  if (sysBytes + historyBytes(out) + uLen(curUser) > maxBytes) out.length = 0;
  return {
    systemPrompt,
    history: out,
    currentUserPrompt: clampUtf8(curUser, Math.max(0, maxBytes - sysBytes - historyBytes(out))),
  };
}

/** Final ACP entry guard (`<= 155 KB` total, `<= 96 KB` system) for modelDriver & branch CLI calls. */
export function guardAcpPromptPayload(input: {
  readonly systemPrompt: string;
  readonly userPrompt: string;
  readonly history?: readonly PiNativeHistoryMessage[];
  readonly maxTotalBytes?: number;
  readonly maxSystemBytes?: number;
}) {
  const maxTotal = Math.max(0, input.maxTotalBytes ?? DI_ACP_SINGLE_TURN_MAX_BYTES);
  const maxSys = Math.min(
    input.maxSystemBytes ?? DI_ACP_SYSTEM_MAX_BYTES,
    Math.floor(maxTotal * 0.65),
  );
  const h0 = input.history;
  const beforeBytes =
    uLen(input.systemPrompt) + (h0 ? historyBytes(h0) : 0) + uLen(input.userPrompt);
  let { systemPrompt: sp, userPrompt: up } = input;
  let history = h0 ? [...h0] : undefined;
  const trimmed = uLen(sp) > maxSys || beforeBytes > maxTotal;
  if (trimmed && h0?.length) {
    const b = budgetAllyTurnHistory({
      systemPrompt: sp,
      history: h0,
      currentUserPrompt: up,
      maxBytes: maxTotal,
      maxSystemBytes: maxSys,
    });
    ({ systemPrompt: sp, currentUserPrompt: up, history } = b);
  } else if (trimmed) {
    sp = budgetMarkdownSectionsUtf8(sp, maxSys);
    up = budgetMarkdownSectionsUtf8(up, Math.max(0, maxTotal - uLen(sp)), CARD_PRIORITY_RE);
  }
  const afterBytes = uLen(sp) + (history ? historyBytes(history) : 0) + uLen(up);
  return {
    systemPrompt: sp,
    userPrompt: up,
    ...(history ? { history } : {}),
    trimmed,
    beforeBytes,
    afterBytes,
  };
}
