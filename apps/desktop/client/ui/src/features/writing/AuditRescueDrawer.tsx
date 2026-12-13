import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type RefObject,
} from 'react';
import {
  AUDIT_RESCUE_GUARD_THRESHOLDS,
  auditRescueResultSchema,
  validateAuditRescueRevision,
  type AuditRescueAnchorSpan,
  type AuditRescueCandidate,
  type AuditRescueGuardReport,
  type AuditRescueResult,
  type AuditRescueStrategy,
  type AuditRescueStrictness,
} from '@closure/shared-contracts';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { readTypedStorage, STORAGE_KEYS, writeTypedStorage } from '../../shared/store/storage';
import { useToastStore } from '../../shared/store/toastStore';
import {
  Button,
  Checkbox,
  FluentIcon,
  Input,
  MessageBar,
  MessageBarBody,
  Select,
  Textarea,
} from '../../shared/components/fluent';
import { PanelBody, PanelShell } from '../../shared/components/panel';
import { SlideIn } from '../../shared/components/motion';
import { normalizePath } from '../../shared/utils/paths';
import { canonicalProjectPath } from '../../shared/store/canonicalProjectPath';
import { splitFrontmatter } from '../../shared/utils/frontmatter';
import { flushPendingEditorContent } from '../../shared/store/editorContentFlush';
import { openWriting } from '../editor/openWriting';
import {
  computeNextInterludeDisplayNumber,
  insertOrAppendInterludeBonusDraft,
} from './ChapterRuleCapsuleBar';
import {
  useAuxDrawerEscapeClose,
  useAuxDrawerResize,
  WritingAuxDrawerHeader,
  type WritingAuxDrawerMode,
} from './WritingAuxDrawerHeader';
import {
  resolveEffectiveAuditChapterInfo,
  type ChapterAlignedReferenceResult,
  type ChapterPositionInfo,
  type ExtendedNovelChapterMeta,
} from './referenceDrawer/useChapterAlignedReference';
import { computeCharLcsDiff, type CharDiffSegment } from './charLcsDiff';
import {
  ATHLETIC_ACTION_BREATH_CUE_RE,
  extractProjectCustomBannedWords,
  mergeAuditRescueKeywords,
  parseAuditRescueIpcResponse,
  REDLINE_SUBSTITUTION_TABLE,
  SENSUAL_BREATH_CUE_RE,
  STATIC_OFFLINE_TEMPLATE_SIGNATURES,
} from './auditRescueRules';
import './writingWave4Sync.css';

export {
  computeCharLcsDiff,
  extractProjectCustomBannedWords,
  mergeAuditRescueKeywords,
  type CharDiffSegment,
};

export function isBenignBreathContext(
  sentence: string,
  options: { allowAdultTrack?: boolean } = {},
): boolean {
  if (!sentence) return false;
  if (SENSUAL_BREATH_CUE_RE.test(sentence)) return false;
  if (ATHLETIC_ACTION_BREATH_CUE_RE.test(sentence)) return true;
  if (options.allowAdultTrack === false) return true;
  return false;
}

