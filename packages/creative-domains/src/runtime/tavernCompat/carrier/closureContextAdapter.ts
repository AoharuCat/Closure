import { existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import * as yaml from 'yaml';
import {
  hasRestrictedFrontmatterDocument,
  isRestrictedAdultRelativePath,
  stripRestrictedTextBlocks,
} from '@closure/shell-core/core/restrictedBlockSanitizer';
import type {
  EnhancedPolicyTrack,
  GenerationMessage,
  TavernDryRunMarkerSource,
  TavernPromptPostProcessing,
} from '@closure/shared-contracts';
import type { ChatHistoryMessageInput, MacroContext, TavernMarkerContentMap } from '../l1';

const MAX_READ_BYTES = 256 * 1024;
const MAX_SECTION_CHARS = 6000;
const CJK_CHAR_RE = /[\u2E80-\u9FFF\uF900-\uFAFF\u3000-\u303F\uFF00-\uFFEF]/;

export interface BackgroundSmartCompileRequest {
  readonly presetId: string;
  readonly projectPath?: string;
}

let backgroundSmartCompileHook: ((req: BackgroundSmartCompileRequest) => void) | null = null;
export const setBackgroundSmartCompileHook = (
  hook: ((req: BackgroundSmartCompileRequest) => void) | null,
): void => {
  backgroundSmartCompileHook = hook;
};
export const triggerBackgroundSmartCompile = (req: BackgroundSmartCompileRequest): void => {
  try {
    backgroundSmartCompileHook?.(req);
  } catch {
    /* non-fatal */
  }
};

/** CJK-aware token estimate (~1.05 tokens per CJK char, ~4 chars per ASCII token). */
export function estimateCjkAwareTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  let other = 0;
  for (const ch of text) {
    if (CJK_CHAR_RE.test(ch)) cjk += 1;
    else other += 1;
  }
  return Math.max(0, Math.ceil(cjk * 1.05 + other / 4));
}

const TOOL_PROMOTE_MAP: Readonly<Record<string, TavernPromptPostProcessing>> = {
  merge: 'merge_tools',
  semi: 'semi_tools',
  strict: 'strict_tools',
};

/** Promotes non-`*_tools` ST post-processing modes when the Closure turn carries `tool`/`tool_calls`. */
export function promotePostProcessingForToolTurn(
  mode: TavernPromptPostProcessing | undefined,
  messages: ReadonlyArray<{
    readonly role: string;
    readonly content?: unknown;
    readonly toolCalls?: readonly unknown[];
    readonly tool_calls?: readonly unknown[];
  }>,
): { readonly mode: TavernPromptPostProcessing | undefined; readonly promoted: boolean } {
  const promoted = mode ? TOOL_PROMOTE_MAP[mode] : undefined;
  if (!promoted) return { mode, promoted: false };
  const hasTools = messages.some(
    (m) => m.role === 'tool' || Boolean(m.toolCalls?.length) || Boolean(m.tool_calls?.length),
  );
  return hasTools ? { mode: promoted, promoted: true } : { mode, promoted: false };
}

function safeReadText(rootDir: string, relPath: string, track: EnhancedPolicyTrack): string | null {
  try {
    if (track !== 'r18' && isRestrictedAdultRelativePath(relPath)) return null;
    const resolvedRoot = path.resolve(rootDir);
    const full = path.resolve(resolvedRoot, relPath);
    if (!full.startsWith(`${resolvedRoot}${path.sep}`) && full !== resolvedRoot) return null;
    if (!existsSync(full)) return null;
    const st = lstatSync(full);
    if (!st.isFile() || st.isSymbolicLink() || st.size > MAX_READ_BYTES) return null;
    const raw = readFileSync(full, 'utf-8');
    if (relPath.endsWith('.yaml') || relPath.endsWith('.yml')) return raw;
    if (track !== 'r18' && relPath.endsWith('.md') && hasRestrictedFrontmatterDocument(raw))
      return null;
    return stripRestrictedTextBlocks(raw, {
      stripAuthorOnly: true,
      stripAdultOnly: track !== 'r18',
    });
  } catch {
    return null;
  }
}

function safeParseYamlRecord(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed = yaml.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

const str = (val: unknown): string => (typeof val === 'string' ? val.trim() : '');
const truncate = (text: string, maxChars = MAX_SECTION_CHARS): string => {
  const t = text.trim();
  return t.length <= maxChars ? t : `${t.slice(0, maxChars).trimEnd()}…`;
};
const isObj = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === 'object');

