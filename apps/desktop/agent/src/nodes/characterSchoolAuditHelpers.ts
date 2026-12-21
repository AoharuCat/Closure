/** Shared pure helpers for character-school review guardrails, L1 forbidden-vocab scan, and revealLayer parity. */
import {
  CHARACTER_ARC_TYPE_LABELS,
  CHARACTER_DESIGN_SCHOOLS,
  collectAssetCardAliases,
  isCharacterDesignSchoolId,
  onionRevealLayerSchema,
  PHILOSOPHY_SHORT_LABELS,
  resolveEffectiveCharacterSchools,
  type CanonicalCreativePhilosophyArchetype,
  type CharacterArcType,
  type CharacterDesignSchoolId,
  type EffectivePhilosophyLensResolution,
  type LintIssue,
  type OnionRevealLayer,
} from '@closure/shared-contracts';

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const codePointLength = (text: string): number => Array.from(text).length;

export function sanitizeRevealLayer(raw: unknown): OnionRevealLayer | undefined {
  const normalized = typeof raw === 'string' ? raw.trim() : raw;
  const parsed = onionRevealLayerSchema.safeParse(normalized);
  return parsed.success ? parsed.data : undefined;
}

/** Strip invalid/empty `revealLayer` on a raw `add_beat` action so valid beats are never dropped. */
export function sanitizeArcActionRevealLayer(raw: unknown): unknown {
  if (!isRecord(raw) || !isRecord(raw.beat) || !('revealLayer' in raw.beat)) return raw;
  const beatRec = { ...raw.beat };
  const revealLayer = sanitizeRevealLayer(beatRec.revealLayer);
  if (revealLayer) beatRec.revealLayer = revealLayer;
  else delete beatRec.revealLayer;
  return { ...raw, beat: beatRec };
}

/** Build a beat write input with validated optional `revealLayer` (no undefined own-key leak). */
export function withValidatedRevealLayer<T extends { revealLayer?: unknown }>(
  beat: T,
): Omit<T, 'revealLayer'> & { revealLayer?: OnionRevealLayer } {
  const { revealLayer: rawRevealLayer, ...rest } = beat;
  const revealLayer = sanitizeRevealLayer(rawRevealLayer);
  return revealLayer ? { ...rest, revealLayer } : rest;
}

/** Normalize a raw compact `arcDeltas` entry with single-source `revealLayer` validation. */
export function normalizeCompactArcDeltaEntry(item: unknown): {
  arcKind: 'line' | 'volume' | 'growth' | 'unit';
  arcRef: string;
  action: 'advance' | 'close';
  summary: string;
  grounding?: string;
  unitPhase?: string;
  revealLayer?: OnionRevealLayer;
} | null {
  if (!isRecord(item)) return null;
  const arcKind =
    item.arcKind === 'line' ||
    item.arcKind === 'volume' ||
    item.arcKind === 'growth' ||
    item.arcKind === 'unit'
      ? item.arcKind
      : undefined;
  const arcRef = typeof item.arcRef === 'string' ? item.arcRef.trim() : '';
  const summary = typeof item.summary === 'string' ? item.summary.trim() : '';
  if (!arcKind || !arcRef || !summary) return null;
  const action: 'advance' | 'close' = item.action === 'close' ? 'close' : 'advance';
  const grounding = typeof item.grounding === 'string' ? item.grounding.trim() : '';
  const unitPhase = typeof item.unitPhase === 'string' ? item.unitPhase.trim() : '';
  const revealLayer = sanitizeRevealLayer(item.revealLayer);
  return {
    arcKind,
    arcRef,
    action,
    summary,
    ...(grounding ? { grounding } : {}),
    ...(unitPhase ? { unitPhase } : {}),
    ...(revealLayer ? { revealLayer } : {}),
  };
}