export function isHardcodedOfflineTemplateCandidate(
  replacementText: string,
  originalText: string,
): boolean {
  const candidate = replacementText.trim();
  if (!candidate) return true;
  const stem = candidate.replace(/[。！？!?…”’"'`~～；;，,]+$/u, '').trim();
  for (const sig of STATIC_OFFLINE_TEMPLATE_SIGNATURES) {
    if (candidate.includes(sig) && !originalText.includes(sig)) {
      return true;
    }
    if (stem.length >= 3 && sig.startsWith(stem) && !originalText.includes(stem)) {
      return true;
    }
  }
  return false;
}

export function shouldAllowUnlockedInterludeBonus(input: {
  bookDistributionProfile?: string | null;
  currentProject?: {
    contentMode?: string;
    projectContentMode?: string;
    projectContentRating?: string;
    contentRating?: { r18?: boolean; mode?: string };
  } | null;
  dualTrackSanitizedActive?: boolean;
  hasExistingBonusChapter?: boolean;
}): boolean {
  const profile = input.bookDistributionProfile?.trim();
  if (profile === 'dual_track_hybrid' || profile === 'adult_native_r18') return true;
  const projectMode = [
    input.currentProject?.projectContentMode,
    input.currentProject?.contentMode,
    input.currentProject?.contentRating?.mode,
  ]
    .find((v): v is string => typeof v === 'string' && v.trim().length > 0)
    ?.trim();
  if (
    projectMode === 'dual_track_hybrid' ||
    projectMode === 'adult_native_r18' ||
    projectMode === 'r18' ||
    projectMode === 'adult_only'
  ) {
    return true;
  }
  if (
    input.currentProject?.contentRating?.r18 === true ||
    input.currentProject?.projectContentRating === 'r18'
  ) {
    return true;
  }
  if (input.hasExistingBonusChapter === true || input.dualTrackSanitizedActive === true) {
    return true;
  }
  return false;
}

export function sanitizeAuditRescueResult(
  result: AuditRescueResult,
  options: {
    explicitKeywords?: readonly string[];
    allowAdultTrack?: boolean;
  } = {},
): AuditRescueResult {
  const explicitSet = new Set(
    (options.explicitKeywords ?? []).map((kw) => kw.trim()).filter(Boolean),
  );
  const keptAnchors = result.anchors.filter((anchor) => {
    const terms = anchor.matchedTerms ?? [];
    if (
      terms.length > 0 &&
      terms.every((term) => term === '喘息') &&
      !explicitSet.has('喘息') &&
      isBenignBreathContext(anchor.originalText, { allowAdultTrack: options.allowAdultTrack })
    ) {
      return false;
    }
    return true;
  });
  const anchorById = new Map(keptAnchors.map((a) => [a.spanId, a]));
  const keptCandidates = result.candidates.filter((cand) => {
    const anchor = anchorById.get(cand.spanId);
    if (!anchor) return false;
    if (isHardcodedOfflineTemplateCandidate(cand.replacementText, anchor.originalText)) {
      return false;
    }
    return true;
  });
  return {
    ...result,
    anchors: keptAnchors,
    candidates: keptCandidates,
  };
}

function codePointLen(text: string): number {
  return Array.from(text).length;
}

export function countPlatformRedlineHits(
  text: string,
  strictness: AuditRescueStrictness,
  extraKeywords: readonly string[] = [],
  options: { allowAdultTrack?: boolean } = {},
): string[] {
  const explicitSet = new Set(extraKeywords.map((kw) => kw.trim()).filter(Boolean));
  const matched: string[] = [];
  for (const item of REDLINE_SUBSTITUTION_TABLE) {
    if (item.strictOnly && strictness !== 'strict_jjwxc_like') continue;
    if (text.includes(item.term)) {
      matched.push(item.term);
    }
  }
  for (const kw of extraKeywords) {
    const clean = kw.trim();
    if (clean && text.includes(clean) && !matched.includes(clean)) {
      matched.push(clean);
    }
  }
  if (
    matched.length > 0 &&
    matched.every((term) => term === '喘息') &&
    !explicitSet.has('喘息') &&
    isBenignBreathContext(text, { allowAdultTrack: options.allowAdultTrack })
  ) {
    return [];
  }
  return matched;
}

function calibrateCandidateLength(
  candidate: string,
  originalLen: number,
  bannedTerms: readonly string[],
): string {
  let out = candidate;
  for (const term of bannedTerms) {
    if (term && out.includes(term)) {
      // Never inject unrelated romance boilerplate; leave banned term check to residualHits.
      return candidate;
    }
  }

  const maxTarget = Math.floor(originalLen * 1.12);
  const curLen = codePointLen(out);
  if (curLen > maxTarget && maxTarget >= 4) {
    const trailingPunct = /[。！？…]$/.exec(out)?.[0] ?? '';
    const keepCount = Math.max(4, maxTarget - (trailingPunct ? 1 : 0));
    out = `${Array.from(out).slice(0, keepCount).join('')}${trailingPunct}`;
  }

  return out;
}

/**
 * Deterministic local Audit-Rescue anchor detector & dual-strategy candidate generator.
 * Guarantees 0 byte diff outside anchors and `[0.85, 1.15]` word-count conservation.
 */
export function buildLocalAuditRescueResult(input: {
  chapterId: string;
  manuscriptText: string;
  platformRejectionReason?: string;
  extraKeywordsInput?: string;
  projectBannedWords?: readonly string[];
  strictnessLevel: AuditRescueStrictness;
  allowAdultTrack?: boolean;
}): AuditRescueResult {
  const {
    chapterId,
    manuscriptText,
    platformRejectionReason,
    extraKeywordsInput = '',
    projectBannedWords,
    strictnessLevel,
    allowAdultTrack,
  } = input;

  const extraKeywords = mergeAuditRescueKeywords(
    platformRejectionReason,
    extraKeywordsInput,
    projectBannedWords,
  );
  const anchors: AuditRescueAnchorSpan[] = [];
  const fmLen = splitFrontmatter(manuscriptText).frontmatter?.length ?? 0;
  // Split manuscript body (skipping leading YAML frontmatter) into sentence/clause spans with exact UTF-16 offsets
  const sentenceRegex = /[^。！？!?\n]+[。！？!?]?/g;
  let match: RegExpExecArray | null;
  let spanCounter = 0;
  const paraMatch = platformRejectionReason?.match(/第\s*(\d+)\s*段/);
  const targetParaIndex = paraMatch ? Number(paraMatch[1]) - 1 : -1;
  const paragraphs: Array<{ start: number; end: number; text: string }> = [];
  if (targetParaIndex >= 0) {
    let cursor = fmLen;
    for (const block of manuscriptText.slice(fmLen).split(/(\n+)/)) {
      const len = block.length;
      if (block.trim() && !block.trim().startsWith('#')) {
        paragraphs.push({ start: cursor, end: cursor + len, text: block });
      }
      cursor += len;
    }
  }
  sentenceRegex.lastIndex = fmLen;
  while ((match = sentenceRegex.exec(manuscriptText)) !== null) {
    const rawSentence = match[0];
    const trimmedCheck = rawSentence.trim();
    if (!trimmedCheck || trimmedCheck.startsWith('#')) continue;

    const startOffset = match.index;
    const endOffset = startOffset + rawSentence.length;
    const hits = countPlatformRedlineHits(rawSentence, strictnessLevel, extraKeywords, {
      allowAdultTrack,
    });

    const inFlaggedParagraph =
      targetParaIndex >= 0 &&
      paragraphs[targetParaIndex] !== undefined &&
      startOffset >= paragraphs[targetParaIndex]!.start &&
      endOffset <= paragraphs[targetParaIndex]!.end;

    if (hits.length > 0 || (inFlaggedParagraph && anchors.length === 0)) {
      spanCounter += 1;
      anchors.push({
        spanId: `anchor-${spanCounter}`,
        startOffset,
        endOffset,
        originalText: rawSentence,
        riskLevel: hits.length >= 2 ? 'high_redline' : 'medium_review_risk',
        matchedTerms: hits.length > 0 ? hits : [platformRejectionReason?.trim() || '段落卡审'],
        reason: platformRejectionReason?.trim() || undefined,
      });
    }
  }

  const allBannedTerms = [
    ...REDLINE_SUBSTITUTION_TABLE.filter(
      (r) => !r.strictOnly || strictnessLevel === 'strict_jjwxc_like',
    ).map((r) => r.term),
    ...extraKeywords,
  ];

  const candidates: AuditRescueCandidate[] = [];
  for (const anchor of anchors) {
    const origLen = Math.max(1, codePointLen(anchor.originalText));
    let imgText = anchor.originalText;
    let dispText = anchor.originalText;
    let lexiconMatched = false;

    // Sort longest terms first to prevent partial-substring collisions
    const activeRules = [...REDLINE_SUBSTITUTION_TABLE]
      .filter((r) => !r.strictOnly || strictnessLevel === 'strict_jjwxc_like')
      .sort((a, b) => b.term.length - a.term.length);

    for (const rule of activeRules) {
      if (imgText.includes(rule.term)) {
        imgText = imgText.split(rule.term).join(rule.imagerySub);
        lexiconMatched = true;
      }
      if (dispText.includes(rule.term)) {
        dispText = dispText.split(rule.term).join(rule.displacementSub);
        lexiconMatched = true;
      }
    }

    // Never fabricate unrelated romance prose for paragraph-only or unknown custom keyword hits;
    // omit candidates so the drawer surfaces read-only advisory guidance + locate / AI rewrite.
    const hasUnmappedExtraKeyword = extraKeywords.some(
      (kw) => kw && anchor.originalText.includes(kw) && imgText.includes(kw),
    );
    if (!lexiconMatched || hasUnmappedExtraKeyword) {
      continue;
    }

    const calibratedImg = calibrateCandidateLength(imgText, origLen, allBannedTerms);
    const calibratedDisp = calibrateCandidateLength(dispText, origLen, allBannedTerms);

    const imgHitsAfter = countPlatformRedlineHits(calibratedImg, strictnessLevel, extraKeywords, {
      allowAdultTrack,
    }).length;
    const dispHitsAfter = countPlatformRedlineHits(calibratedDisp, strictnessLevel, extraKeywords, {
      allowAdultTrack,
    }).length;

    if (calibratedImg !== anchor.originalText) {
      candidates.push({
        candidateId: `${anchor.spanId}-imagery`,
        spanId: anchor.spanId,
        strategy: 'imagery_metaphor',
        replacementText: calibratedImg,
        lengthRatio: Number((codePointLen(calibratedImg) / origLen).toFixed(3)),
        redlineHitsAfter: imgHitsAfter,
      });
    }

    if (calibratedDisp !== anchor.originalText) {
      candidates.push({
        candidateId: `${anchor.spanId}-displacement`,
        spanId: anchor.spanId,
        strategy: 'safe_zone_displacement',
        replacementText: calibratedDisp,
        lengthRatio: Number((codePointLen(calibratedDisp) / origLen).toFixed(3)),
        redlineHitsAfter: dispHitsAfter,
      });
    }
  }

  return sanitizeAuditRescueResult(
    {
      chapterId,
      anchors,
      candidates,
      preAuditUncutSnapshotSaved: false,
    },
    { explicitKeywords: extraKeywords, allowAdultTrack },
  );
}

/**
 * Pure splice helper: replaces ONLY `[startOffset, endOffset)` anchor ranges,
 * keeping every single UTF-8 byte outside anchors 100% untouched.
 */
export function spliceAuditRescueReplacements(
  beforeText: string,
  anchors: readonly AuditRescueAnchorSpan[],
  selectedBySpanId: Readonly<Record<string, AuditRescueCandidate | undefined>>,
): string {
  if (anchors.length === 0) return beforeText;
  const sorted = [...anchors].sort((a, b) => a.startOffset - b.startOffset);
  let out = '';
  let cursor = 0;
  for (const anchor of sorted) {
    out += beforeText.slice(cursor, anchor.startOffset);
    const chosen = selectedBySpanId[anchor.spanId];
    out += chosen ? chosen.replacementText : anchor.originalText;
    cursor = anchor.endOffset;
  }
  out += beforeText.slice(cursor);
  return out;
}

export interface LoadedPreAuditUncutSnapshot {
  content: string;
  snapshotRef?: string;
}

/**
 * Pure post-single-apply offset rebase: removes the applied anchor and shifts
 * downstream anchor offsets by length delta, verifying each remaining anchor
 * still slices cleanly from `nextManuscriptText`. Returns null when an offset
 * overlaps or drifts so the caller immediately triggers a full rescan.
 */
export function rebaseAuditRescueAfterSingleApply(
  current: AuditRescueResult,
  appliedSpanId: string,
  replacementText: string,
  nextManuscriptText: string,
): AuditRescueResult | null {
  const applied = current.anchors.find((a) => a.spanId === appliedSpanId);
  if (!applied) return current;
  const delta = replacementText.length - (applied.endOffset - applied.startOffset);
  const rebasedAnchors: AuditRescueAnchorSpan[] = [];
  for (const anchor of current.anchors) {
    if (anchor.spanId === appliedSpanId) continue;
    let startOffset = anchor.startOffset;
    let endOffset = anchor.endOffset;
    if (anchor.startOffset >= applied.endOffset) {
      startOffset += delta;
      endOffset += delta;
    } else if (anchor.endOffset > applied.startOffset) {
      return null;
    }
    if (
      startOffset < 0 ||
      endOffset > nextManuscriptText.length ||
      nextManuscriptText.slice(startOffset, endOffset) !== anchor.originalText
    ) {
      return null;
    }
    rebasedAnchors.push({ ...anchor, startOffset, endOffset });
  }
  return {
    ...current,
    anchors: rebasedAnchors,
    candidates: current.candidates.filter((c) => c.spanId !== appliedSpanId),
  };
}

interface SnapshotDirEntryLike {
  name?: string;
  path?: string;
  isDir?: boolean;
  children?: SnapshotDirEntryLike[];
}

function collectSnapshotFiles(
  entries: unknown,
  baseDir: string,
  out: Array<{ name: string; path: string }>,
): void {
  if (!Array.isArray(entries)) return;
  for (const raw of entries) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as SnapshotDirEntryLike;
    if (item.children && Array.isArray(item.children)) {
      collectSnapshotFiles(item.children, baseDir, out);
    }
    if (item.isDir) continue;
    const name = typeof item.name === 'string' ? item.name : '';
    const itemPath =
      typeof item.path === 'string' && item.path.length > 0
        ? normalizePath(item.path)
        : name
          ? `${baseDir}/${name}`
          : '';
    if (name && itemPath) {
      out.push({ name, path: itemPath });
    }
  }
}

export async function readLatestPreAuditUncutSnapshot(
  projectPath: string | null,
  chapterId: string,
): Promise<LoadedPreAuditUncutSnapshot | null> {
  if (!chapterId) return null;
  const desktop = typeof window !== 'undefined' ? window.closureDesktop : undefined;
  const normProj = projectPath ? normalizePath(projectPath) : null;
  const safeStem = chapterId.replace(/[^a-zA-Z0-9_-]/g, '_');

  // 1. Primary unified backend disk location: `.closure/snapshots/pre_audit_uncut/<safeStem>-<stamp>.md`
  if (
    normProj &&
    typeof desktop?.fs?.readDirectory === 'function' &&
    typeof desktop?.fs?.readFile === 'function'
  ) {
    const snapshotDir = `${normProj}/.closure/snapshots/pre_audit_uncut`;
    try {
      const entries = await desktop.fs.readDirectory(snapshotDir, 1);
      const files: Array<{ name: string; path: string }> = [];
      collectSnapshotFiles(entries, snapshotDir, files);
      const matching = files
        .filter((f) => {
          if (!f.name.endsWith('.md')) return false;
          return (
            f.name.startsWith(`${safeStem}-`) ||
            f.name.startsWith(`${chapterId}-`) ||
            f.name === `${safeStem}.md` ||
            f.name === `${chapterId}.md`
          );
        })
        .sort((a, b) => b.name.localeCompare(a.name));
      for (const candidate of matching) {
        try {
          const content = await desktop.fs.readFile(candidate.path);
          if (typeof content === 'string' && content.length > 0) {
            return {
              content,
              snapshotRef: `.closure/snapshots/pre_audit_uncut/${candidate.name}`,
            };
          }
        } catch {
          // Try next older snapshot or fallback
        }
      }
    } catch {
      // Directory may not exist yet before first snapshot
    }
  }

  // 2. LocalStorage snapshot record (with disk ref or inline uncut content)
  try {
    const raw = readTypedStorage(
      STORAGE_KEYS.writingPreAuditSnapshot(projectPath ?? 'local', chapterId),
    );
    if (raw) {
      const parsed = JSON.parse(raw) as { snapshotRef?: unknown; uncutContent?: unknown };
      const ref = typeof parsed.snapshotRef === 'string' ? parsed.snapshotRef : undefined;
      if (ref && normProj && typeof desktop?.fs?.readFile === 'function') {
        try {
          const diskContent = await desktop.fs.readFile(`${normProj}/${ref}`);
          if (typeof diskContent === 'string' && diskContent.length > 0) {
            return { content: diskContent, snapshotRef: ref };
          }
        } catch {
          // Fall through to inline cached content
        }
      }
      if (typeof parsed.uncutContent === 'string' && parsed.uncutContent.length > 0) {
        return { content: parsed.uncutContent, ...(ref ? { snapshotRef: ref } : {}) };
      }
    }
  } catch {
    // Ignore malformed/blocked storage
  }

  // 3. Legacy fallback path (`chapters/.snapshots/<chapterId>.pre_audit_uncut.md`)
  if (normProj && typeof desktop?.fs?.readFile === 'function') {
    const legacyRel = `chapters/.snapshots/${chapterId}.pre_audit_uncut.md`;
    try {
      const legacyContent = await desktop.fs.readFile(`${normProj}/${legacyRel}`);
      if (typeof legacyContent === 'string' && legacyContent.length > 0) {
        return { content: legacyContent, snapshotRef: legacyRel };
      }
    } catch {
      // Ignore missing legacy snapshot
    }
  }

  return null;
}

const RESCUE_DRAWER_WIDTH_KEY = STORAGE_KEYS.auditRescueDrawerWidth;
const RESCUE_WIDTH_DEFAULT = 460;
const RESCUE_WIDTH_MIN = 340;
const RESCUE_WIDTH_MAX = 580;

export interface AuditRescueDrawerProps {
  open: boolean;
  onClose: () => void;
  onSelectTab?: (tab: WritingAuxDrawerMode) => void;
  onSwitchToReference?: () => void;
  chapter: ExtendedNovelChapterMeta | null;
  manuscriptPath: string | null;
  reference: ChapterAlignedReferenceResult;
  manuscriptAreaRef?: RefObject<HTMLDivElement | null>;
}

export function AuditRescueDrawer({
  open,
  onClose,
  onSelectTab,
  onSwitchToReference,
  chapter,
  manuscriptPath,
  reference,
  manuscriptAreaRef,
}: AuditRescueDrawerProps) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const currentProject = useAppStore((s) => s.currentProject);
  const activeProjectPath = currentProject?.path ?? null;
  const canonicalProjKey = activeProjectPath ? canonicalProjectPath(activeProjectPath) : '';
  const storeWritingRules = useAppStore((s) =>
    canonicalProjKey ? s.projectWritingRulesByPath?.[canonicalProjKey] : undefined,
  );
  const novelChapters = useAppStore((s) => s.novelChapters) as ExtendedNovelChapterMeta[];
  const openFiles = useAppStore((s) => s.openFiles);
  const { t } = useI18n(resolvedLocale);

  const projectCustomBannedWords = useMemo(() => {
    const fromRef = extractProjectCustomBannedWords(reference.writingRules);
    const fromStore = extractProjectCustomBannedWords(storeWritingRules);
    return Array.from(new Set([...fromRef, ...fromStore]));
  }, [reference.writingRules, storeWritingRules]);
  const projectBannedWordsKey = projectCustomBannedWords.join('\u0001');

  const { width, dragging, handleResizePointerDown, handleResizeKeyDown } = useAuxDrawerResize(
    RESCUE_DRAWER_WIDTH_KEY,
    RESCUE_WIDTH_DEFAULT,
    RESCUE_WIDTH_MIN,
    RESCUE_WIDTH_MAX,
  );
  const [rejectionReason, setRejectionReason] = useState('');
  const [keywordsInput, setKeywordsInput] = useState('');
  const [strictness, setStrictness] = useState<AuditRescueStrictness>('standard_platform');
  const [preserveWordCount, setPreserveWordCount] = useState(true);
  const [rescueResult, setRescueResult] = useState<AuditRescueResult | null>(null);
  const [manualIntervention, setManualIntervention] = useState<{
    required: boolean;
    notice?: string;
  } | null>(null);
  const [selectedCandidateIds, setSelectedCandidateIds] = useState<Record<string, string>>({});
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [latestSnapshot, setLatestSnapshot] = useState<LoadedPreAuditUncutSnapshot | null>(null);
  const [savedBonusChapter, setSavedBonusChapter] = useState<ExtendedNovelChapterMeta | null>(null);
  const sessionSnapshotRef = useRef<{ chapterId: string; snapshotRef: string } | null>(null);
  const sessionFullOriginRef = useRef<{
    chapterId: string;
    uncutText: string;
    anchors: AuditRescueAnchorSpan[];
  } | null>(null);

  useAuxDrawerEscapeClose(open, onClose);

  const manuscriptText = useMemo(() => {
    if (!manuscriptPath) return '';
    const norm = canonicalProjectPath(manuscriptPath);
    return openFiles.find((f) => canonicalProjectPath(f.path) === norm)?.content ?? '';
  }, [manuscriptPath, openFiles]);

  const getCurrentManuscriptText = useCallback(() => {
    if (!manuscriptPath) return '';
    flushPendingEditorContent();
    const norm = canonicalProjectPath(manuscriptPath);
    return (
      useAppStore.getState().openFiles.find((f) => canonicalProjectPath(f.path) === norm)
        ?.content ?? ''
    );
  }, [manuscriptPath]);

  const projectHasInterludeBonus = useMemo(
    () => novelChapters.some((ch) => ch.chapterKind === 'interlude_bonus'),
    [novelChapters],
  );
  const allowUnlockedInterludeBonus = useMemo(
    () =>
      shouldAllowUnlockedInterludeBonus({
        bookDistributionProfile: reference.writingRules.bookDistributionProfile,
        currentProject: currentProject as Parameters<
          typeof shouldAllowUnlockedInterludeBonus
        >[0]['currentProject'],
        dualTrackSanitizedActive: reference.dualTrackSanitizedActive,
        hasExistingBonusChapter: Boolean(savedBonusChapter) || projectHasInterludeBonus,
      }),
    [
      reference.writingRules.bookDistributionProfile,
      reference.dualTrackSanitizedActive,
      currentProject,
      savedBonusChapter,
      projectHasInterludeBonus,
    ],
  );

  const scanSeqRef = useRef(0);
  const lastOpenedChapterKeyRef = useRef<string | null>(null);

  const runScan = useCallback(
    async (
      overrideText?: string,
      overrideOptions?: {
        rejectionReason?: string;
        keywordsInput?: string;
        strictness?: AuditRescueStrictness;
        preserveWordCount?: boolean;
      },
    ) => {
      if (!chapter) return;
      const seq = ++scanSeqRef.current;
      setErrorBanner(null);

      const effectiveRejectionReason = overrideOptions?.rejectionReason ?? rejectionReason;
      const effectiveKeywordsInput = overrideOptions?.keywordsInput ?? keywordsInput;
      const effectiveStrictness = overrideOptions?.strictness ?? strictness;
      const effectivePreserveWordCount = overrideOptions?.preserveWordCount ?? preserveWordCount;

      const textToScan = overrideText ?? getCurrentManuscriptText();
      const extraKeywords = mergeAuditRescueKeywords(
        effectiveRejectionReason,
        effectiveKeywordsInput,
        projectCustomBannedWords,
      );
      let resolvedResult: AuditRescueResult | null = null;
      let resolvedManualIntervention: { required: boolean; notice?: string } | null = null;
      let explicitScanError: string | null = null;

      if (activeProjectPath && typeof window !== 'undefined' && window.closureDesktop) {
        const desktop = window.closureDesktop as unknown as Record<string, unknown>;
        const ipcFn =
          (desktop.setting as Record<string, unknown> | undefined)?.runAuditRescue ??
          desktop.auditRescue;
        if (typeof ipcFn === 'function') {
          try {
            const rawRes = await (ipcFn as (req: unknown) => Promise<unknown>)({
              projectPath: activeProjectPath,
              chapterId: chapter.id,
              manuscriptText: textToScan,
              applyToChapter: false,
              saveSnapshot: false,
              platformRejectionReason: effectiveRejectionReason.trim() || undefined,
              platformHitKeywords: extraKeywords,
              manualRanges: [],
              preferredStrategy: 'imagery_metaphor',
              strictnessLevel: effectiveStrictness,
              preserveWordCount: effectivePreserveWordCount,
            });
            const parsedOutcome = parseAuditRescueIpcResponse({
              rawRes,
              textToScan,
              extraKeywords,
              allowAdultTrack: allowUnlockedInterludeBonus,
              sanitize: sanitizeAuditRescueResult,
              t,
            });
            resolvedResult = parsedOutcome.result;
            resolvedManualIntervention = parsedOutcome.manualIntervention;
            explicitScanError = parsedOutcome.explicitError;
          } catch {
            // Fall back cleanly to deterministic local scanner
          }
        }
      }

      if (seq !== scanSeqRef.current) return;

      if (explicitScanError) {
        setErrorBanner(explicitScanError);
        setRescueResult(null);
        setManualIntervention(null);
        return;
      }

      if (!resolvedResult) {
        resolvedResult = buildLocalAuditRescueResult({
          chapterId: chapter.id,
          manuscriptText: textToScan,
          platformRejectionReason: effectiveRejectionReason,
          extraKeywordsInput: effectiveKeywordsInput,
          projectBannedWords: projectCustomBannedWords,
          strictnessLevel: effectiveStrictness,
          allowAdultTrack: allowUnlockedInterludeBonus,
        });
      }

      setRescueResult(resolvedResult);
      setManualIntervention(resolvedManualIntervention);
      if (
        resolvedResult.anchors.length > 0 &&
        (!sessionSnapshotRef.current || sessionSnapshotRef.current.chapterId !== chapter.id)
      ) {
        sessionFullOriginRef.current = {
          chapterId: chapter.id,
          uncutText: textToScan,
          anchors: resolvedResult.anchors,
        };
      }
      const defaultSelections: Record<string, string> = {};
      for (const anchor of resolvedResult.anchors) {
        const firstCand = resolvedResult.candidates.find((c) => c.spanId === anchor.spanId);
        if (firstCand) {
          defaultSelections[anchor.spanId] = firstCand.candidateId;
        }
      }
      setSelectedCandidateIds(defaultSelections);
    },
    [
      chapter,
      getCurrentManuscriptText,
      rejectionReason,
      keywordsInput,
      activeProjectPath,
      strictness,
      preserveWordCount,
      allowUnlockedInterludeBonus,
      projectCustomBannedWords,
    ],
  );

  // Auto-run initial scan & check latest uncut snapshot whenever drawer opens on a chapter,
  // and rescan cleanly if adult/dual-track eligibility resolves asynchronously after open.
  useEffect(() => {
    if (!open || !chapter) {
      lastOpenedChapterKeyRef.current = null;
      return;
    }
    const chapterKey = `${activeProjectPath ?? ''}::${chapter.id}`;
    const chapterChanged = lastOpenedChapterKeyRef.current !== chapterKey;
    lastOpenedChapterKeyRef.current = chapterKey;

    let cancelled = false;
    if (chapterChanged) {
      setRejectionReason('');
      setKeywordsInput('');
      setStrictness('standard_platform');
      setPreserveWordCount(true);
      setSavedBonusChapter(null);
      sessionSnapshotRef.current = null;
      sessionFullOriginRef.current = null;
      void readLatestPreAuditUncutSnapshot(activeProjectPath, chapter.id).then((snap) => {
        if (!cancelled) setLatestSnapshot(snap);
      });
      void runScan(undefined, {
        rejectionReason: '',
        keywordsInput: '',
        strictness: 'standard_platform',
        preserveWordCount: true,
      });
    } else {
      void runScan();
    }
    return () => {
      cancelled = true;
      scanSeqRef.current += 1;
    };
  }, [open, chapter?.id, activeProjectPath, allowUnlockedInterludeBonus, projectBannedWordsKey]);

  const selectedBySpanId = useMemo(() => {
    const map: Record<string, AuditRescueCandidate | undefined> = {};
    if (!rescueResult) return map;
    for (const anchor of rescueResult.anchors) {
      const cid = selectedCandidateIds[anchor.spanId];
      map[anchor.spanId] =
        rescueResult.candidates.find((c) => c.candidateId === cid) ??
        rescueResult.candidates.find((c) => c.spanId === anchor.spanId);
    }
    return map;
  }, [rescueResult, selectedCandidateIds]);

  const applicableAnchors = useMemo(() => {
    if (!rescueResult) return [];
    return rescueResult.anchors.filter((a) => {
      const chosen = selectedBySpanId[a.spanId];
      return Boolean(
        chosen && !isHardcodedOfflineTemplateCandidate(chosen.replacementText, a.originalText),
      );
    });
  }, [rescueResult, selectedBySpanId]);
  const hasApplicableCandidates = applicableAnchors.length > 0;

  const previewAfterText = useMemo(() => {
    if (!rescueResult || applicableAnchors.length === 0) return manuscriptText;
    return spliceAuditRescueReplacements(manuscriptText, applicableAnchors, selectedBySpanId);
  }, [manuscriptText, rescueResult, applicableAnchors, selectedBySpanId]);

  const guardReport = useMemo<AuditRescueGuardReport | null>(() => {
    if (!rescueResult || applicableAnchors.length === 0) return null;
    const anchorPatches = applicableAnchors.map((a) => ({
      startOffset: a.startOffset,
      endOffset: a.endOffset,
      replacementText: selectedBySpanId[a.spanId]?.replacementText ?? a.originalText,
    }));
    return validateAuditRescueRevision({
      beforeText: manuscriptText,
      afterText: previewAfterText,
      anchors: anchorPatches,
      preserveWordCount,
      lengthRatioBounds: [
        AUDIT_RESCUE_GUARD_THRESHOLDS.VIP_LENGTH_RATIO_MIN,
        AUDIT_RESCUE_GUARD_THRESHOLDS.VIP_LENGTH_RATIO_MAX,
      ],
    });
  }, [
    rescueResult,
    applicableAnchors,
    manuscriptText,
    previewAfterText,
    selectedBySpanId,
    preserveWordCount,
  ]);

  const totalRemainingRedlines = useMemo(() => {
    if (!rescueResult || applicableAnchors.length === 0) return 0;
    return applicableAnchors.reduce(
      (sum, a) => sum + (selectedBySpanId[a.spanId]?.redlineHitsAfter ?? 0),
      0,
    );
  }, [rescueResult, applicableAnchors, selectedBySpanId]);

  const targetInterludeDisplay = useMemo(() => {
    const baseOrd = reference.chapterInfo?.mainlineOrdinal ?? (chapter ? chapter.sortOrder + 1 : 1);
    return computeNextInterludeDisplayNumber(
      novelChapters,
      baseOrd,
      reference.writingRules.bookDistributionProfile,
    );
  }, [
    novelChapters,
    reference.chapterInfo?.mainlineOrdinal,
    chapter,
    reference.writingRules.bookDistributionProfile,
  ]);

  const lockedPreviewChunks = useMemo(() => {
    if (!rescueResult || rescueResult.anchors.length === 0) return [];
    const sorted = [...rescueResult.anchors].sort((a, b) => a.startOffset - b.startOffset);
    const chunks: Array<{ kind: 'locked' | 'anchor'; text: string; spanId?: string }> = [];
    let cursor = 0;
    for (const anchor of sorted) {
      if (anchor.startOffset > cursor) {
        chunks.push({
          kind: 'locked',
          text: manuscriptText.slice(cursor, anchor.startOffset),
        });
      }
      chunks.push({
        kind: 'anchor',
        text: manuscriptText.slice(anchor.startOffset, anchor.endOffset),
        spanId: anchor.spanId,
      });
      cursor = anchor.endOffset;
    }
    if (cursor < manuscriptText.length) {
      chunks.push({
        kind: 'locked',
        text: manuscriptText.slice(cursor),
      });
    }
    return chunks;
  }, [rescueResult, manuscriptText]);

  const effectiveChapterInfo = useMemo<ChapterPositionInfo | null>(
    () =>
      resolveEffectiveAuditChapterInfo(
        chapter,
        reference.chapterInfo,
        reference.writingRules.bookDistributionProfile,
      ),
    [chapter, reference.chapterInfo, reference.writingRules.bookDistributionProfile],
  );

  const existingBonusChapter = useMemo(() => {
    if (!chapter) return null;
    const effectiveMainlineId =
      effectiveChapterInfo?.chapterKind === 'mainline'
        ? chapter.id
        : (chapter.sourceMainlineChapterId ?? chapter.id);
    return (
      savedBonusChapter ??
      novelChapters.find(
        (ch) =>
          ch.chapterKind === 'interlude_bonus' &&
          (ch.sourceMainlineChapterId === effectiveMainlineId ||
            ch.displayNumber === targetInterludeDisplay),
      ) ??
      null
    );
  }, [
    chapter,
    effectiveChapterInfo?.chapterKind,
    novelChapters,
    targetInterludeDisplay,
    savedBonusChapter,
  ]);

  const savePreAuditUncutSnapshot = useCallback(
    async (uncutSourceText: string): Promise<string> => {
      if (!chapter) return '';
      let snapshotRel = `chapters/.snapshots/${chapter.id}.pre_audit_uncut.md`;
      let savedViaShellIpc = false;
      if (activeProjectPath && typeof window !== 'undefined' && window.closureDesktop) {
        const desktop = window.closureDesktop as unknown as Record<string, unknown>;
        const ipcFn =
          (desktop.setting as Record<string, unknown> | undefined)?.runAuditRescue ??
          desktop.auditRescue;
        if (typeof ipcFn === 'function') {
          try {
            const snapRes = await (ipcFn as (req: unknown) => Promise<unknown>)({
              projectPath: activeProjectPath,
              chapterId: chapter.id,
              manuscriptText: uncutSourceText,
              applyToChapter: false,
              saveSnapshot: true,
              platformRejectionReason: rejectionReason.trim() || undefined,
              platformHitKeywords: mergeAuditRescueKeywords(
                rejectionReason,
                keywordsInput,
                projectCustomBannedWords,
              ),
              manualRanges: [],
              preferredStrategy: 'imagery_metaphor',
              strictnessLevel: strictness,
              preserveWordCount,
            });
            const parsedSnap = auditRescueResultSchema.safeParse(snapRes);
            if (parsedSnap.success && parsedSnap.data.preAuditUncutSnapshotSaved) {
              savedViaShellIpc = true;
              if (parsedSnap.data.snapshotRef) {
                snapshotRel = parsedSnap.data.snapshotRef;
              }
            }
          } catch {
            // Fall back to direct snapshot write below
          }
        }
      }

      writeTypedStorage(
        STORAGE_KEYS.writingPreAuditSnapshot(activeProjectPath ?? 'local', chapter.id),
        JSON.stringify({
          chapterId: chapter.id,
          savedAt: new Date().toISOString(),
          snapshotRef: snapshotRel,
          uncutContent: uncutSourceText,
        }),
      );

      if (
        !savedViaShellIpc &&
        activeProjectPath &&
        typeof window.closureDesktop?.fs?.writeFile === 'function'
      ) {
        const fullSnapPath = `${normalizePath(activeProjectPath)}/${snapshotRel}`;
        try {
          if (typeof window.closureDesktop.fs.createEntry === 'function') {
            await window.closureDesktop.fs.createEntry(
              `${normalizePath(activeProjectPath)}/chapters/.snapshots`,
              true,
            );
          }
          await window.closureDesktop.fs.writeFile(fullSnapPath, uncutSourceText);
        } catch {
          // Keep localStorage snapshot when mock writeFile does not write hidden folders
        }
      }

      setLatestSnapshot({ content: uncutSourceText, snapshotRef: snapshotRel });
      return snapshotRel;
    },
    [
      chapter,
      activeProjectPath,
      rejectionReason,
      keywordsInput,
      strictness,
      preserveWordCount,
      projectCustomBannedWords,
    ],
  );

  const handleSaveOriginalToBonus = useCallback(async () => {
    if (!chapter || !effectiveChapterInfo) {
      return;
    }
    let extracted = '';
    const snap =
      latestSnapshot ?? (await readLatestPreAuditUncutSnapshot(activeProjectPath, chapter.id));
    if (snap?.content && latestSnapshot?.content !== snap.content) {
      setLatestSnapshot(snap);
    }
    const originRecord =
      sessionFullOriginRef.current?.chapterId === chapter.id ? sessionFullOriginRef.current : null;
    const hasPartialEditsInSession = sessionSnapshotRef.current?.chapterId === chapter.id;

    if (
      snap?.content &&
      (hasPartialEditsInSession ||
        !rescueResult ||
        rescueResult.anchors.length === 0 ||
        snap.content !== manuscriptText)
    ) {
      if (originRecord && originRecord.anchors.length > 0 && hasPartialEditsInSession) {
        extracted = originRecord.anchors.map((a) => a.originalText.trim()).join('\n\n');
      } else {
        extracted = splitFrontmatter(snap.content).body.trim() || snap.content.trim();
      }
    } else if (originRecord && originRecord.anchors.length > (rescueResult?.anchors.length ?? 0)) {
      extracted = originRecord.anchors.map((a) => a.originalText.trim()).join('\n\n');
    } else if (rescueResult && rescueResult.anchors.length > 0) {
      extracted = rescueResult.anchors.map((a) => a.originalText.trim()).join('\n\n');
    } else if (snap?.content) {
      extracted = splitFrontmatter(snap.content).body.trim() || snap.content.trim();
    }
    if (!extracted.trim()) {
      setErrorBanner(t('auditRescue.snapshotMissingBanner'));
      return;
    }
    const saved = await insertOrAppendInterludeBonusDraft({
      sourceChapter: chapter,
      sourceChapterInfo: effectiveChapterInfo,
      bookProfile: reference.writingRules.bookDistributionProfile,
      seedBodyText: extracted,
      appendToExistingIfPresent: false,
      activateChapter: false,
    });
    setSavedBonusChapter(saved.chapter);
    setErrorBanner(null);
    const msg = t('auditRescue.bonusSavedBanner', {
      title: saved.chapter.title,
      displayNumber: saved.displayNumber,
    });
    useToastStore.getState().showToast(msg, 'success');
  }, [
    chapter,
    effectiveChapterInfo,
    reference.writingRules.bookDistributionProfile,
    rescueResult,
    latestSnapshot,
    activeProjectPath,
    t,
  ]);

  const handleJumpToBonus = useCallback(async () => {
    if (!existingBonusChapter) return;
    await openWriting(existingBonusChapter);
    onClose();
  }, [existingBonusChapter, onClose]);

  const handleLocateAnchorInEditor = useCallback(
    (anchor: AuditRescueAnchorSpan) => {
      const targetNeedle = anchor.originalText.trim();
      const area =
        manuscriptAreaRef?.current ??
        (typeof document !== 'undefined'
          ? (document.querySelector('.writing-manuscript-area') as HTMLDivElement | null)
          : null);
      if (area) {
        const textarea = area.querySelector(
          'textarea.code-editor-textarea',
        ) as HTMLTextAreaElement | null;
        if (textarea) {
          const idx = targetNeedle ? textarea.value.indexOf(targetNeedle) : -1;
          const start =
            idx >= 0 ? idx : Math.max(0, Math.min(anchor.startOffset, textarea.value.length));
          const end = Math.min(
            textarea.value.length,
            start + (targetNeedle ? targetNeedle.length : anchor.endOffset - anchor.startOffset),
          );
          textarea.focus();
          textarea.setSelectionRange(start, end);
          textarea.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
          useToastStore.getState().showToast(t('auditRescue.locateInEditorSuccess'), 'info', 2600);
          return;
        }
        const proseRoot = area.querySelector('.ProseMirror');
        if (proseRoot) {
          const shortProbe = Array.from(targetNeedle).slice(0, 18).join('');
          const blocks = Array.from(
            proseRoot.querySelectorAll('p, h1, h2, h3, h4, h5, h6, blockquote, li'),
          );
          const matchedBlock =
            blocks.find((el) => targetNeedle && (el.textContent ?? '').includes(targetNeedle)) ??
            blocks.find((el) => shortProbe && (el.textContent ?? '').includes(shortProbe));
          if (matchedBlock) {
            matchedBlock.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
            matchedBlock.classList.add('audit-locate-flash');
            window.setTimeout(() => {
              matchedBlock.classList.remove('audit-locate-flash');
            }, 2400);
            useToastStore
              .getState()
              .showToast(t('auditRescue.locateInEditorSuccess'), 'info', 2600);
            return;
          }
        }
      }
      useAppStore.getState().requestFind('find');
      useToastStore.getState().showToast(t('auditRescue.locateInEditorFallback'), 'info', 3000);
    },
    [manuscriptAreaRef, t],
  );

  const handleAskAiRewriteAnchor = useCallback(
    (anchor: AuditRescueAnchorSpan) => {
      if (!chapter) return;
      const keywords = anchor.matchedTerms.length > 0 ? anchor.matchedTerms.join('、') : '-';
      const prompt = t('auditRescue.askAiRewriteDraftPrompt', {
        title: chapter.title || chapter.id,
        keywords,
        excerpt: anchor.originalText.trim(),
      });
      const store = useAppStore.getState();
      store.presetDraft(prompt);
      store.setAgentPanelOpen(true);
    },
    [chapter, t],
  );

  const handleApplySingleAnchor = useCallback(
    async (anchor: AuditRescueAnchorSpan) => {
      if (!chapter || !manuscriptPath || !rescueResult) {
        return;
      }
      const chosen = selectedBySpanId[anchor.spanId];
      if (
        !chosen ||
        isHardcodedOfflineTemplateCandidate(chosen.replacementText, anchor.originalText)
      ) {
        setErrorBanner(t('auditRescue.templateBlockedBanner'));
        return;
      }
      const currentText = getCurrentManuscriptText();
      if (
        anchor.startOffset < 0 ||
        anchor.endOffset > currentText.length ||
        currentText.slice(anchor.startOffset, anchor.endOffset) !== anchor.originalText
      ) {
        setErrorBanner(t('auditRescue.anchorNotFoundBanner'));
        await runScan(currentText);
        return;
      }

      const replacementText = chosen.replacementText;
      const nextText =
        currentText.slice(0, anchor.startOffset) +
        replacementText +
        currentText.slice(anchor.endOffset);
      const singleGuard = validateAuditRescueRevision({
        beforeText: currentText,
        afterText: nextText,
        anchors: [
          {
            startOffset: anchor.startOffset,
            endOffset: anchor.endOffset,
            replacementText,
          },
        ],
        preserveWordCount,
        lengthRatioBounds: [
          AUDIT_RESCUE_GUARD_THRESHOLDS.VIP_LENGTH_RATIO_MIN,
          AUDIT_RESCUE_GUARD_THRESHOLDS.VIP_LENGTH_RATIO_MAX,
        ],
      });
      if (!singleGuard.passed) {
        setErrorBanner(t('auditRescue.guardBlockedBanner'));
        return;
      }

      const existingSessionRef =
        sessionSnapshotRef.current?.chapterId === chapter.id
          ? sessionSnapshotRef.current.snapshotRef
          : null;
      if (!existingSessionRef) {
        sessionFullOriginRef.current = {
          chapterId: chapter.id,
          uncutText: currentText,
          anchors:
            sessionFullOriginRef.current?.chapterId === chapter.id &&
            sessionFullOriginRef.current.anchors.length >= rescueResult.anchors.length
              ? sessionFullOriginRef.current.anchors
              : rescueResult.anchors,
        };
      }
      const snapshotRef = existingSessionRef ?? (await savePreAuditUncutSnapshot(currentText));
      sessionSnapshotRef.current = { chapterId: chapter.id, snapshotRef };

      const store = useAppStore.getState();
      store.updateFileContent(manuscriptPath, nextText);
      if (typeof window.closureDesktop?.fs?.writeFile === 'function') {
        try {
          await store.saveFile(manuscriptPath);
        } catch {
          // Unsaved buffer already holds the updated text
        }
      }
      void store.refreshStaleChapters?.();

      setErrorBanner(null);
      const rebased = rebaseAuditRescueAfterSingleApply(
        rescueResult,
        anchor.spanId,
        replacementText,
        nextText,
      );
      if (rebased && rebased.anchors.length > 0) {
        setRescueResult(rebased);
        setSelectedCandidateIds((prev) => {
          const next = { ...prev };
          delete next[anchor.spanId];
          return next;
        });
      } else {
        await runScan(nextText);
      }

      useToastStore
        .getState()
        .showToast(t('auditRescue.applySingleSuccessBanner', { snapshotRef }), 'success');
    },
    [
      chapter,
      manuscriptPath,
      rescueResult,
      getCurrentManuscriptText,
      selectedBySpanId,
      preserveWordCount,
      latestSnapshot,
      savePreAuditUncutSnapshot,
      runScan,
      t,
    ],
  );

  const handleApplyRescue = useCallback(async () => {
    if (!chapter || !manuscriptPath || !rescueResult || applicableAnchors.length === 0) {
      if (rescueResult && rescueResult.anchors.length > 0 && applicableAnchors.length === 0) {
        setErrorBanner(t('auditRescue.templateBlockedBanner'));
      }
      return;
    }
    const currentText = getCurrentManuscriptText();
    const validAgainstCurrent = applicableAnchors.every(
      (a) =>
        a.startOffset >= 0 &&
        a.endOffset <= currentText.length &&
        currentText.slice(a.startOffset, a.endOffset) === a.originalText,
    );
    if (!validAgainstCurrent) {
      setErrorBanner(t('auditRescue.anchorNotFoundBanner'));
      await runScan(currentText);
      return;
    }

    const nextText = spliceAuditRescueReplacements(
      currentText,
      applicableAnchors,
      selectedBySpanId,
    );
    const liveGuard = validateAuditRescueRevision({
      beforeText: currentText,
      afterText: nextText,
      anchors: applicableAnchors.map((a) => ({
        startOffset: a.startOffset,
        endOffset: a.endOffset,
        replacementText: selectedBySpanId[a.spanId]?.replacementText ?? a.originalText,
      })),
      preserveWordCount,
      lengthRatioBounds: [
        AUDIT_RESCUE_GUARD_THRESHOLDS.VIP_LENGTH_RATIO_MIN,
        AUDIT_RESCUE_GUARD_THRESHOLDS.VIP_LENGTH_RATIO_MAX,
      ],
    });
    if (!liveGuard.passed) {
      setErrorBanner(t('auditRescue.guardBlockedBanner'));
      return;
    }

    // 1. Preserve original uncut snapshot across partial single-anchor edits + full batch apply
    const existingSessionRef =
      sessionSnapshotRef.current?.chapterId === chapter.id
        ? sessionSnapshotRef.current.snapshotRef
        : null;
    if (!existingSessionRef) {
      sessionFullOriginRef.current = {
        chapterId: chapter.id,
        uncutText: currentText,
        anchors:
          sessionFullOriginRef.current?.chapterId === chapter.id &&
          sessionFullOriginRef.current.anchors.length >= rescueResult.anchors.length
            ? sessionFullOriginRef.current.anchors
            : rescueResult.anchors,
      };
    }
    const snapshotRel = existingSessionRef ?? (await savePreAuditUncutSnapshot(currentText));
    sessionSnapshotRef.current = { chapterId: chapter.id, snapshotRef: snapshotRel };

    // 2. Apply strictly anchor-bounded replacement to open manuscript
    const store = useAppStore.getState();
    store.updateFileContent(manuscriptPath, nextText);
    if (typeof window.closureDesktop?.fs?.writeFile === 'function') {
      try {
        await store.saveFile(manuscriptPath);
      } catch {
        // Unsaved buffer already holds the updated text
      }
    }
    void store.refreshStaleChapters?.();

    setErrorBanner(null);
    await runScan(nextText);
    const msg = t('auditRescue.snapshotSavedBanner', { snapshotRef: snapshotRel });
    useToastStore.getState().showToast(msg, 'success');
  }, [
    chapter,
    manuscriptPath,
    rescueResult,
    applicableAnchors,
    getCurrentManuscriptText,
    selectedBySpanId,
    preserveWordCount,
    savePreAuditUncutSnapshot,
    runScan,
    t,
  ]);

  const retainedChapterRef = useRef<ExtendedNovelChapterMeta | null>(chapter);
  if (chapter) retainedChapterRef.current = chapter;
  const displayChapter = chapter ?? retainedChapterRef.current;
  const isVisible = Boolean(open && chapter);

  if (!displayChapter) return null;

  const strategyTitle = (strategy: AuditRescueStrategy) => {
    switch (strategy) {
      case 'imagery_metaphor':
        return t('auditRescue.strategyImageryTitle');
      case 'safe_zone_displacement':
        return t('auditRescue.strategyDisplacementTitle');
      case 'curtain_montage':
        return t('auditRescue.strategyCurtainTitle');
      case 'violence_sensitive_soft':
        return t('auditRescue.strategyViolenceSoftTitle');
    }
  };

  const strategyDesc = (strategy: AuditRescueStrategy) => {
    if (strategy === 'imagery_metaphor') return t('auditRescue.strategyImageryDesc');
    if (strategy === 'safe_zone_displacement') return t('auditRescue.strategyDisplacementDesc');
    return '';
  };

  return (
    <SlideIn visible={isVisible} from="right" unmountOnExit>
      <aside
        className={`closure-detail-pane writing-aux-drawer audit-rescue-drawer${dragging ? ' is-resizing' : ''}`}
        style={
          { width: `${width}px`, '--closure-detail-pane-width': `${width}px` } as CSSProperties
        }
        aria-label={t('auditRescue.drawerAriaLabel')}
        data-testid="audit-rescue-drawer"
        inert={!isVisible}
        aria-hidden={!isVisible || undefined}
      >
        <div
          className="writing-ref-resize-handle"
          role="separator"
          tabIndex={0}
          aria-orientation="vertical"
          aria-label={t('writing.header.resizeAuxDrawer')}
          aria-valuemin={RESCUE_WIDTH_MIN}
          aria-valuemax={RESCUE_WIDTH_MAX}
          aria-valuenow={width}
          onPointerDown={handleResizePointerDown}
          onKeyDown={handleResizeKeyDown}
        />

        <PanelShell
          as="div"
          surface="layer"
          className="closure-detail-pane__shell writing-aux-drawer__shell"
        >
          <WritingAuxDrawerHeader
            activeTab="rescue"
            canSwitchTab={Boolean(onSelectTab || onSwitchToReference)}
            canRescue={true}
            canReview={Boolean(onSelectTab)}
            onSelectTab={
              onSelectTab ??
              (onSwitchToReference
                ? (tab) => {
                    if (tab === 'reference') onSwitchToReference();
                  }
                : undefined)
            }
            fallbackTitle={t('auditRescue.headerTitle')}
            fallbackIcon="shield"
            closeLabel={t('auditRescue.closeBtn')}
            onClose={onClose}
            className="audit-rescue-header"
          />

          <PanelBody className="closure-detail-pane__body audit-rescue-scroll" stateKey="rescue">
            <p className="audit-rescue-subtitle">
              {t(
                allowUnlockedInterludeBonus
                  ? 'auditRescue.headerSubtitle'
                  : 'auditRescue.headerSubtitleGeneral',
              )}
            </p>
            {/* Input Controls */}
            <section className="audit-rescue-controls">
              <label className="audit-rescue-field">
                <span>{t('auditRescue.rejectionLabel')}</span>
                <Textarea
                  size="small"
                  resize="vertical"
                  rows={2}
                  className="audit-rescue-fluent-textarea"
                  value={rejectionReason}
                  placeholder={t('auditRescue.rejectionPlaceholder')}
                  aria-label={t('auditRescue.rejectionLabel')}
                  data-testid="audit-rejection-input"
                  onChange={(_, data) => setRejectionReason(data.value)}
                />
              </label>

              <div className="audit-rescue-inline-fields">
                <label className="audit-rescue-field">
                  <span>{t('auditRescue.keywordsLabel')}</span>
                  <Input
                    size="small"
                    className="audit-rescue-fluent-input"
                    value={keywordsInput}
                    placeholder={t('auditRescue.keywordsPlaceholder')}
                    aria-label={t('auditRescue.keywordsLabel')}
                    data-testid="audit-keywords-input"
                    onChange={(_, data) => setKeywordsInput(data.value)}
                  />
                </label>

                <label className="audit-rescue-field">
                  <span>{t('auditRescue.strictnessLabel')}</span>
                  <Select
                    size="small"
                    aria-label={t('auditRescue.strictnessLabel')}
                    value={strictness}
                    onChange={(e) => setStrictness(e.target.value as AuditRescueStrictness)}
                  >
                    <option value="standard_platform">{t('auditRescue.strictnessStandard')}</option>
                    <option value="strict_jjwxc_like">{t('auditRescue.strictnessStrict')}</option>
                  </Select>
                </label>
              </div>

              {projectCustomBannedWords.length > 0 && (
                <div
                  className="audit-project-banned-strip"
                  data-testid="audit-project-banned-words"
                >
                  <span className="audit-project-banned-label">
                    {t('auditRescue.projectBannedWordsLabel', {
                      count: projectCustomBannedWords.length,
                    })}
                  </span>
                  <div className="audit-project-banned-chips">
                    {projectCustomBannedWords.slice(0, 20).map((word) => (
                      <span key={word} className="writing-ref-tag" data-project-banned-word={word}>
                        {word}
                      </span>
                    ))}
                    {projectCustomBannedWords.length > 20 && (
                      <span className="writing-ref-tag">
                        +{projectCustomBannedWords.length - 20}
                      </span>
                    )}
                  </div>
                </div>
              )}

              <div className="audit-rescue-actions-top">
                <Checkbox
                  className="audit-rescue-fluent-checkbox"
                  checked={preserveWordCount}
                  label={t('auditRescue.preserveWordCountLabel')}
                  onChange={(_, data) => setPreserveWordCount(Boolean(data.checked))}
                />

                <Button
                  appearance="primary"
                  size="small"
                  data-testid="audit-scan-btn"
                  onClick={() => {
                    void runScan();
                  }}
                >
                  {rescueResult ? t('auditRescue.rescanBtn') : t('auditRescue.scanBtn')}
                </Button>
              </div>
            </section>

            {errorBanner && (
              <MessageBar
                intent="error"
                layout="multiline"
                className="audit-rescue-feedback-bar"
                data-testid="audit-rescue-feedback"
              >
                <MessageBarBody>{errorBanner}</MessageBarBody>
              </MessageBar>
            )}

            {manualIntervention?.required && (
              <MessageBar
                intent="warning"
                layout="multiline"
                className="audit-rescue-feedback-bar"
                data-testid="audit-rescue-manual-intervention"
              >
                <MessageBarBody>
                  <div className="audit-rescue-manual-intervention__content">
                    <strong>{t('auditRescue.manualInterventionTitle')}</strong>
                    <span>
                      {manualIntervention.notice || t('auditRescue.manualInterventionNotice')}
                    </span>
                    <div className="audit-rescue-manual-intervention__actions">
                      <Button
                        appearance="subtle"
                        size="small"
                        icon={<FluentIcon name="refresh" width={14} height={14} />}
                        data-testid="audit-rescue-manual-retry-btn"
                        onClick={() => {
                          void runScan();
                        }}
                      >
                        {t('auditRescue.rescanBtn')}
                      </Button>
                    </div>
                  </div>
                </MessageBarBody>
              </MessageBar>
            )}

            {latestSnapshot && (
              <div className="audit-rescue-snapshot-banner" data-testid="audit-snapshot-banner">
                <span>
                  {t('auditRescue.uncutSnapshotAvailableBadge', {
                    snapshotRef: latestSnapshot.snapshotRef ?? 'pre_audit_uncut',
                  })}
                </span>
              </div>
            )}

            {/* Guard Summary Badges */}
            {rescueResult && rescueResult.anchors.length > 0 && (
              <div className="audit-rescue-guard-strip" data-testid="audit-guard-strip">
                <span className="writing-ref-tag is-accent">
                  {t('auditRescue.anchorCountBadge', { count: rescueResult.anchors.length })}
                </span>

                {guardReport ? (
                  <>
                    <span
                      className={`writing-ref-tag ${
                        guardReport.outsideAnchorZeroDiff ? 'is-success' : 'is-error'
                      }`}
                      data-testid="outside-byte-diff-badge"
                    >
                      {guardReport.outsideAnchorZeroDiff
                        ? t('auditRescue.outsideByteZeroBadge')
                        : t('auditRescue.outsideByteFailBadge', {
                            bytes: guardReport.outsideAnchorByteDiff,
                          })}
                    </span>

                    <span
                      className={`writing-ref-tag ${
                        guardReport.vipLengthRatioPassed ? 'is-success' : 'is-warning'
                      }`}
                      data-testid="vip-length-ratio-badge"
                    >
                      {guardReport.vipLengthRatioPassed
                        ? t('auditRescue.ratioBadgePass', {
                            ratio: guardReport.anchorLengthRatio.toFixed(2),
                          })
                        : t('auditRescue.ratioBadgeWarn', {
                            ratio: guardReport.anchorLengthRatio.toFixed(2),
                          })}
                    </span>

                    {totalRemainingRedlines > 0 && (
                      <span
                        className="writing-ref-tag is-warning"
                        data-testid="redline-rescan-badge"
                      >
                        {t('auditRescue.redlineRemainingBadge', { count: totalRemainingRedlines })}
                      </span>
                    )}
                  </>
                ) : (
                  <span
                    className="writing-ref-tag is-locked"
                    data-testid="audit-advisory-only-badge"
                  >
                    {t('auditRescue.advisoryOnlyBadge')}
                  </span>
                )}
              </div>
            )}

            {/* Clean State vs Anchor List + Locked Context Preview */}
            {!rescueResult || rescueResult.anchors.length === 0 ? (
              <div className="audit-rescue-clean" data-testid="audit-clean-state">
                <FluentIcon name="check" width={18} height={18} />
                <h4>{t('auditRescue.cleanStateTitle')}</h4>
                <p>{t('auditRescue.cleanStateHint')}</p>
              </div>
            ) : (
              <>
                {/* Full-Chapter Non-Risk Gray Lock Preview */}
                <section
                  className="audit-rescue-locked-preview"
                  data-testid="locked-context-preview"
                >
                  <header className="audit-rescue-locked-head">
                    <strong>{t('auditRescue.lockedContextTitle')}</strong>
                    <span className="writing-ref-tag is-locked">
                      <FluentIcon name="shield" width={11} height={11} />
                      {t('auditRescue.lockedZoneBadge')}
                    </span>
                  </header>
                  <div className="audit-rescue-locked-body">
                    {lockedPreviewChunks.map((chunk, idx) =>
                      chunk.kind === 'locked' ? (
                        <span key={idx} className="audit-zone-locked" data-zone="locked">
                          {chunk.text}
                        </span>
                      ) : (
                        <mark key={idx} className="audit-zone-anchor" data-zone="anchor">
                          {chunk.text}
                        </mark>
                      ),
                    )}
                  </div>
                </section>

                {/* Per-Anchor Side-by-Side Dual Candidates & Character-Level LCS Diff */}
                <div className="audit-anchor-list">
                  {rescueResult.anchors.map((anchor, idx) => {
                    const anchorCandidates = rescueResult.candidates.filter(
                      (c) => c.spanId === anchor.spanId,
                    );
                    const selectedId = selectedCandidateIds[anchor.spanId];

                    return (
                      <section
                        key={anchor.spanId}
                        className="audit-anchor-card"
                        data-testid={`audit-anchor-${idx}`}
                      >
                        <header className="audit-anchor-head">
                          <strong>
                            {t('auditRescue.anchorItemTitle', {
                              index: idx + 1,
                              start: anchor.startOffset,
                              end: anchor.endOffset,
                            })}
                          </strong>
                          {anchor.matchedTerms.length > 0 && (
                            <span className="writing-ref-tag is-warning">
                              {t('auditRescue.hitKeywordsTag', {
                                keywords: anchor.matchedTerms.join('、'),
                              })}
                            </span>
                          )}
                        </header>

                        <div className="audit-anchor-orig">
                          <span className="writing-ref-label">
                            {t('auditRescue.originalSpanLabel')}：
                          </span>
                          <span>{anchor.originalText}</span>
                        </div>

                        {anchorCandidates.length > 0 ? (
                          <div className="audit-candidates-grid">
                            {anchorCandidates.map((cand) => {
                              const isSelected = cand.candidateId === selectedId;
                              const diffSegments = computeCharLcsDiff(
                                anchor.originalText,
                                cand.replacementText,
                              );
                              const inRatio =
                                cand.lengthRatio >=
                                  AUDIT_RESCUE_GUARD_THRESHOLDS.VIP_LENGTH_RATIO_MIN &&
                                cand.lengthRatio <=
                                  AUDIT_RESCUE_GUARD_THRESHOLDS.VIP_LENGTH_RATIO_MAX;

                              return (
                                <div
                                  key={cand.candidateId}
                                  className={`audit-candidate-card${isSelected ? ' is-selected' : ''}`}
                                  data-testid={`candidate-${cand.strategy}`}
                                  data-selected={isSelected ? 'true' : 'false'}
                                >
                                  <div className="audit-candidate-top">
                                    <strong>{strategyTitle(cand.strategy)}</strong>
                                    <Button
                                      appearance={isSelected ? 'primary' : 'subtle'}
                                      size="small"
                                      data-testid={`select-candidate-${cand.candidateId}`}
                                      onClick={() =>
                                        setSelectedCandidateIds((prev) => ({
                                          ...prev,
                                          [anchor.spanId]: cand.candidateId,
                                        }))
                                      }
                                    >
                                      {isSelected
                                        ? t('auditRescue.selectedCandidateBadge')
                                        : t('auditRescue.selectCandidateBtn')}
                                    </Button>
                                  </div>

                                  {strategyDesc(cand.strategy) && (
                                    <p className="audit-candidate-desc">
                                      {strategyDesc(cand.strategy)}
                                    </p>
                                  )}

                                  <p className="audit-candidate-replacement">
                                    {cand.replacementText}
                                  </p>

                                  <div className="audit-candidate-diff">
                                    <span className="audit-candidate-diff-label">
                                      {t('auditRescue.diffPreviewLabel')}
                                    </span>
                                    <div
                                      className="audit-diff-tokens"
                                      data-testid={`lcs-diff-${cand.candidateId}`}
                                    >
                                      {diffSegments.map((seg, sIdx) => {
                                        if (seg.op === 'delete') {
                                          return (
                                            <del key={sIdx} className="audit-diff-del">
                                              {seg.text}
                                            </del>
                                          );
                                        }
                                        if (seg.op === 'insert') {
                                          return (
                                            <ins key={sIdx} className="audit-diff-ins">
                                              {seg.text}
                                            </ins>
                                          );
                                        }
                                        return <span key={sIdx}>{seg.text}</span>;
                                      })}
                                    </div>
                                  </div>

                                  <div className="audit-candidate-badges">
                                    <span
                                      className={`writing-ref-tag ${
                                        inRatio ? 'is-success' : 'is-warning'
                                      }`}
                                    >
                                      {inRatio
                                        ? t('auditRescue.ratioBadgePass', {
                                            ratio: cand.lengthRatio.toFixed(2),
                                          })
                                        : t('auditRescue.ratioBadgeWarn', {
                                            ratio: cand.lengthRatio.toFixed(2),
                                          })}
                                    </span>
                                    {cand.redlineHitsAfter > 0 && (
                                      <span className="writing-ref-tag is-warning">
                                        {t('auditRescue.redlineRemainingBadge', {
                                          count: cand.redlineHitsAfter,
                                        })}
                                      </span>
                                    )}
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        ) : (
                          <div
                            className="audit-rescue-advisory"
                            data-testid={`audit-advisory-only-${anchor.spanId}`}
                          >
                            <div className="audit-rescue-advisory__head">
                              <FluentIcon name="info" width={14} height={14} />
                              <strong>{t('auditRescue.advisoryOnlyTitle')}</strong>
                            </div>
                            <p className="audit-rescue-advisory__body">
                              {t('auditRescue.advisoryOnlyBody')}
                            </p>
                            <ul className="audit-rescue-advisory__tips">
                              <li>{t('auditRescue.advisoryTipContext')}</li>
                              <li>{t('auditRescue.advisoryTipAction')}</li>
                            </ul>
                          </div>
                        )}

                        <div className="audit-rescue-anchor-actions">
                          <Button
                            appearance="subtle"
                            size="small"
                            icon={<FluentIcon name="search" width={13} height={13} />}
                            data-testid={`locate-anchor-${anchor.spanId}`}
                            onClick={() => handleLocateAnchorInEditor(anchor)}
                          >
                            {t('auditRescue.locateInEditorBtn')}
                          </Button>
                          <Button
                            appearance="subtle"
                            size="small"
                            icon={<FluentIcon name="sparkle" width={13} height={13} />}
                            data-testid={`ask-ai-rewrite-${anchor.spanId}`}
                            onClick={() => handleAskAiRewriteAnchor(anchor)}
                          >
                            {t('auditRescue.askAiRewriteBtn')}
                          </Button>
                          {anchorCandidates.length > 0 && (
                            <Button
                              appearance="subtle"
                              size="small"
                              data-testid={`apply-single-anchor-${anchor.spanId}`}
                              onClick={() => {
                                void handleApplySingleAnchor(anchor);
                              }}
                            >
                              {t('auditRescue.applySingleAnchorBtn')}
                            </Button>
                          )}
                        </div>
                      </section>
                    );
                  })}
                </div>
              </>
            )}
          </PanelBody>

          {((allowUnlockedInterludeBonus &&
            ((rescueResult && rescueResult.anchors.length > 0) ||
              latestSnapshot ||
              existingBonusChapter)) ||
            hasApplicableCandidates) && (
            <footer className="audit-rescue-footer">
              {allowUnlockedInterludeBonus &&
                ((rescueResult && rescueResult.anchors.length > 0) || latestSnapshot) && (
                  <Button
                    appearance="subtle"
                    size="small"
                    data-testid="save-uncut-to-bonus-btn"
                    onClick={() => {
                      void handleSaveOriginalToBonus();
                    }}
                  >
                    <span>
                      {rescueResult && rescueResult.anchors.length > 0
                        ? t('auditRescue.saveToBonusBtn', {
                            displayNumber: targetInterludeDisplay,
                          })
                        : t('auditRescue.transferSnapshotToBonusBtn', {
                            displayNumber: targetInterludeDisplay,
                          })}
                    </span>
                  </Button>
                )}

              {allowUnlockedInterludeBonus && existingBonusChapter && (
                <Button
                  appearance="subtle"
                  size="small"
                  data-testid="jump-to-bonus-btn"
                  onClick={() => {
                    void handleJumpToBonus();
                  }}
                >
                  <span>
                    {t('auditRescue.jumpToBonusBtn', {
                      displayNumber: existingBonusChapter.displayNumber ?? targetInterludeDisplay,
                    })}
                  </span>
                </Button>
              )}

              {hasApplicableCandidates && (
                <Button
                  appearance="primary"
                  size="small"
                  data-testid="apply-audit-rescue-btn"
                  onClick={() => {
                    void handleApplyRescue();
                  }}
                >
                  <FluentIcon name="check" width={13} height={13} />
                  <span>{t('auditRescue.applyRescueBtn')}</span>
                </Button>
              )}
            </footer>
          )}
        </PanelShell>
      </aside>
    </SlideIn>
  );
}