function extractCardLines(
  card: Record<string, unknown>,
  keys: readonly string[],
  track: EnhancedPolicyTrack,
): string[] {
  const sanitize = (s: string) =>
    stripRestrictedTextBlocks(s, { stripAuthorOnly: true, stripAdultOnly: track !== 'r18' }).trim();
  const lines: string[] = [];
  for (const key of keys) {
    const val = card[key];
    if (typeof val === 'string' && val.trim()) {
      const clean = sanitize(val);
      if (clean) lines.push(`${key}: ${clean}`);
    } else if (Array.isArray(val)) {
      const joined = val
        .map((x) => sanitize(str(x)))
        .filter(Boolean)
        .join('、');
      if (joined) lines.push(`${key}: ${joined}`);
    }
  }
  return lines;
}

function isCardRestricted(card: Record<string, unknown>, track: EnhancedPolicyTrack): boolean {
  if (track === 'r18') return false;
  const scope = str(card.rating_scope ?? card.ratingScope).toLowerCase();
  return (
    card.adult_only === true ||
    card.adultOnly === true ||
    card.visibility === 'author_only' ||
    scope === 'adult_only' ||
    scope === 'r18' ||
    scope === 'nsfw'
  );
}

function readMarkdownDir(root: string, subDir: string, track: EnhancedPolicyTrack, maxFiles = 8) {
  const dir = path.join(path.resolve(root), subDir);
  if (!existsSync(dir)) return [];
  try {
    const out: Array<{ name: string; content: string }> = [];
    for (const f of readdirSync(dir)
      .filter((x) => x.endsWith('.md') && !x.startsWith('.'))
      .sort()
      .slice(0, maxFiles)) {
      const text = safeReadText(root, path.posix.join(subDir, f), track);
      if (text?.trim()) out.push({ name: f, content: text.trim() });
    }
    return out;
  } catch {
    return [];
  }
}

interface ProjectSnapshot {
  worldInfoBefore: string;
  worldInfoAfter: string;
  charDescription: string;
  charPersonality: string;
  scenario: string;
  personaDescription: string;
  dialogueExamples: string;
  recentChapterExcerpt: string;
  focusCharName: string;
  userPersonaName: string;
}