export function buildPhilosophyAuditGuardrailBlock(
  lens: EffectivePhilosophyLensResolution,
  perSceneLensNotes: readonly string[] = [],
): string {
  if (lens.effectiveArchetypes.length === 0 && perSceneLensNotes.length === 0) return '';
  const labels = lens.effectiveArchetypes
    .map((a) => `${PHILOSOPHY_SHORT_LABELS[a]}(${a})`)
    .join(' + ');
  const switchNote = !lens.inherited
    ? `（由 ${lens.source} 局部切换；全书基线：${lens.bookBaseline.length ? lens.bookBaseline.join('+') : '未设'}）`
    : '（沿用全书基线）';
  const guardrails: string[] = [];
  const allRelevant = new Set<CanonicalCreativePhilosophyArchetype>([
    ...lens.effectiveArchetypes,
    ...lens.bookBaseline,
  ]);
  if (allRelevant.has('plot_drive')) {
    guardrails.push(
      '剧情流段位：以信息不对等/因果推演驱动看点，严禁按情绪流标准误罚克制铺陈或理性博弈。',
    );
  }
  if (allRelevant.has('setting_collision')) {
    guardrails.push('设定流段位：严禁把早期多极规则碰撞误判为吃书，且不强套雪花法。');
  }
  if (allRelevant.has('theme_academy')) {
    guardrails.push(
      '学院派立意流段位：尊重「意短情长」与审美留白，严禁以文学批评套话或强情绪爽文标准误罚。',
    );
  }
  return [
    `【当前段位生效创作观透镜（非互斥多尺度）】${labels || '按分场透镜'}${switchNote}`,
    ...perSceneLensNotes.map((n) => `- ${n}`),
    ...guardrails.map((g) => `- ${g}`),
  ].join('\n');
}

export interface CharacterSchoolAuditCharacter {
  id?: string;
  name: string;
  characterTier?: string;
  designSchoolOverride?: CharacterDesignSchoolId | null;
  soulCraft?: { arcType?: CharacterArcType } | null;
}

export interface CharacterSchoolAuditGuardrailInput {
  bookSchools?: readonly CharacterDesignSchoolId[];
  onStageCharacters?: readonly CharacterSchoolAuditCharacter[];
}

export function extractBookCharacterSchools(
  creativeBrief: Record<string, unknown> | undefined,
): CharacterDesignSchoolId[] {
  const philosophy = isRecord(creativeBrief?.creative_philosophy)
    ? creativeBrief.creative_philosophy
    : undefined;
  const raw = philosophy?.characterDesignSchools;
  if (!Array.isArray(raw)) return [];
  return resolveEffectiveCharacterSchools({
    bookSchools: raw.filter(isCharacterDesignSchoolId),
  });
}

export function extractOnStageCharacterAuditInputs(
  assetCards: unknown,
  onStageRefs: readonly { characterId?: string; name?: string }[] = [],
): CharacterSchoolAuditCharacter[] {
  if (!Array.isArray(assetCards)) return [];
  const wantedIds = new Set(onStageRefs.map((r) => r.characterId?.trim()).filter(Boolean));
  const wantedNames = new Set(onStageRefs.map((r) => r.name?.trim()).filter(Boolean));
  const hasFilter = wantedIds.size > 0 || wantedNames.size > 0;
  const out: CharacterSchoolAuditCharacter[] = [];
  for (const item of assetCards) {
    if (!isRecord(item) || item.type !== 'character') continue;
    const id = typeof item.id === 'string' ? item.id.trim() : undefined;
    const name = typeof item.name === 'string' ? item.name.trim() : '';
    if (!name) continue;
    const tier = typeof item.characterTier === 'string' ? item.characterTier.trim() : undefined;
    if (hasFilter) {
      if (!((id && wantedIds.has(id)) || wantedNames.has(name))) continue;
    } else if (
      tier !== 'S' &&
      tier !== 'A' &&
      !item.designSchoolOverride &&
      !isRecord(item.soulCraft)
    ) {
      continue;
    }
    const override = isCharacterDesignSchoolId(item.designSchoolOverride)
      ? item.designSchoolOverride
      : undefined;
    const rawArcType = isRecord(item.soulCraft) ? item.soulCraft.arcType : undefined;
    const arcType =
      typeof rawArcType === 'string' && rawArcType in CHARACTER_ARC_TYPE_LABELS
        ? (rawArcType as CharacterArcType)
        : undefined;
    out.push({
      ...(id ? { id } : {}),
      name,
      ...(tier ? { characterTier: tier } : {}),
      ...(override ? { designSchoolOverride: override } : {}),
      ...(arcType ? { soulCraft: { arcType } } : {}),
    });
    if (out.length >= 8) break;
  }
  return out;
}

