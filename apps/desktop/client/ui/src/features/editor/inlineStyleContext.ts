/**
 * Inline AI style alignment helpers (Algorithm E):
 * - Camera discipline lock (POV, mental blackbox, camera distance, top-30 taboo lexicon) <= 450 chars
 * - Pinned exemplar anchor injection (1-2 core anchors, <= 2,400 chars) with neutral framing
 * - Rating-track filtering (never leaks adult-only exemplars on all-ages track)
 */
import {
  INLINE_AI_EXEMPLAR_MAX_CHARS,
  INLINE_AI_EXEMPLAR_MAX_COUNT,
  isStyleExemplarLibraryActive,
  type CameraDisciplineConfig,
  type ProjectStyleExemplarLibrary,
  type StyleExemplarItem,
  type WritingRulesConfig,
} from '@closure/shared-contracts';
import {
  getCachedStyleExemplars,
  loadProjectStyleExemplarLibrary,
} from '../../shared/api/styleExemplarsApi';
import { hindsightApi } from '../../shared/api/hindsightApi';
import { normalizeProjectPathForCompare } from '../../shared/store/projectRunBusy';

export const INLINE_CAMERA_DISCIPLINE_MAX_CHARS = 450;
export const INLINE_TABOO_LEXICON_MAX_ITEMS = 30;
export const INLINE_EXEMPLAR_NEUTRAL_HEADER =
  '【文风参考范段（常驻定调）】\n以下为文风参考范段，仅用于学习行文质感、句法节奏、对话密度与叙事笔触，与当前项目的剧情内容、人物和世界观没有关系。';

const POV_MODE_LABELS: Readonly<Record<string, string>> = {
  third_person_single: '第三人称限知单视角（严禁跳视角）',
  third_person_close: '第三人称贴身限知（紧贴主视角感官）',
  third_person_multi_scene: '第三人称分场多视角（场内锁单视角）',
  first_person_strict: '第一人称严格视角',
  omniscient_restrained: '克制全知视角',
};

const CAMERA_DISTANCE_LABELS: Readonly<Record<string, string>> = {
  close_visceral: '贴身特写（强感官与微动作）',
  medium_natural: '中景自然（平衡动作与空间）',
  wide_cool: '远景冷峻（克制留白）',
};

const INTROSPECTION_LABELS: Readonly<Record<string, string>> = {
  external_only: '纯外部白描（严禁直述内心活动）',
  anchor_introspection_only: '心理黑箱（仅主视角锚点可有限内省）',
  free_indirect: '克制自由间接引语',
};

function clipText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 1) return text.slice(0, Math.max(0, maxChars));
  return `${text.slice(0, maxChars - 1).trimEnd()}…`;
}

export function formatInlineCameraDisciplineBlock(
  rules: Pick<WritingRulesConfig, 'cameraDiscipline'> | CameraDisciplineConfig | null | undefined,
  maxChars = INLINE_CAMERA_DISCIPLINE_MAX_CHARS,
): string {
  if (!rules) return '';
  const camera =
    'cameraDiscipline' in rules ? rules.cameraDiscipline : (rules as CameraDisciplineConfig);
  if (!camera) return '';

  const lines: string[] = [];
  const povLabel = POV_MODE_LABELS[camera.pov?.mode ?? ''] ?? camera.pov?.mode;
  const distLabel =
    CAMERA_DISTANCE_LABELS[camera.pov?.cameraDistance ?? ''] ?? camera.pov?.cameraDistance;
  if (povLabel) lines.push(`- 视角锁：${povLabel}`);
  if (distLabel) lines.push(`- 视距：${distLabel}`);

  const introMode = camera.mind?.introspectionMode;
  if (introMode) {
    lines.push(`- 心理边界：${INTROSPECTION_LABELS[introMode] ?? introMode}`);
  }
  if (camera.mind?.epistemicBoundaryLock) {
    lines.push('- 认知锁：严禁写出视角人物不可能知晓的他人心思或场外事实');
  }

  const rawLexicon = camera.rhetoric?.projectCustomLexicon ?? [];
  const taboo = rawLexicon
    .map((term) => term.trim())
    .filter(Boolean)
    .slice(0, INLINE_TABOO_LEXICON_MAX_ITEMS);
  if (taboo.length > 0) {
    lines.push(`- 禁忌词（禁用）：${taboo.join('、')}`);
  }

  if (lines.length === 0) return '';
  return clipText(['【镜头硬纪律】', ...lines].join('\n'), maxChars);
}

function selectInlineAnchorExemplars(
  library: ProjectStyleExemplarLibrary | null | undefined,
  allowAdult: boolean,
): StyleExemplarItem[] {
  if (!library || !isStyleExemplarLibraryActive(library)) return [];
  if (!allowAdult && library.ratingScope === 'adult_only') return [];

  const eligible = library.exemplars.filter(
    (item) =>
      item.excluded !== true &&
      item.excerptText.trim().length > 0 &&
      (allowAdult || item.ratingScope !== 'adult_only'),
  );
  if (eligible.length === 0) return [];

  // Prefer pinned anchors first, then descending score (stable deterministic tie-break).
  const ranked = [...eligible].sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    return (b.score ?? 0) - (a.score ?? 0);
  });
  return ranked.slice(0, INLINE_AI_EXEMPLAR_MAX_COUNT);
}