function readProjectSnapshot(
  projectDir: string | undefined,
  track: EnhancedPolicyTrack,
  targetChapterId?: string,
): ProjectSnapshot {
  const empty: ProjectSnapshot = {
    worldInfoBefore: '',
    worldInfoAfter: '',
    charDescription: '',
    charPersonality: '',
    scenario: '',
    personaDescription: '',
    dialogueExamples: '',
    recentChapterExcerpt: '',
    focusCharName: '',
    userPersonaName: '',
  };
  if (!projectDir?.trim() || !existsSync(path.resolve(projectDir))) return empty;
  const root = path.resolve(projectDir);
  const projectDoc = safeParseYamlRecord(safeReadText(root, 'project.yaml', track));
  const cardsDoc = safeParseYamlRecord(safeReadText(root, 'canon/cards.yaml', track));
  const outlineDoc = safeParseYamlRecord(safeReadText(root, 'canon/outline.yaml', track));
  const promisesDoc = safeParseYamlRecord(safeReadText(root, 'canon/promises.yaml', track));
  const meta = isObj(projectDoc?.meta) ? projectDoc!.meta : {};
  const projectTitle = str(meta.title);
  const metaPov = str(meta.pov ?? meta.viewpoint);
  const metaPremise = str(meta.logline ?? meta.premise ?? meta.synopsis);

  const rawCards = Array.isArray(cardsDoc?.asset_cards)
    ? cardsDoc.asset_cards
    : Array.isArray(projectDoc?.asset_cards)
      ? projectDoc.asset_cards
      : [];
  const charCards = rawCards
    .filter(isObj)
    .filter((c) => str(c.type) === 'character' && !isCardRestricted(c, track))
    .slice(0, 6);
  const focusCard =
    charCards.find((c) => c.role === 'protagonist' || c.is_protagonist === true) ?? charCards[0];
  const focusCharName = str(focusCard?.name ?? focusCard?.title) || projectTitle || '主角';

  const charDescBlocks: string[] = [];
  const charPersBlocks: string[] = [];
  for (const card of charCards) {
    const cname = str(card.name ?? card.title) || str(card.id);
    const dLines = extractCardLines(
      card,
      ['summary', 'description', 'identity', 'background', 'appearance', 'role'],
      track,
    );
    if (dLines.length) charDescBlocks.push(`【${cname}】\n${dLines.join('\n')}`);
    const pLines = extractCardLines(
      card,
      ['personality', 'temperament', 'voice', 'speech_style', 'taboos', 'boundaries', 'motivation'],
      track,
    );
    if (pLines.length) charPersBlocks.push(`【${cname}】\n${pLines.join('\n')}`);
  }

  const episodes = (
    Array.isArray(outlineDoc?.episode_outlines)
      ? outlineDoc.episode_outlines
      : Array.isArray(projectDoc?.episode_outlines)
        ? projectDoc.episode_outlines
        : []
  )
    .filter(isObj)
    .filter((e) => !isCardRestricted(e, track));
  const currentEp =
    (targetChapterId
      ? episodes.find((e) => str(e.chapterId ?? e.chapter_id) === targetChapterId)
      : undefined) ?? episodes[episodes.length - 1];
  const scenarioParts: string[] = [];
  if (metaPremise) scenarioParts.push(`作品梗概：${metaPremise}`);
  if (currentEp) {
    const epTitle = str(currentEp.title);
    const epSummary = str(
      currentEp.summary ?? currentEp.goal ?? currentEp.outline ?? currentEp.beats,
    );
    scenarioParts.push(
      `当前章纲${epTitle ? `《${epTitle}》` : ''}${epSummary ? `：${epSummary}` : ''}`,
    );
  }
  const outlineV2 = isObj(outlineDoc?.outline_v2)
    ? outlineDoc.outline_v2
    : isObj(projectDoc?.outline_v2)
      ? projectDoc.outline_v2
      : null;
  if (!currentEp && outlineV2) {
    const v2 = str(outlineV2.synopsis ?? outlineV2.logline ?? outlineV2.premise);
    if (v2) scenarioParts.push(`总纲：${v2}`);
  }

  const beforeParts: string[] = [];
  const afterParts: string[] = [];
  let dialogueExamples = '';
  for (const sf of readMarkdownDir(root, 'settings', track, 10)) {
    const lower = sf.name.toLowerCase();
    if (/(?:style|exemplar|example|sample|范段|文风示范)/.test(lower)) {
      dialogueExamples = truncate(
        dialogueExamples ? `${dialogueExamples}\n\n${sf.content}` : sf.content,
        3000,
      );
    } else if (/(?:memory|foreshadow|recall|dynamic|伏笔|召回|记忆|前情)/.test(lower)) {
      afterParts.push(sf.content);
    } else {
      beforeParts.push(sf.content);
    }
  }
  const writingRulesRaw = safeReadText(root, 'settings/writing-rules.json', track);
  if (writingRulesRaw?.trim()) beforeParts.push(`写作规则：\n${truncate(writingRulesRaw, 2000)}`);
  if (Array.isArray(promisesDoc?.promises) && promisesDoc.promises.length > 0) {
    const pLines = promisesDoc.promises
      .filter(isObj)
      .filter((p) => !isCardRestricted(p, track))
      .slice(0, 8)
      .map((p) => str(p.title ?? p.summary ?? p.description))
      .filter(Boolean);
    if (pLines.length) afterParts.push(`伏笔与待收束线：\n${pLines.join('\n')}`);
  }

  const personaParts = [
    metaPov ? `视点定位：${metaPov}` : '',
    focusCard ? `当前焦点视点主体：${focusCharName}` : '',
  ].filter(Boolean);
  const chapters = readMarkdownDir(root, 'chapters', track, 20);
  const chosenChapter =
    (targetChapterId ? chapters.find((c) => c.name.includes(targetChapterId)) : undefined) ??
    chapters[chapters.length - 1];

  return {
    worldInfoBefore: truncate(beforeParts.join('\n\n')),
    worldInfoAfter: truncate(afterParts.join('\n\n')),
    charDescription: truncate(charDescBlocks.join('\n\n')),
    charPersonality: truncate(charPersBlocks.join('\n\n')),
    scenario: truncate(scenarioParts.join('\n\n')),
    personaDescription: truncate(personaParts.join('\n')),
    dialogueExamples: truncate(dialogueExamples),
    recentChapterExcerpt: chosenChapter ? truncate(chosenChapter.content, 2400) : '',
    focusCharName,
    userPersonaName: str(meta.author) || '作者',
  };
}

export interface TavernClosureContextInput {
  readonly projectDir?: string;
  readonly track: EnhancedPolicyTrack;
  readonly messages?: readonly ChatHistoryMessageInput[];
  readonly systemChunks?: readonly string[];
  readonly macroVarOverrides?: Readonly<Record<string, string>>;
  readonly targetChapterId?: string;
  readonly fallbackCharName?: string;
  readonly fallbackUserName?: string;
}

export interface TavernClosureContextResult {
  readonly markers: TavernMarkerContentMap;
  readonly macroContext: MacroContext;
  readonly markerSources: TavernDryRunMarkerSource[];
  readonly focusCharName: string;
  readonly userPersonaName: string;
}