/** Build bidirectional character-school guardrail + `arcType` protection block for independent auditor. */
export function buildCharacterSchoolAuditGuardrailBlock(
  input: CharacterSchoolAuditGuardrailInput,
): string {
  const bookBaseline = resolveEffectiveCharacterSchools({ bookSchools: input.bookSchools });
  const characters = input.onStageCharacters ?? [];
  const schoolIds: CharacterDesignSchoolId[] = [];
  const seenSchools = new Set<CharacterDesignSchoolId>();
  const addSchool = (id: CharacterDesignSchoolId) => {
    if (!seenSchools.has(id)) {
      seenSchools.add(id);
      schoolIds.push(id);
    }
  };
  for (const id of bookBaseline) addSchool(id);

  const overrideNotes: string[] = [];
  const flatImpactNames: string[] = [];
  const otherArcNotes: string[] = [];
  for (const c of characters) {
    if (isCharacterDesignSchoolId(c.designSchoolOverride)) {
      const resolved = resolveEffectiveCharacterSchools({
        bookSchools: bookBaseline,
        characterOverride: c.designSchoolOverride,
      });
      for (const id of resolved) addSchool(id);
      overrideNotes.push(
        `角色「${c.name}」局部覆写学派：${CHARACTER_DESIGN_SCHOOLS[c.designSchoolOverride].nameZh}(${c.designSchoolOverride})`,
      );
    }
    const arcType = c.soulCraft?.arcType;
    if (arcType === 'flat_impact') flatImpactNames.push(c.name);
    else if (arcType && arcType in CHARACTER_ARC_TYPE_LABELS) {
      otherArcNotes.push(`${c.name}：${CHARACTER_ARC_TYPE_LABELS[arcType]}`);
    }
  }

  if (schoolIds.length === 0 && flatImpactNames.length === 0 && otherArcNotes.length === 0) {
    return '';
  }

  const lines: string[] = ['【角色学派双向审稿护栏与弧光保护（防误罚强生效 + 反模式默认 warn）】'];
  if (overrideNotes.length > 0) lines.push(...overrideNotes.map((n) => `- ${n}`));

  lines.push('保护侧（强生效防误杀）：');
  for (const id of schoolIds) {
    const def = CHARACTER_DESIGN_SCHOOLS[id];
    lines.push(`- [${def.nameZh}（${def.referenceArchetypeZh}）]`);
    for (const p of def.reviewProtectZh) lines.push(`  * ${p}`);
  }
  if (flatImpactNames.length > 0) {
    lines.push(
      `- [稳态主角/角色弧光保护] ${flatImpactNames.join('、')}（${CHARACTER_ARC_TYPE_LABELS.flat_impact}）：请按动态稳态信念 + 冲击并改变配角变化评估，绝不因主角自身未发生性格改变而判弧光停滞。`,
    );
  }
  if (otherArcNotes.length > 0) {
    lines.push(
      `- [已声明弧光类型对照] ${otherArcNotes.join('；')}（请按各自设定轨迹评估，勿套用单一正向模板误罚）。`,
    );
  }

  if (schoolIds.length > 0) {
    lines.push(
      '反模式侧（character_bone 维度，默认 warn，仅叠撞既有硬锁如 writingCheatSheet.vocabulary.forbidden / relationAdvanceCap / reversalThreeConditions 才升格 block）：',
    );
    for (const id of schoolIds) {
      const def = CHARACTER_DESIGN_SCHOOLS[id];
      for (const ap of def.reviewAntiPatternsZh) {
        lines.push(`- [${def.nameZh}] ${ap}`);
      }
    }
  }
  return lines.join('\n');
}

interface CharacterForbiddenEntry {
  name: string;
  matchNames: string[];
  forbidden: string[];
}

function extractCharacterForbiddenEntries(assetCards: unknown): CharacterForbiddenEntry[] {
  const list = Array.isArray(assetCards)
    ? assetCards
    : isRecord(assetCards) && Array.isArray(assetCards.cards)
      ? assetCards.cards
      : [];
  const entries: CharacterForbiddenEntry[] = [];
  for (const item of list) {
    if (!isRecord(item)) continue;
    const type = typeof item.type === 'string' ? item.type.toLowerCase() : '';
    if (type && type !== 'character' && type !== 'role' && type !== 'person') continue;
    const sheet = isRecord(item.writingCheatSheet) ? item.writingCheatSheet : undefined;
    const vocab = sheet && isRecord(sheet.vocabulary) ? sheet.vocabulary : undefined;
    const rawForbidden = vocab?.forbidden;
    if (!Array.isArray(rawForbidden) || rawForbidden.length === 0) continue;
    const forbidden = Array.from(
      new Set(
        rawForbidden
          .filter((w): w is string => typeof w === 'string')
          .map((w) => w.trim())
          .filter((w) => w.length > 0),
      ),
    );
    if (forbidden.length === 0) continue;
    const name = typeof item.name === 'string' ? item.name.trim() : '';
    const aliases = collectAssetCardAliases(item)
      .map((a) => a.trim())
      .filter((a) => a.length > 0);
    const matchNames = Array.from(new Set([name, ...aliases].filter((n) => n.length > 0)));
    if (matchNames.length === 0) continue;
    entries.push({ name: name || matchNames[0]!, matchNames, forbidden });
  }
  return entries;
}