export function formatInlinePinnedExemplarsBlock(
  library: ProjectStyleExemplarLibrary | null | undefined,
  options?: { allowAdult?: boolean; maxChars?: number },
): string {
  const allowAdult = options?.allowAdult === true;
  const maxChars = options?.maxChars ?? INLINE_AI_EXEMPLAR_MAX_CHARS;
  const selected = selectInlineAnchorExemplars(library, allowAdult);
  if (selected.length === 0) return '';

  const chunks: string[] = [INLINE_EXEMPLAR_NEUTRAL_HEADER];
  let usedChars = chunks[0]!.length;

  for (let idx = 0; idx < selected.length; idx++) {
    const item = selected[idx]!;
    const label = item.chapterLabel
      ? `〔参考锚点 ${idx + 1} · ${item.title}（${item.chapterLabel}）〕`
      : `〔参考锚点 ${idx + 1} · ${item.title}〕`;
    const body = item.excerptText.trim();
    const section = `${label}\n${body}`;
    const sep = 2; // "\n\n"
    const remaining = maxChars - usedChars - sep;
    if (remaining < 120) {
      if (idx === 0 && maxChars > chunks[0]!.length + 40) {
        chunks.push(clipText(section, Math.max(40, maxChars - usedChars - sep)));
      }
      break;
    }
    if (section.length <= remaining) {
      chunks.push(section);
      usedChars += sep + section.length;
    } else {
      chunks.push(clipText(section, remaining));
      break;
    }
  }

  if (chunks.length <= 1) return '';
  return clipText(chunks.join('\n\n'), maxChars);
}

export function resolveLiveInlineStyleExtras(projectPath?: string | null, enhancedTrack?: string) {
  const cached = projectPath ? getCachedStyleExemplars(projectPath) : undefined;
  const key = projectPath ? normalizeProjectPathForCompare(projectPath) : '';
  return {
    normPathKey: key,
    styleExemplarLibrary: cached?.library ?? null,
    allowAdult: enhancedTrack === 'r18',
    needsWarm: Boolean(projectPath && !cached),
  };
}

export function warmInlineStyleExemplars(projectPath?: string | null): void {
  if (!projectPath || getCachedStyleExemplars(projectPath)) return;
  void loadProjectStyleExemplarLibrary(projectPath);
}

export function composeInlineStyleAndCameraContext(input: {
  rules?: Pick<WritingRulesConfig, 'cameraDiscipline'> | CameraDisciplineConfig | null;
  styleExemplarLibrary?: ProjectStyleExemplarLibrary | null;
  allowAdult?: boolean;
}): { cameraBlock: string; exemplarBlock: string } {
  return {
    cameraBlock: formatInlineCameraDisciplineBlock(input.rules),
    exemplarBlock: formatInlinePinnedExemplarsBlock(input.styleExemplarLibrary, {
      allowAdult: input.allowAdult === true,
    }),
  };
}

export function normalizeSlashPath(value: string): string {
  return value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

export function matchesSectionFile(
  contentFile: string | undefined,
  activeFilePath: string,
): boolean {
  if (!contentFile?.trim()) return false;
  const normSection = normalizeSlashPath(contentFile.trim()).replace(/^\.\//, '');
  const normActive = normalizeSlashPath(activeFilePath.trim());
  return (
    Boolean(normSection && normActive) &&
    (normActive === normSection || normActive.endsWith(`/${normSection}`))
  );
}

export function stripOuterMarkdownFence(raw: string): string {
  const trimmed = raw.trim();
  const match = /^```(?:markdown|md|text)?\s*\r?\n([\s\S]*?)\r?\n```\s*$/i.exec(trimmed);
  return match ? match[1]!.trim() : trimmed;
}

export async function loadInlineOpinionsBlock(
  projectPath: string | null | undefined,
  isSandbox: boolean,
  chapterId?: string,
): Promise<string | undefined> {
  if (!projectPath || isSandbox) return undefined;
  const res = await hindsightApi.getEffectiveBlock(
    { projectPath, ...(chapterId ? { chapterId } : {}), maxChars: 1200 },
    { timeoutMs: 1200 },
  );
  return res?.markdown;
}

export function resolveEditorInlineStylePayload(
  projectPath: string | null | undefined,
  isSandbox: boolean,
  enhancedTrack: string,
  writingRulesByPath?: Readonly<
    Record<string, { cameraDiscipline?: CameraDisciplineConfig } | undefined>
  >,
): {
  cameraDiscipline?: CameraDisciplineConfig;
  styleExemplarLibrary: ProjectStyleExemplarLibrary | null;
  allowAdult: boolean;
} {
  const extras = resolveLiveInlineStyleExtras(projectPath, enhancedTrack);
  if (extras.needsWarm && !isSandbox) warmInlineStyleExemplars(projectPath);
  const rules = extras.normPathKey
    ? (writingRulesByPath?.[extras.normPathKey] ?? writingRulesByPath?.[projectPath!])
    : undefined;
  return {
    cameraDiscipline: rules?.cameraDiscipline,
    styleExemplarLibrary: extras.styleExemplarLibrary,
    allowAdult: extras.allowAdult,
  };
}

export function inlinePreviewTitleKey(
  mode: 'rewrite' | 'expand' | 'polish' | 'continue' | 'custom',
): string {
  switch (mode) {
    case 'rewrite':
      return 'editor.aiPreviewRewriteTitle';
    case 'expand':
      return 'editor.aiPreviewExpandTitle';
    case 'polish':
      return 'editor.aiPreviewPolishTitle';
    case 'continue':
      return 'editor.aiPreviewContinueTitle';
    case 'custom':
      return 'editor.aiPreviewCustomTitle';
  }
}