const MARKER_LABELS: Readonly<Record<string, string>> = {
  worldInfoBefore: '静态世界观 / 全局设定与写作规则',
  worldInfoAfter: '动态召回设定 / 伏笔与记忆',
  charDescription: '出场人物卡档案摘要',
  charPersonality: '出场人物性格 / 声线与禁忌约束',
  scenario: '当前章纲 / 节拍与本章写作目标',
  personaDescription: '视点主角 / 叙述者定位',
  dialogueExamples: '范段库 / 文风示范',
  chatHistory: '前文近期章节 / 对话上下文',
};

const makeSource = (marker: string, text: string): TavernDryRunMarkerSource => {
  const trimmed = text.trim();
  return {
    marker,
    label: MARKER_LABELS[marker] ?? marker,
    hasData: trimmed.length > 0,
    charCount: trimmed.length,
    tokenCount: estimateCjkAwareTokens(trimmed),
    preview: trimmed.slice(0, 180),
  };
};

/** Single source of truth mapping Closure project data + live turn messages onto ALL 8 ST markers & non-empty `macroContext`. */
export function buildTavernClosureContext(
  input: TavernClosureContextInput,
): TavernClosureContextResult {
  const snap = readProjectSnapshot(input.projectDir, input.track, input.targetChapterId);
  const sysMerged = (input.systemChunks ?? [])
    .map((s) => s.trim())
    .filter(Boolean)
    .join('\n\n');
  const worldInfoBefore = [snap.worldInfoBefore, sysMerged].filter(Boolean).join('\n\n');
  const chatHistory: ChatHistoryMessageInput[] =
    input.messages && input.messages.length > 0
      ? [...input.messages]
      : snap.recentChapterExcerpt
        ? [{ role: 'assistant', content: snap.recentChapterExcerpt }]
        : [];
  const markers: TavernMarkerContentMap = {
    ...(worldInfoBefore ? { worldInfoBefore } : {}),
    ...(snap.worldInfoAfter ? { worldInfoAfter: snap.worldInfoAfter } : {}),
    ...(snap.charDescription ? { charDescription: snap.charDescription } : {}),
    ...(snap.charPersonality ? { charPersonality: snap.charPersonality } : {}),
    ...(snap.scenario ? { scenario: snap.scenario } : {}),
    ...(snap.personaDescription ? { personaDescription: snap.personaDescription } : {}),
    ...(snap.dialogueExamples ? { dialogueExamples: snap.dialogueExamples } : {}),
    chatHistory,
  };
  const focusCharName =
    input.macroVarOverrides?.char?.trim() ||
    snap.focusCharName ||
    input.fallbackCharName?.trim() ||
    '主角';
  const userPersonaName =
    input.macroVarOverrides?.user?.trim() ||
    snap.userPersonaName ||
    input.fallbackUserName?.trim() ||
    '作者';
  const macroContext: MacroContext = {
    char: focusCharName,
    user: userPersonaName,
    ...(snap.charDescription ? { description: snap.charDescription } : {}),
    ...(snap.charPersonality ? { personality: snap.charPersonality } : {}),
    ...(snap.scenario ? { scenario: snap.scenario } : {}),
    ...(snap.personaDescription ? { persona: snap.personaDescription } : {}),
  };
  const markerSources: TavernDryRunMarkerSource[] = [
    makeSource('worldInfoBefore', worldInfoBefore),
    makeSource('worldInfoAfter', snap.worldInfoAfter),
    makeSource('charDescription', snap.charDescription),
    makeSource('charPersonality', snap.charPersonality),
    makeSource('scenario', snap.scenario),
    makeSource('personaDescription', snap.personaDescription),
    makeSource('dialogueExamples', snap.dialogueExamples),
    makeSource('chatHistory', chatHistory.map((m) => m.content).join('\n')),
  ];
  return { markers, macroContext, markerSources, focusCharName, userPersonaName };
}

export const buildDryRunContextForProject = (
  projectDir: string | undefined,
  track: EnhancedPolicyTrack,
  options?: {
    readonly targetChapterId?: string;
    readonly macroVarOverrides?: Readonly<Record<string, string>>;
  },
): TavernClosureContextResult =>
  buildTavernClosureContext({
    projectDir,
    track,
    targetChapterId: options?.targetChapterId,
    macroVarOverrides: options?.macroVarOverrides,
  });

export const toChatHistoryInputs = (
  messages: readonly GenerationMessage[],
): ChatHistoryMessageInput[] =>
  messages
    .filter((m) => m.role !== 'system')
    .map((m) => ({
      role: m.role,
      content:
        typeof m.content === 'string'
          ? m.content
          : m.content
              .map((p) => (p.type === 'text' ? p.text : ''))
              .filter(Boolean)
              .join('\n'),
      ...(m.role === 'assistant' && m.toolCalls?.length ? { tool_calls: m.toolCalls } : {}),
      ...(m.role === 'tool' ? { tool_call_id: m.toolCallId } : {}),
    }));