interface SentenceSpan {
  text: string;
  start: number;
  end: number;
  paragraphIndex: number;
}

function splitTextIntoSentenceSpans(text: string): {
  sentences: SentenceSpan[];
  paragraphTexts: string[];
  lineStarts: number[];
} {
  const lineStarts: number[] = [0];
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '\n') lineStarts.push(i + 1);
  }
  const sentences: SentenceSpan[] = [];
  const paragraphTexts: string[] = [];
  const paraRe = /[^\r\n]+/g;
  for (const pm of text.matchAll(paraRe)) {
    const pText = pm[0];
    const pStart = pm.index ?? 0;
    const pIdx = paragraphTexts.length;
    paragraphTexts.push(pText);
    const sentRe = /[^。！？!?\r\n]+[。！？!?]?[”」』"']*/g;
    for (const sm of pText.matchAll(sentRe)) {
      const sText = sm[0];
      if (!sText.trim()) continue;
      const sStart = pStart + (sm.index ?? 0);
      sentences.push({
        text: sText,
        start: sStart,
        end: sStart + sText.length,
        paragraphIndex: pIdx,
      });
    }
  }
  return { sentences, paragraphTexts, lineStarts };
}

function offsetToLineCol(
  text: string,
  lineStarts: readonly number[],
  offset: number,
): {
  line: number;
  column: number;
} {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (lineStarts[mid]! <= offset) lo = mid;
    else hi = mid - 1;
  }
  const lineStart = lineStarts[lo]!;
  return { line: lo + 1, column: codePointLength(text.slice(lineStart, offset)) + 1 };
}

const containsAnyName = (haystack: string, names: readonly string[]): boolean =>
  names.some((n) => haystack.includes(n));

/** L1 0-LLM scanner for `writingCheatSheet.vocabulary.forbidden` in character dialogue/near context. */
export function extractCharacterForbiddenVocabLintIssues(params: {
  text: string;
  chapterId: string;
  assetCards: unknown;
  sceneId?: string;
}): LintIssue[] {
  if (!params.text) return [];
  const entries = extractCharacterForbiddenEntries(params.assetCards);
  if (entries.length === 0) return [];
  const { sentences, paragraphTexts, lineStarts } = splitTextIntoSentenceSpans(params.text);
  const issues: LintIssue[] = [];
  const seen = new Set<string>();

  for (const entry of entries) {
    for (let i = 0; i < sentences.length; i += 1) {
      const sent = sentences[i]!;
      const pText = paragraphTexts[sent.paragraphIndex] ?? '';
      const nearContext =
        containsAnyName(pText, entry.matchNames) ||
        (i > 0 && containsAnyName(sentences[i - 1]!.text, entry.matchNames)) ||
        (i + 1 < sentences.length && containsAnyName(sentences[i + 1]!.text, entry.matchNames));
      if (!nearContext) continue;

      for (const term of entry.forbidden) {
        let from = 0;
        while (from < sent.text.length) {
          const hitIdx = sent.text.indexOf(term, from);
          if (hitIdx < 0) break;
          from = hitIdx + Math.max(1, term.length);
          const absStart = sent.start + hitIdx;
          const absEnd = absStart + term.length;
          const startPos = offsetToLineCol(params.text, lineStarts, absStart);
          const endPos = offsetToLineCol(params.text, lineStarts, absEnd);
          const key = `${entry.name}\u0000${term}\u0000${startPos.line}\u0000${startPos.column}`;
          if (seen.has(key)) continue;
          seen.add(key);
          const before = sent.text.slice(Math.max(0, hitIdx - 24), hitIdx);
          const after = sent.text.slice(hitIdx + term.length, hitIdx + term.length + 24);
          issues.push({
            ruleId: 'character-vocab.forbidden',
            namespace: 'character-vocab',
            title: '角色禁用词软信号',
            level: 'medium',
            review: 'agent',
            fixability: 'manual',
            chapterId: params.chapterId,
            ...(params.sceneId ? { sceneId: params.sceneId } : {}),
            line: startPos.line,
            column: startPos.column,
            endLine: endPos.line,
            endColumn: endPos.column,
            match: term,
            detail: `角色「${entry.name}」禁用词「${term}」命中其对话或近邻上下文（摘录：${before}${term}${after}），请裁判/双审确认是否 OOC。`,
            context: { before, current: term, after },
          });
        }
      }
    }
  }
  return issues;
}
