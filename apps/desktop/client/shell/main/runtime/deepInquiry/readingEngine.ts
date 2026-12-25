import { randomUUID } from 'node:crypto';
import path from 'node:path';
import {
  foldPathForDenyOrKey,
  readingDagCompareInputSchema,
  readingDagForkInputSchema,
  readingDagPresupposeInputSchema,
  readingDagRereadInputSchema,
  type ActiveReadingGraphOverviewSnapshot,
  type DeepInquiryCreateResult,
  type DeepReadingActionInput,
  type DeepReadingDetailResult,
  type DeepReadingListResult,
  type DeepReadingSessionSummary,
  type DeepReadingStartInput,
  type DeepReadingTurnView,
  type InquirySourceCitationView,
  type NativeReadContext,
  type PromoteReadingNoteInput,
  type ReadingActionKind,
  type ReadingDagCompareInput,
  type ReadingDagDerivesKind,
  type ReadingDagEdge,
  type ReadingDagForkInput,
  type ReadingDagGraphSnapshot,
  type ReadingDagPresupposeInput,
  type ReadingDagRereadInput,
  type ReadingDagTurn,
} from '@closure/shared-contracts';
import { assertWritableSafePath } from '@closure/shell-core/core/pathGuard';
import {
  isShowcaseSandboxTarget,
  resolveProjectEffectiveRatingTrack,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import { stripRestrictedTextBlocks } from '@closure/shell-core/core/restrictedBlockSanitizer';
import {
  DI_NON_ACP_PROMPT_MAX_BYTES,
  DI_READING_MAX_BYTES,
  assembleThreeSlotBudgetedPrompt,
  clampUtf8,
} from '@closure/creative-domains/runtime/deepInquiry/deepInquiryPromptGuard';
import {
  assertDeepInquiryPreCreationAllowed,
  resolveAuthoritativeInquiryTrack,
} from '@closure/creative-domains/runtime/deepInquiry/deepInquiryDualTrackGuard';
import {
  registerActiveDeepWork,
  unregisterActiveDeepWork,
  withDeepReadingSessionLock,
} from '@closure/creative-domains/runtime/deepInquiry/multiOpenConcurrency';
import {
  ACTION_DIRECTIVES,
  projectHighlightsMarkdown,
  writeReadingArtifact,
} from './readingMarkdownHelpers';
import { emitDeepInquiryEvent } from '@closure/creative-domains/runtime/deepInquiry/eventBus';
import { reportDeepReadingModelFailureIfHard as reportReadErr } from '@closure/creative-domains/runtime/deepInquiry/inquiryRecoveryHelpers';
import { utf8ByteLength } from '@closure/creative-domains/runtime/deepInquiry/sisterPromptUtf8';
import {
  collectDeepInquiryAdultScope,
  createInquiryRun,
  isDeepInquiryRunAdultRestricted,
  matchesAdultMaterialRef,
  payloadHasAdultOnlyContent,
  type DeepInquiryAdultScope,
} from './inquiryGraphV20';
import { buildWorkspaceArtifactRelDir } from '@closure/creative-domains/runtime/deepInquiry/markdownProjector';
import {
  extractStructuredJson,
  getDeepInquiryModelDriver,
  isInquiryRoleAntigravityAcp,
} from '@closure/creative-domains/runtime/deepInquiry/modelDriver';
import {
  assertDeepInquiryReadonlyToolPolicy,
  DEEP_INQUIRY_UNIFIED_RETRIEVAL_TOOL_IDS,
  queryDeepInquiryUnifiedRetrievalBundle,
} from './novelContextTools';
import {
  buildVerifiedCitation,
  docFind,
  docOutline,
  docPageImage,
  docRead,
  resolveProjectDocument,
} from './pageIndexTools';
import {
  getDeepInquiryStore,
  isDeepInquiryStoreOpen,
  withExistingDeepInquiryStoreReadonly,
  type DeepInquirySqliteStore,
} from '@closure/creative-domains/runtime/deepInquiry/sqliteStore';

interface ActiveReadingController {
  readonly projectPath: string;
  readonly sessionId: string;
  readonly abortController: AbortController;
  readonly promise: Promise<void>;
}

const activeReadingSessions = new Map<string, Set<ActiveReadingController>>();

const normalizeReadingProjectKey = (projectPath: string): string =>
  foldPathForDenyOrKey(path.resolve(projectPath));
const isSameOrInsideReadingProject = (candidate: string, targetRoot: string): boolean => {
  const c = normalizeReadingProjectKey(candidate);
  const r = normalizeReadingProjectKey(targetRoot);
  return c === r || c.startsWith(r.endsWith('/') ? r : `${r}/`);
};
const readingSessionKey = (projectPath: string, sessionId: string): string =>
  `${normalizeReadingProjectKey(projectPath)}::${sessionId}`;

async function abortAndDrainMatchingReadingSessions(
  matchProject: (projectPath: string) => boolean,
  timeoutMs: number,
  reason: string,
): Promise<void> {
  const snapshot = [...activeReadingSessions.values()]
    .flatMap((s) => [...s])
    .filter((c) => matchProject(c.projectPath));
  for (const ctrl of snapshot) ctrl.abortController.abort(new Error(reason));
  if (snapshot.length > 0) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.allSettled(snapshot.map((c) => c.promise)),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, Math.max(0, timeoutMs));
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
  const seenSessions = new Set<string>();
  for (const ctrl of snapshot) {
    const dedupeKey = readingSessionKey(ctrl.projectPath, ctrl.sessionId);
    if (seenSessions.has(dedupeKey) || !isDeepInquiryStoreOpen(ctrl.projectPath)) continue;
    seenSessions.add(dedupeKey);
    try {
      const store = getDeepInquiryStore(ctrl.projectPath);
      if (store.getReadingSession(ctrl.sessionId)?.status === 'running')
        store.updateReadingSession(ctrl.sessionId, { status: 'interrupted' });
    } catch {}
  }
}

export async function stopAndDrainAllReadingSessionsForProject(
  projectPath: string,
  timeoutMs = 4_000,
): Promise<void> {
  const root = path.resolve(projectPath);
  await abortAndDrainMatchingReadingSessions(
    (p) => isSameOrInsideReadingProject(p, root),
    timeoutMs,
    'reading-project-teardown',
  );
}
export function hasActiveDeepReadingSessions(projectPath?: string): boolean {
  if (!projectPath) return activeReadingSessions.size > 0;
  const root = path.resolve(projectPath);
  for (const s of activeReadingSessions.values())
    for (const c of s) if (isSameOrInsideReadingProject(c.projectPath, root)) return true;
  return false;
}
export async function stopAndDrainAllReadingSessions(timeoutMs = 4_000): Promise<void> {
  await abortAndDrainMatchingReadingSessions(() => true, timeoutMs, 'reading-shutdown');
}

export async function stopAndDrainReadingSession(
  projectPath: string,
  sessionId: string,
  timeoutMs = 5_000,
): Promise<void> {
  const projectRoot = path.resolve(projectPath);
  const key = readingSessionKey(projectRoot, sessionId);
  const activeSet = activeReadingSessions.get(key);
  const snapshot = activeSet ? [...activeSet] : [];
  for (const ctrl of snapshot) ctrl.abortController.abort(new Error('reading-session-deleted'));
  if (snapshot.length > 0) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.allSettled(snapshot.map((c) => c.promise)),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, Math.max(0, timeoutMs));
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
  if (isDeepInquiryStoreOpen(projectRoot)) {
    try {
      const store = getDeepInquiryStore(projectRoot);
      if (store.getReadingSession(sessionId)?.status === 'running')
        store.updateReadingSession(sessionId, { status: 'interrupted' });
    } catch {}
  }
}

export interface DeepReadingContextOptions {
  readonly asOfEpisodeId?: string;
  readonly povCharacterId?: string;
  readonly readContext?: NativeReadContext;
  readonly validateReadContext?: () => Promise<void>;
  readonly allowedRetrievalTools?: readonly string[];
  readonly allowAdult?: boolean;
}

interface ReadingDagDerivationOptions {
  readonly parentTurnIds?: readonly string[];
  readonly lens?: string;
  readonly derivesKind?: ReadingDagDerivesKind;
  readonly dagContextMarkdown?: string;
  readonly edgeLabel?: string;
}

export interface ReadingDagMutationResult {
  readonly ok: boolean;
  readonly error?: string;
  readonly session?: DeepReadingSessionSummary;
  readonly createdTurn?: ReadingDagTurn;
  readonly createdTurns?: ReadingDagTurn[];
  readonly graph?: ReadingDagGraphSnapshot;
}

export interface ReadingDagGraphResult {
  readonly ok: boolean;
  readonly error?: string;
  readonly graph?: ReadingDagGraphSnapshot;
}

type ReadingWriteGateResult =
  | {
      readonly ok: true;
      readonly allowAdult: boolean;
      readonly store: DeepInquirySqliteStore;
      readonly session: DeepReadingSessionSummary;
    }
  | { readonly ok: false; readonly error: string };

/**
 * P0-2 Authoritative fail-closed write gate for all reading & reading-DAG write entrypoints:
 * 1. `00000` showcase sandbox hard deny (zero DB creation/writes).
 * 2. `assertWritableSafePath(projectRoot)`.
 * 3. Main-process authoritative `resolveProjectEffectiveRatingTrack` (never escalated by caller `allowAdult: true`).
 * 4. When `!allowAdult`, blocks adult-restricted sessions (zero existence oracle) and adult-marked inputs.
 */
function authorizeReadingSessionWrite(
  projectRoot: string,
  opts: {
    readonly sessionId: string;
    readonly readContext?: NativeReadContext;
    readonly callerAllowAdult?: boolean;
    readonly extraTextInputs?: readonly (string | undefined)[];
    readonly extraDocIds?: readonly (string | undefined)[];
  },
): ReadingWriteGateResult {
  if (isShowcaseSandboxTarget({ projectDir: projectRoot })) {
    return {
      ok: false,
      error: 'showcase-sandbox-readonly: deep reading write is forbidden in 00000 sandbox',
    };
  }
  assertWritableSafePath(projectRoot);
  const store = getDeepInquiryStore(projectRoot);
  const session = store.getReadingSession(opts.sessionId);
  if (!session) return { ok: false, error: `未找到共读会话：${opts.sessionId}` };
  const resolvedTrack = resolveAuthoritativeInquiryTrack({
    projectPath: projectRoot,
    requestedTrack: session.ratingTrack === 'dual_track_adult' ? 'adult' : undefined,
    targetChapterId: session.targetChapterId,
    readContext: opts.readContext,
  });
  const effectiveAllowAdult = resolvedTrack.allowAdult && opts.callerAllowAdult !== false;

  if (!effectiveAllowAdult) {
    const adultScope = collectDeepInquiryAdultScope(projectRoot);
    if (isReadingSessionAdultRestricted(store, session, adultScope)) {
      // Zero existence oracle: return exact same not-found message as missing session
      return { ok: false, error: `未找到共读会话：${opts.sessionId}` };
    }
    for (const rawText of opts.extraTextInputs ?? []) {
      if (rawText && payloadHasAdultOnlyContent(rawText)) {
        return {
          ok: false,
          error: 'rating-track-forbidden: 全龄模式下禁止在共读指令或透镜中包含成人受限内容',
        };
      }
    }
    for (const docId of opts.extraDocIds ?? []) {
      if (docId && matchesAdultMaterialRef(docId, adultScope.adultMaterialKeys)) {
        return {
          ok: false,
          error: 'rating-track-forbidden: 全龄模式下禁止共读成人受限材料',
        };
      }
    }
  }

  return { ok: true, allowAdult: effectiveAllowAdult, store, session };
}

export async function startDeepReadingSession(
  input: DeepReadingStartInput & DeepReadingContextOptions,
): Promise<DeepReadingDetailResult> {
  assertDeepInquiryReadonlyToolPolicy(
    input.allowedRetrievalTools ?? DEEP_INQUIRY_UNIFIED_RETRIEVAL_TOOL_IDS,
  );
  const projectRoot = path.resolve(input.projectPath);
  if (isShowcaseSandboxTarget({ projectDir: projectRoot })) {
    return {
      ok: false,
      error: 'showcase-sandbox-readonly: deep reading write is forbidden in 00000 sandbox',
      turns: [],
    };
  }
  assertWritableSafePath(projectRoot);
  const resolvedTrack = resolveAuthoritativeInquiryTrack({
    projectPath: projectRoot,
    requestedTrack: input.requestedTrack,
    targetChapterId: input.targetChapterId,
    asOfEpisodeId: input.asOfEpisodeId,
    readContext: input.readContext,
  });
  const effectiveAllowAdult = resolvedTrack.allowAdult && !(input.allowAdult === false);
  if (!effectiveAllowAdult) {
    const adultScope = collectDeepInquiryAdultScope(projectRoot);
    const precheck = assertDeepInquiryPreCreationAllowed({
      projectPath: projectRoot,
      effectiveTrack: { track: resolvedTrack.track, allowAdult: false },
      rootQuestion: input.focusPrompt ?? '',
      title: input.title,
      materialDocIds: input.docIds,
      asOfEpisodeId: input.asOfEpisodeId,
      targetChapterId: resolvedTrack.targetChapterId,
      hasAdultPayload: payloadHasAdultOnlyContent,
      matchesAdultMaterial: (docId) => matchesAdultMaterialRef(docId, adultScope.adultMaterialKeys),
    });
    if (!precheck.ok) return { ok: false, error: precheck.error, turns: [] };
  }
  const store = getDeepInquiryStore(projectRoot);
  const primaryDoc = resolveProjectDocument(projectRoot, input.docIds[0]!, {
    allowAdult: effectiveAllowAdult,
    targetChapterId: resolvedTrack.targetChapterId,
  });
  const title =
    input.title?.trim() ||
    (primaryDoc ? `共读《${primaryDoc.title}》` : `深度共读 (${input.docIds[0]})`);
  const nowMs = Date.now();
  const sessionId = `read-${randomUUID().slice(0, 12)}`;
  const { slug, artifactDirRelPath } = buildWorkspaceArtifactRelDir(
    'reading',
    title,
    sessionId,
    nowMs,
  );
  const initialAction: ReadingActionKind = input.initialAction ?? 'overview';
  store.insertReadingSession(
    {
      sessionId,
      projectPath: projectRoot,
      slug,
      title,
      docIds: input.docIds,
      status: 'active',
      currentAction: initialAction,
      turnCount: 0,
      artifactDirRelPath,
      ratingTrack: resolvedTrack.track,
      ...(resolvedTrack.targetChapterId ? { targetChapterId: resolvedTrack.targetChapterId } : {}),
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
    },
    input.focusPrompt,
  );

  return runDeepReadingAction({
    projectPath: projectRoot,
    sessionId,
    actionKind: initialAction,
    focusPrompt: input.focusPrompt,
    ...(input.asOfEpisodeId ? { asOfEpisodeId: input.asOfEpisodeId } : {}),
    ...(input.povCharacterId ? { povCharacterId: input.povCharacterId } : {}),
    ...(input.readContext ? { readContext: input.readContext } : {}),
    ...(input.validateReadContext ? { validateReadContext: input.validateReadContext } : {}),
    ...(input.allowedRetrievalTools ? { allowedRetrievalTools: input.allowedRetrievalTools } : {}),
    allowAdult: effectiveAllowAdult,
  });
}

export async function runDeepReadingAction(
  input: DeepReadingActionInput & DeepReadingContextOptions & ReadingDagDerivationOptions,
): Promise<DeepReadingDetailResult> {
  const admittedTools = assertDeepInquiryReadonlyToolPolicy(
    input.allowedRetrievalTools ?? DEEP_INQUIRY_UNIFIED_RETRIEVAL_TOOL_IDS,
  );
  const projectRoot = path.resolve(input.projectPath);
  const key = readingSessionKey(projectRoot, input.sessionId);
  const abortController = new AbortController();
  const workToken = `${input.sessionId}:${randomUUID()}`;
  let resolveDone!: () => void;
  const donePromise = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });
  const activeCtrl: ActiveReadingController = {
    projectPath: projectRoot,
    sessionId: input.sessionId,
    abortController,
    promise: donePromise,
  };
  const activeSet = activeReadingSessions.get(key) ?? new Set<ActiveReadingController>();
  activeReadingSessions.set(key, activeSet);
  activeSet.add(activeCtrl);
  registerActiveDeepWork('reading', projectRoot, workToken);
  try {
    return await withDeepReadingSessionLock(projectRoot, input.sessionId, async () => {
      if (abortController.signal.aborted) {
        return { ok: false, error: 'reading-session-stopped', outline: [], turns: [] };
      }
      const auth = authorizeReadingSessionWrite(projectRoot, {
        sessionId: input.sessionId,
        readContext: input.readContext,
        callerAllowAdult: input.allowAdult,
        extraTextInputs: [input.focusPrompt, input.lens, input.dagContextMarkdown],
        extraDocIds: [input.compareDocId],
      });
      if (!auth.ok) return { ok: false, error: auth.error, turns: [] };
      const { store, session, allowAdult: effectiveAllowAdult } = auth;

      if (input.parentTurnIds !== undefined) {
        const requestedParents = [
          ...new Set(input.parentTurnIds.map((id) => id.trim()).filter(Boolean)),
        ];
        for (const pid of requestedParents) {
          const parent = store.getReadingDagTurn(pid);
          if (!parent || parent.sessionId !== input.sessionId)
            return {
              ok: false,
              error: `reading-dag-invalid-parent: 未找到同会话父读解节点 ${pid}`,
              session,
              turns: store.listReadingTurns(input.sessionId),
            };
        }
      }

      store.updateReadingSession(input.sessionId, {
        status: 'running',
        currentAction: input.actionKind,
      });

      const isSessionCancelledOrGone = (): boolean =>
        abortController.signal.aborted ||
        !store.isOpen() ||
        !isDeepInquiryStoreOpen(projectRoot) ||
        !store.getReadingSession(input.sessionId);

      let outline: ReturnType<typeof docOutline> = [];
      const stopped = () => ({
        ok: false as const,
        error: 'reading-session-stopped',
        outline,
        turns: [],
      });
      const primaryDocId = session.docIds[0]!;
      outline = docOutline(projectRoot, primaryDocId);
      const readPage = docRead(
        projectRoot,
        primaryDocId,
        input.pageSpec ?? (input.actionKind === 'overview' ? '1-3' : '1'),
      );
      const secondDocId =
        input.actionKind === 'compare'
          ? (input.compareDocId ?? session.docIds[1] ?? primaryDocId)
          : '';
      const secondRead = secondDocId
        ? docRead(projectRoot, secondDocId, input.pageSpec ?? '1-3')
        : null;
      const compareDocTitle =
        secondRead?.ok && secondRead.formattedText ? (secondRead.docTitle ?? secondDocId) : '';
      const comparePageText = secondRead?.ok ? (secondRead.formattedText ?? '') : '';
      const searchHits = input.focusPrompt?.trim()
        ? docFind(projectRoot, primaryDocId, input.focusPrompt, 12)
        : [];
      const searchSection = searchHits.length
        ? clampUtf8(
            `## 关键词检索命中锚点\n${searchHits.map((h) => `- [物理 p.${h.physicalPage} / 印刷 p.${h.printedPage}] ${h.snippet}`).join('\n')}`,
            8_000,
          )
        : '';

      const visualDescriptions: string[] = [];
      for (const page of readPage.pages) {
        for (const assetToken of page.assetTokens.slice(0, 2)) {
          if (visualDescriptions.length >= 4) break;
          try {
            const prompt = `请精确转述《${readPage.docTitle ?? primaryDocId}》物理 p.${page.physicalPage}（印刷 p.${page.printedPage}）图表/插图中的全部文字标注、时间线、关系结构与关键视觉细节，供深度共读与创作参考。`;
            const imgRes = await docPageImage(
              projectRoot,
              readPage.docId || primaryDocId,
              assetToken,
              { callerSupportsVision: false, prompt },
            );
            if (imgRes.ok && imgRes.oralDescription)
              visualDescriptions.push(
                `- [物理 p.${imgRes.physicalPage ?? page.physicalPage} / 资产 ${imgRes.assetToken}] ${imgRes.oralDescription}`,
              );
          } catch {}
        }
        if (visualDescriptions.length >= 4) break;
      }

      const focus = input.focusPrompt?.trim() || store.getReadingFocusPrompt(input.sessionId);
      const retrievalBundle = await queryDeepInquiryUnifiedRetrievalBundle({
        projectPath: projectRoot,
        query: focus || readPage.docTitle || session.title,
        asOfEpisodeId: input.asOfEpisodeId,
        povCharacterId: input.povCharacterId,
        readContext: input.readContext,
        validateReadContext: input.validateReadContext,
        allowAdult: effectiveAllowAdult,
        toolIds: admittedTools,
        limitPerTool: 12,
      });
      if (isSessionCancelledOrGone()) return stopped();

      const directive = ACTION_DIRECTIVES[input.actionKind];
      const systemPrompt = [
        `你是作家的深度共读伙伴，正在执行「${directive.label}」动作。`,
        directive.systemInstruction,
        ...(input.lens?.trim()
          ? [
              `本次分析必须严格聚焦于「${input.lens.trim()}」透镜视角，给出该透镜独有的洞察与文本证据。`,
            ]
          : []),
        '当前共读处于严格只读考据模式（仅使用 UNIFIED_RETRIEVAL 只读检索与本地页面锚点，严禁写入正文或修改章节链）。',
        '请在分析中精确标注原典双页标（物理 p.X / 印刷 p.Y），并在文末可选附带 ```json {"citations":[{"quote":"原文短摘录","claimedPage":1}]} ``` 供页码反幻觉核验。',
      ].join('\n');

      const outlineMd = outline.length
        ? clampUtf8(
            `## 文献目录骨架\n${outline
              .slice(0, 60)
              .map(
                (o) =>
                  `- ${o.title}（物理 p.${o.physicalPage} / 印刷 p.${o.printedPage ?? o.physicalPage}）`,
              )
              .join('\n')}`,
            8_000,
          )
        : '';
      const isAcpReading = isInquiryRoleAntigravityAcp('research', undefined, false, projectRoot);
      const userPrompt = assembleThreeSlotBudgetedPrompt({
        prefixSections: [
          `## 共读会话：${session.title}`,
          input.lens?.trim() ? `## 分析透镜（Lens）\n${input.lens.trim()}` : '',
          input.dagContextMarkdown?.trim()
            ? clampUtf8(input.dagContextMarkdown.trim(), 12_000)
            : '',
          outlineMd,
          focus ? `## 作者关注焦点\n${clampUtf8(focus, 4_000)}` : '',
          visualDescriptions.length
            ? clampUtf8(
                `## 页面图表与视觉资产转述（doc_page_image）\n${visualDescriptions.join('\n')}`,
                8_000,
              )
            : '',
        ],
        suffixSections: [searchSection],
        slots: [
          {
            header: `## 当前阅读页段（${readPage.pageRangeLabel ?? 'p.1'}）\n`,
            raw: readPage.formattedText,
            cap: isAcpReading ? 64_000 : 180_000,
            mode: 'text',
          },
          {
            header: `## 小说只读检索与认知门禁视野（${retrievalBundle.toolIds.join(', ')}）\n`,
            raw: retrievalBundle.formattedMarkdown ?? '',
            cap: isAcpReading ? 44_000 : 160_000,
            mode: 'unified',
          },
          {
            header: `## 对读参照文本（${compareDocTitle}）\n`,
            raw: comparePageText,
            cap: isAcpReading ? 32_000 : 120_000,
            mode: 'text',
          },
        ],
        systemBytes: utf8ByteLength(systemPrompt),
        maxBytes: isAcpReading ? DI_READING_MAX_BYTES : DI_NON_ACP_PROMPT_MAX_BYTES,
      });

      let rawText = '';
      try {
        const res = await getDeepInquiryModelDriver().complete({
          projectPath: projectRoot,
          role: 'research',
          systemPrompt,
          userPrompt,
          maxOutputTokens: 4096,
          signal: abortController.signal,
        });
        rawText = res.text.trim();
      } catch (err) {
        if (isSessionCancelledOrGone()) return stopped();
        store.updateReadingSession(input.sessionId, { status: 'active' });
        const error = reportReadErr(projectRoot, input.sessionId, session.title, err);
        return {
          ok: false,
          error,
          session: store.getReadingSession(input.sessionId),
          outline,
          turns: store.listReadingTurns(input.sessionId),
        };
      }
      if (isSessionCancelledOrGone()) return stopped();

      const parsedTail = extractStructuredJson<{
        citations?: Array<{ quote?: string; claimedPage?: number }>;
      }>(rawText);
      const citations: InquirySourceCitationView[] = [];
      const addCitation = (quoteExcerpt: string, claimedPage?: number) =>
        citations.push(
          buildVerifiedCitation(projectRoot, {
            citationId: `rcit-${randomUUID().slice(0, 8)}`,
            docId: readPage.docId || primaryDocId,
            quoteExcerpt,
            claimedPage,
          }),
        );
      if (Array.isArray(parsedTail?.citations) && parsedTail.citations.length > 0) {
        for (const c of parsedTail.citations.slice(0, 4))
          if (c.quote) addCitation(c.quote, c.claimedPage ?? readPage.firstPhysicalPage);
      } else if (readPage.pages[0]?.text.trim()) {
        addCitation(readPage.pages[0].text.trim().slice(0, 72), readPage.pages[0].physicalPage);
      }
      const cleanNotes =
        rawText.replace(/```(?:json|JSON)\s*\{[\s\S]*?"citations"[\s\S]*?\}\s*```/g, '').trim() ||
        rawText;
      if (isSessionCancelledOrGone()) return stopped();

      const existingTurns = store.listReadingTurns(input.sessionId);
      const newTurnId = `rturn-${randomUUID().slice(0, 10)}`;
      const derivesKind: ReadingDagDerivesKind = input.derivesKind ?? 'linear';
      const resolvedParentTurnIds =
        input.parentTurnIds !== undefined
          ? [
              ...new Set(
                input.parentTurnIds.filter((id) => typeof id === 'string' && id.trim().length > 0),
              ),
            ]
          : existingTurns.length > 0
            ? [existingTurns[existingTurns.length - 1]!.turnId]
            : [];
      const resolvedLens = input.lens?.trim() || undefined;
      const relationEdges: ReadingDagEdge[] = resolvedParentTurnIds.map((fromTurnId) => ({
        fromTurnId,
        toTurnId: newTurnId,
        kind: derivesKind,
        ...(resolvedLens ? { lens: resolvedLens } : {}),
        ...(input.edgeLabel?.trim() ? { label: input.edgeLabel.trim() } : {}),
      }));
      const turn = store.insertReadingTurn({
        turnId: newTurnId,
        sessionId: input.sessionId,
        actionKind: input.actionKind,
        ...(readPage.pageRangeLabel ? { pageRangeLabel: readPage.pageRangeLabel } : {}),
        ...(readPage.firstPhysicalPage !== undefined
          ? { physicalPage: readPage.firstPhysicalPage }
          : {}),
        ...(readPage.firstPrintedPage !== undefined
          ? { printedPage: readPage.firstPrintedPage }
          : {}),
        notesMarkdown: cleanNotes,
        citations,
        parentTurnIds: resolvedParentTurnIds,
        ...(resolvedLens ? { lens: resolvedLens } : {}),
        derivesKind,
        relationEdges,
        createdAtMs: Date.now(),
      });
      const allTurns = store.listReadingTurns(input.sessionId);
      const assignedOrdinal = allTurns.length;
      const updatedSession = store.updateReadingSession(input.sessionId, {
        status: 'active',
        currentAction: input.actionKind,
        turnCount: assignedOrdinal,
      })!;

      const paddedSeq = String(assignedOrdinal).padStart(2, '0');
      if (input.actionKind === 'overview' && assignedOrdinal === 1) {
        writeReadingArtifact(
          projectRoot,
          updatedSession.artifactDirRelPath,
          '00-overview.md',
          `# ${updatedSession.title} · 全书鸟瞰\n\n${cleanNotes}\n`,
        );
      }
      writeReadingArtifact(
        projectRoot,
        updatedSession.artifactDirRelPath,
        `turns/${paddedSeq}-${input.actionKind}.md`,
        `# ${directive.label}${turn.pageRangeLabel ? `（${turn.pageRangeLabel}）` : ''}\n\n${cleanNotes}\n`,
      );
      projectHighlightsMarkdown(projectRoot, updatedSession, allTurns);

      emitDeepInquiryEvent({
        projectPath: projectRoot,
        readingSessionId: input.sessionId,
        kind: 'reading-turn-updated',
        deltaText: directive.label,
      });

      return {
        ok: true,
        session: updatedSession,
        outline,
        ...(readPage.formattedText ? { currentPageText: readPage.formattedText } : {}),
        ...(readPage.firstPhysicalPage !== undefined
          ? { currentPhysicalPage: readPage.firstPhysicalPage }
          : {}),
        ...(readPage.firstPrintedPage !== undefined
          ? { currentPrintedPage: readPage.firstPrintedPage }
          : {}),
        turns: allTurns,
      };
    });
  } finally {
    const currentSet = activeReadingSessions.get(key);
    currentSet?.delete(activeCtrl);
    if (currentSet && currentSet.size === 0) activeReadingSessions.delete(key);
    unregisterActiveDeepWork('reading', projectRoot, workToken);
    resolveDone();
  }
}

const READING_ADULT_PRUNE = { stripAuthorOnly: false, stripAdultOnly: true } as const;

function isReadingSessionAdultRestricted(
  store: DeepInquirySqliteStore,
  session: DeepReadingSessionSummary,
  scope: DeepInquiryAdultScope,
): boolean {
  if (payloadHasAdultOnlyContent(session)) return true;
  if (session.docIds.some((docId) => matchesAdultMaterialRef(docId, scope.adultMaterialKeys)))
    return true;
  const focusPrompt = store.getReadingFocusPrompt(session.sessionId);
  if (focusPrompt && payloadHasAdultOnlyContent(focusPrompt)) return true;
  const turns = store.listReadingTurns(session.sessionId);
  if (payloadHasAdultOnlyContent(turns)) return true;
  for (const turn of turns) {
    if (
      turn.citations.some(
        (c) =>
          matchesAdultMaterialRef(c.docId, scope.adultMaterialKeys) ||
          matchesAdultMaterialRef(c.docTitle, scope.adultMaterialKeys),
      )
    ) {
      return true;
    }
    if (turn.promotedRunId) {
      const promoted = store.getRunSummary(turn.promotedRunId);
      if (promoted && isDeepInquiryRunAdultRestricted(store, promoted, scope)) return true;
    }
  }
  return false;
}

export function listDeepReadingSessions(input: {
  projectPath: string;
  readContext?: unknown;
}): DeepReadingListResult {
  const projectRoot = path.resolve(input.projectPath);
  const allowAdult =
    !isShowcaseSandboxTarget({ projectDir: projectRoot }) &&
    resolveProjectEffectiveRatingTrack(projectRoot, { readContext: input.readContext }).allowAdult;
  return withExistingDeepInquiryStoreReadonly(
    projectRoot,
    (store) => {
      const sessions = store.listReadingSessions();
      if (allowAdult || sessions.length === 0) return { ok: true, sessions };
      const adultScope = collectDeepInquiryAdultScope(projectRoot);
      return {
        ok: true,
        sessions: sessions.filter((s) => !isReadingSessionAdultRestricted(store, s, adultScope)),
      };
    },
    { ok: true, sessions: [] },
  );
}

export function getDeepReadingDetail(input: {
  projectPath: string;
  sessionId: string;
  physicalPage?: number;
  readContext?: unknown;
}): DeepReadingDetailResult {
  const projectRoot = path.resolve(input.projectPath);
  const notFound: DeepReadingDetailResult = {
    ok: false,
    error: `未找到共读会话：${input.sessionId}`,
    turns: [],
  };
  const allowAdult =
    !isShowcaseSandboxTarget({ projectDir: projectRoot }) &&
    resolveProjectEffectiveRatingTrack(projectRoot, { readContext: input.readContext }).allowAdult;
  return withExistingDeepInquiryStoreReadonly(
    projectRoot,
    (store) => {
      const session = store.getReadingSession(input.sessionId);
      if (!session) return notFound;
      const adultScope = allowAdult ? null : collectDeepInquiryAdultScope(projectRoot);
      if (adultScope && isReadingSessionAdultRestricted(store, session, adultScope))
        return notFound;
      const turns = store.listReadingTurns(input.sessionId);
      const primaryDocId = session.docIds[0];
      const rawOutline = primaryDocId ? docOutline(projectRoot, primaryDocId) : [];
      const outline = allowAdult
        ? rawOutline
        : rawOutline.filter((entry) => !payloadHasAdultOnlyContent(entry));
      const targetPage = input.physicalPage ?? turns[turns.length - 1]?.physicalPage ?? 1;
      const pageRead = primaryDocId
        ? docRead(projectRoot, primaryDocId, String(targetPage))
        : undefined;
      const safePageText = pageRead?.formattedText
        ? allowAdult
          ? pageRead.formattedText
          : stripRestrictedTextBlocks(pageRead.formattedText, READING_ADULT_PRUNE)
        : undefined;

      return {
        ok: true,
        session,
        outline,
        ...(safePageText ? { currentPageText: safePageText } : {}),
        ...(pageRead?.firstPhysicalPage !== undefined
          ? { currentPhysicalPage: pageRead.firstPhysicalPage }
          : {}),
        ...(pageRead?.firstPrintedPage !== undefined
          ? { currentPrintedPage: pageRead.firstPrintedPage }
          : {}),
        turns,
      };
    },
    notFound,
  );
}

/**
 * Promotes a `/read` deep-reading note (with its document IDs and dual page anchor)
 * directly into a full `InquiryGraph v20` deep inquiry run!
 */
export async function promoteReadingNoteToInquiry(
  input: PromoteReadingNoteInput &
    Pick<DeepReadingContextOptions, 'asOfEpisodeId' | 'povCharacterId'>,
): Promise<DeepInquiryCreateResult> {
  const projectRoot = path.resolve(input.projectPath);
  const store = getDeepInquiryStore(projectRoot);
  const session = store.getReadingSession(input.sessionId);
  if (!session) {
    return { ok: false, error: `未找到共读会话：${input.sessionId}` };
  }
  const turns = store.listReadingTurns(input.sessionId);
  const targetTurn = input.turnId
    ? turns.find((t) => t.turnId === input.turnId)
    : turns[turns.length - 1];

  const anchorLabel = targetTurn?.pageRangeLabel
    ? `（源自共读《${session.title}》${targetTurn.pageRangeLabel}）`
    : `（源自共读《${session.title}》）`;

  const rootQuestion =
    input.questionOverride?.trim() ||
    (targetTurn
      ? `基于共读笔记深化推演${anchorLabel}：\n${targetTurn.notesMarkdown.slice(0, 600)}`
      : `围绕《${session.title}》展开深度创作与设定推演`);

  const created = await createInquiryRun({
    projectPath: projectRoot,
    title: `共读延伸：${session.title}`,
    rootQuestion,
    scenarioId: 'deep-read',
    genrePreset: input.genrePreset ?? 'auto',
    materialDocIds: session.docIds,
    ...(input.asOfEpisodeId ? { asOfEpisodeId: input.asOfEpisodeId } : {}),
    ...(input.povCharacterId ? { povCharacterId: input.povCharacterId } : {}),
  });

  if (created.ok && created.run && targetTurn) {
    store.setReadingTurnPromotedRun(targetTurn.turnId, created.run.runId);
    projectHighlightsMarkdown(projectRoot, session, store.listReadingTurns(input.sessionId));
  }

  return created;
}

// ── Wave 18C: Reading Engine DAG Operations & Read-Only Graph Projection ──

function buildReadingDagGraphSnapshotFromStore(
  session: DeepReadingSessionSummary,
  turns: readonly ReadingDagTurn[],
): ReadingDagGraphSnapshot {
  const turnIds = new Set(turns.map((t) => t.turnId));
  const edgeMap = new Map<string, ReadingDagEdge>();
  const hasChild = new Set<string>();
  const lensesSet = new Set<string>();
  let forkCount = 0;
  let compareCount = 0;
  let rereadCount = 0;
  let presupposeCount = 0;

  for (const turn of turns) {
    if (turn.lens?.trim()) lensesSet.add(turn.lens.trim());
    if (turn.derivesKind === 'fork') forkCount += 1;
    else if (turn.derivesKind === 'compare') compareCount += 1;
    else if (turn.derivesKind === 'reread') rereadCount += 1;
    else if (turn.derivesKind === 'presuppose') presupposeCount += 1;

    const explicitEdges =
      turn.relationEdges.length > 0
        ? turn.relationEdges
        : turn.parentTurnIds.map(
            (pid): ReadingDagEdge => ({
              fromTurnId: pid,
              toTurnId: turn.turnId,
              kind: turn.derivesKind,
              ...(turn.lens ? { lens: turn.lens } : {}),
            }),
          );
    for (const edge of explicitEdges) {
      if (!turnIds.has(edge.fromTurnId) || !turnIds.has(edge.toTurnId)) continue;
      const key = `${edge.fromTurnId}->${edge.toTurnId}:${edge.kind}:${edge.lens ?? ''}`;
      if (!edgeMap.has(key)) edgeMap.set(key, edge);
      hasChild.add(edge.fromTurnId);
    }
    for (const pid of turn.parentTurnIds) {
      if (turnIds.has(pid)) hasChild.add(pid);
    }
  }

  const rootTurnIds = turns
    .filter((t) => t.parentTurnIds.filter((pid) => turnIds.has(pid)).length === 0)
    .map((t) => t.turnId);
  const leafTurnIds = turns.filter((t) => !hasChild.has(t.turnId)).map((t) => t.turnId);

  return {
    sessionId: session.sessionId,
    title: session.title,
    docIds: [...session.docIds],
    status: session.status,
    turnCount: turns.length,
    rootTurnIds,
    leafTurnIds,
    lenses: [...lensesSet],
    forkCount,
    compareCount,
    rereadCount,
    presupposeCount,
    turns: [...turns],
    edges: [...edgeMap.values()],
    updatedAtMs: session.updatedAtMs,
  };
}

function formatParentTurnContext(label: string, turn: ReadingDagTurn): string {
  const lensTag = turn.lens ? ` · 透镜：${turn.lens}` : '';
  const pageTag = turn.pageRangeLabel ? ` · 页段：${turn.pageRangeLabel}` : '';
  return [
    `### ${label}（\`${turn.turnId}\` · ${turn.actionKind}${lensTag}${pageTag}）`,
    turn.notesMarkdown.slice(0, 4_000),
  ].join('\n');
}

/**
 * 同源分叉多视角共读（Fork）：从同一个 `sourceTurnId` 分叉出 1..6 个独立透镜分支。
 */
export async function forkReadingTurn(
  input: ReadingDagForkInput & DeepReadingContextOptions,
): Promise<ReadingDagMutationResult> {
  const parsed = readingDagForkInputSchema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      error: `fork 参数无效：${parsed.error.issues.map((i) => i.message).join('; ')}`,
    };
  }
  const projectRoot = path.resolve(parsed.data.projectPath);
  const auth = authorizeReadingSessionWrite(projectRoot, {
    sessionId: parsed.data.sessionId,
    readContext: input.readContext,
    callerAllowAdult: input.allowAdult,
    extraTextInputs: [parsed.data.focusPrompt, ...parsed.data.lenses],
  });
  if (!auth.ok) {
    return { ok: false, error: auth.error };
  }
  const { store, allowAdult: effectiveAllowAdult } = auth;
  const sourceTurn = store.getReadingDagTurn(parsed.data.sourceTurnId);
  if (!sourceTurn || sourceTurn.sessionId !== parsed.data.sessionId) {
    return { ok: false, error: `未找到同会话源读解节点：${parsed.data.sourceTurnId}` };
  }

  const uniqueLenses = [...new Set(parsed.data.lenses.map((l) => l.trim()).filter(Boolean))];
  if (uniqueLenses.length === 0) {
    return { ok: false, error: 'fork 至少需要 1 个有效透镜名称' };
  }

  const createdTurns: ReadingDagTurn[] = [];
  const defaultPageSpec =
    parsed.data.pageSpec ?? (sourceTurn.physicalPage ? String(sourceTurn.physicalPage) : undefined);

  for (const lens of uniqueLenses) {
    const dagContextMarkdown = [
      `## DAG 分叉源节点（Fork from \`${sourceTurn.turnId}\`）`,
      `你正在基于同一原典锚点分叉出独立视角分支，当前分支透镜为「${lens}」。请刻意与源读解形成差异化切入，避免泛泛复述。`,
      formatParentTurnContext('源读解节点', sourceTurn),
    ].join('\n\n');

    const res = await runDeepReadingAction({
      projectPath: projectRoot,
      sessionId: parsed.data.sessionId,
      actionKind: sourceTurn.actionKind === 'overview' ? 'reconstruct' : sourceTurn.actionKind,
      ...(defaultPageSpec ? { pageSpec: defaultPageSpec } : {}),
      focusPrompt: parsed.data.focusPrompt?.trim()
        ? `${parsed.data.focusPrompt.trim()}（视角透镜：${lens}）`
        : `以「${lens}」视角重新分叉剖析源节点结论`,
      parentTurnIds: [sourceTurn.turnId],
      lens,
      derivesKind: 'fork',
      dagContextMarkdown,
      edgeLabel: `fork:${lens}`,
      ...(input.asOfEpisodeId ? { asOfEpisodeId: input.asOfEpisodeId } : {}),
      ...(input.povCharacterId ? { povCharacterId: input.povCharacterId } : {}),
      ...(input.readContext ? { readContext: input.readContext } : {}),
      ...(input.validateReadContext ? { validateReadContext: input.validateReadContext } : {}),
      ...(input.allowedRetrievalTools
        ? { allowedRetrievalTools: input.allowedRetrievalTools }
        : {}),
      allowAdult: effectiveAllowAdult,
    });

    if (!res.ok) {
      return {
        ok: false,
        error: res.error ?? `fork 分支「${lens}」执行失败`,
        session: store.getReadingSession(parsed.data.sessionId),
        createdTurns,
      };
    }
    const latestDagTurns = store.listReadingDagTurns(parsed.data.sessionId);
    const newest = latestDagTurns[latestDagTurns.length - 1];
    if (newest) createdTurns.push(newest);
  }

  const updatedSession = store.getReadingSession(parsed.data.sessionId)!;
  const allDagTurns = store.listReadingDagTurns(parsed.data.sessionId);
  return {
    ok: true,
    session: updatedSession,
    ...(createdTurns.length === 1 ? { createdTurn: createdTurns[0] } : {}),
    createdTurns,
    graph: buildReadingDagGraphSnapshotFromStore(updatedSession, allDagTurns),
  };
}

/**
 * 多父节点交叉对比合流（Compare）：汇聚 >=2 个既有读解节点，提炼共识、张力与互补结构。
 */
export async function compareReadingTurns(
  input: ReadingDagCompareInput & DeepReadingContextOptions,
): Promise<ReadingDagMutationResult> {
  const parsed = readingDagCompareInputSchema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      error: `compare 参数无效：${parsed.error.issues.map((i) => i.message).join('; ')}`,
    };
  }
  const projectRoot = path.resolve(parsed.data.projectPath);
  const auth = authorizeReadingSessionWrite(projectRoot, {
    sessionId: parsed.data.sessionId,
    readContext: input.readContext,
    callerAllowAdult: input.allowAdult,
    extraTextInputs: [parsed.data.focusPrompt, parsed.data.lens],
  });
  if (!auth.ok) {
    return { ok: false, error: auth.error };
  }
  const { store, allowAdult: effectiveAllowAdult } = auth;

  const uniqueParentIds = [
    ...new Set(parsed.data.parentTurnIds.map((id) => id.trim()).filter(Boolean)),
  ];
  if (uniqueParentIds.length < 2) {
    return { ok: false, error: 'compare 至少需要 2 个互异的同会话父读解节点' };
  }

  const parentTurns: ReadingDagTurn[] = [];
  for (const pid of uniqueParentIds) {
    const turn = store.getReadingDagTurn(pid);
    if (!turn || turn.sessionId !== parsed.data.sessionId) {
      return { ok: false, error: `未找到同会话父读解节点：${pid}` };
    }
    parentTurns.push(turn);
  }

  const lens = parsed.data.lens?.trim() || 'cross-lens-synthesis';
  const defaultPageSpec =
    parsed.data.pageSpec ??
    (parentTurns[0]?.physicalPage ? String(parentTurns[0].physicalPage) : undefined);
  const dagContextMarkdown = [
    `## DAG 多父节点交叉对比合流（Compare ${parentTurns.length} branches）`,
    '请对以下各分支读解节点做结构化对读：逐项指出共识锚点、视角冲突/张力、互相补盲之处，以及可合流沉淀到创作设定的综合结论。',
    ...parentTurns.map((pt, idx) => formatParentTurnContext(`对比分支 #${idx + 1}`, pt)),
  ].join('\n\n');

  const res = await runDeepReadingAction({
    projectPath: projectRoot,
    sessionId: parsed.data.sessionId,
    actionKind: 'compare',
    ...(defaultPageSpec ? { pageSpec: defaultPageSpec } : {}),
    focusPrompt:
      parsed.data.focusPrompt?.trim() ||
      `交叉对比 ${parentTurns.map((p) => p.lens || p.turnId).join(' vs ')} 提炼结构张力与合流结论`,
    parentTurnIds: uniqueParentIds,
    lens,
    derivesKind: 'compare',
    dagContextMarkdown,
    edgeLabel: `compare:${lens}`,
    ...(input.asOfEpisodeId ? { asOfEpisodeId: input.asOfEpisodeId } : {}),
    ...(input.povCharacterId ? { povCharacterId: input.povCharacterId } : {}),
    ...(input.readContext ? { readContext: input.readContext } : {}),
    ...(input.validateReadContext ? { validateReadContext: input.validateReadContext } : {}),
    ...(input.allowedRetrievalTools ? { allowedRetrievalTools: input.allowedRetrievalTools } : {}),
    allowAdult: effectiveAllowAdult,
  });

  if (!res.ok) {
    return {
      ok: false,
      error: res.error ?? 'compare 合流执行失败',
      session: store.getReadingSession(parsed.data.sessionId),
    };
  }

  const updatedSession = store.getReadingSession(parsed.data.sessionId)!;
  const allDagTurns = store.listReadingDagTurns(parsed.data.sessionId);
  const createdTurn = allDagTurns[allDagTurns.length - 1];
  return {
    ok: true,
    session: updatedSession,
    ...(createdTurn ? { createdTurn } : {}),
    graph: buildReadingDagGraphSnapshotFromStore(updatedSession, allDagTurns),
  };
}

/**
 * 换透镜重读（Reread with Lens）：在同一文本锚点上以全新分析透镜做慢镜头重读并对照前轮观察。
 */
export async function rereadWithLens(
  input: ReadingDagRereadInput & DeepReadingContextOptions,
): Promise<ReadingDagMutationResult> {
  const parsed = readingDagRereadInputSchema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      error: `reread 参数无效：${parsed.error.issues.map((i) => i.message).join('; ')}`,
    };
  }
  const projectRoot = path.resolve(parsed.data.projectPath);
  const auth = authorizeReadingSessionWrite(projectRoot, {
    sessionId: parsed.data.sessionId,
    readContext: input.readContext,
    callerAllowAdult: input.allowAdult,
    extraTextInputs: [parsed.data.focusPrompt, parsed.data.lens],
  });
  if (!auth.ok) {
    return { ok: false, error: auth.error };
  }
  const { store, allowAdult: effectiveAllowAdult } = auth;
  const sourceTurn = store.getReadingDagTurn(parsed.data.sourceTurnId);
  if (!sourceTurn || sourceTurn.sessionId !== parsed.data.sessionId) {
    return { ok: false, error: `未找到同会话重读源节点：${parsed.data.sourceTurnId}` };
  }

  const lens = parsed.data.lens.trim();
  const defaultPageSpec =
    parsed.data.pageSpec ?? (sourceTurn.physicalPage ? String(sourceTurn.physicalPage) : undefined);
  const dagContextMarkdown = [
    `## DAG 换透镜慢镜头重读（Reread with Lens: ${lens}）`,
    `请以全新透镜「${lens}」重新精读原典页段，并明确对照源节点（原透镜：${sourceTurn.lens ?? '默认'}）指出新发现的细节、潜台词或修正判断。`,
    formatParentTurnContext('先前读解基线', sourceTurn),
  ].join('\n\n');

  const res = await runDeepReadingAction({
    projectPath: projectRoot,
    sessionId: parsed.data.sessionId,
    actionKind: 'reread',
    ...(defaultPageSpec ? { pageSpec: defaultPageSpec } : {}),
    focusPrompt: parsed.data.focusPrompt?.trim() || `换用「${lens}」透镜慢镜头重读并补充潜台词细节`,
    parentTurnIds: [sourceTurn.turnId],
    lens,
    derivesKind: 'reread',
    dagContextMarkdown,
    edgeLabel: `reread:${lens}`,
    ...(input.asOfEpisodeId ? { asOfEpisodeId: input.asOfEpisodeId } : {}),
    ...(input.povCharacterId ? { povCharacterId: input.povCharacterId } : {}),
    ...(input.readContext ? { readContext: input.readContext } : {}),
    ...(input.validateReadContext ? { validateReadContext: input.validateReadContext } : {}),
    ...(input.allowedRetrievalTools ? { allowedRetrievalTools: input.allowedRetrievalTools } : {}),
    allowAdult: effectiveAllowAdult,
  });

  if (!res.ok) {
    return {
      ok: false,
      error: res.error ?? 'reread 重读执行失败',
      session: store.getReadingSession(parsed.data.sessionId),
    };
  }

  const updatedSession = store.getReadingSession(parsed.data.sessionId)!;
  const allDagTurns = store.listReadingDagTurns(parsed.data.sessionId);
  const createdTurn = allDagTurns[allDagTurns.length - 1];
  return {
    ok: true,
    session: updatedSession,
    ...(createdTurn ? { createdTurn } : {}),
    graph: buildReadingDagGraphSnapshotFromStore(updatedSession, allDagTurns),
  };
}

/**
 * 隐含前提症候深挖（Presuppose Premises）：沿源读解节点追问文本背后未明言的前提、意识形态假设与逻辑盲区。
 */
export async function presupposePremises(
  input: ReadingDagPresupposeInput & DeepReadingContextOptions,
): Promise<ReadingDagMutationResult> {
  const parsed = readingDagPresupposeInputSchema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      error: `presuppose 参数无效：${parsed.error.issues.map((i) => i.message).join('; ')}`,
    };
  }
  const projectRoot = path.resolve(parsed.data.projectPath);
  const auth = authorizeReadingSessionWrite(projectRoot, {
    sessionId: parsed.data.sessionId,
    readContext: input.readContext,
    callerAllowAdult: input.allowAdult,
    extraTextInputs: [parsed.data.focusPrompt, parsed.data.lens],
  });
  if (!auth.ok) {
    return { ok: false, error: auth.error };
  }
  const { store, allowAdult: effectiveAllowAdult } = auth;
  const sourceTurn = store.getReadingDagTurn(parsed.data.sourceTurnId);
  if (!sourceTurn || sourceTurn.sessionId !== parsed.data.sessionId) {
    return { ok: false, error: `未找到同会话源读解节点：${parsed.data.sourceTurnId}` };
  }

  const lens = parsed.data.lens?.trim() || 'symptomatic-premises';
  const defaultPageSpec =
    parsed.data.pageSpec ?? (sourceTurn.physicalPage ? String(sourceTurn.physicalPage) : undefined);
  const dagContextMarkdown = [
    `## DAG 隐含前提症候深挖（Presuppose Premises · 透镜：${lens}）`,
    '请实施症候阅读：找出源文本与前轮读解中「未经论证便默认成立」的隐含前提、时代语境假设、叙述者盲区与被压抑的反例，并点明可转化为小说戏剧冲突的裂隙。',
    formatParentTurnContext('待深挖前提的源读解节点', sourceTurn),
  ].join('\n\n');

  const res = await runDeepReadingAction({
    projectPath: projectRoot,
    sessionId: parsed.data.sessionId,
    actionKind: 'presuppose',
    ...(defaultPageSpec ? { pageSpec: defaultPageSpec } : {}),
    focusPrompt:
      parsed.data.focusPrompt?.trim() ||
      '挖掘源读解背后的隐含前提、逻辑盲区与可反转为剧情张力的症候点',
    parentTurnIds: [sourceTurn.turnId],
    lens,
    derivesKind: 'presuppose',
    dagContextMarkdown,
    edgeLabel: `presuppose:${lens}`,
    ...(input.asOfEpisodeId ? { asOfEpisodeId: input.asOfEpisodeId } : {}),
    ...(input.povCharacterId ? { povCharacterId: input.povCharacterId } : {}),
    ...(input.readContext ? { readContext: input.readContext } : {}),
    ...(input.validateReadContext ? { validateReadContext: input.validateReadContext } : {}),
    ...(input.allowedRetrievalTools ? { allowedRetrievalTools: input.allowedRetrievalTools } : {}),
    allowAdult: effectiveAllowAdult,
  });

  if (!res.ok) {
    return {
      ok: false,
      error: res.error ?? 'presuppose 深挖执行失败',
      session: store.getReadingSession(parsed.data.sessionId),
    };
  }

  const updatedSession = store.getReadingSession(parsed.data.sessionId)!;
  const allDagTurns = store.listReadingDagTurns(parsed.data.sessionId);
  const createdTurn = allDagTurns[allDagTurns.length - 1];
  return {
    ok: true,
    session: updatedSession,
    ...(createdTurn ? { createdTurn } : {}),
    graph: buildReadingDagGraphSnapshotFromStore(updatedSession, allDagTurns),
  };
}

/**
 * 纯只读获取单个共读会话的完整 DAG 图谱快照（零建库、双轨拦截）。
 */
export function getReadingDagGraph(input: {
  projectPath: string;
  sessionId: string;
  readContext?: unknown;
}): ReadingDagGraphResult {
  const projectRoot = path.resolve(input.projectPath);
  const notFound: ReadingDagGraphResult = {
    ok: false,
    error: `未找到共读会话：${input.sessionId}`,
  };
  const allowAdult =
    !isShowcaseSandboxTarget({ projectDir: projectRoot }) &&
    resolveProjectEffectiveRatingTrack(projectRoot, { readContext: input.readContext }).allowAdult;

  return withExistingDeepInquiryStoreReadonly(
    projectRoot,
    (store) => {
      const session = store.getReadingSession(input.sessionId);
      if (!session) return notFound;
      if (!allowAdult) {
        const adultScope = collectDeepInquiryAdultScope(projectRoot);
        if (isReadingSessionAdultRestricted(store, session, adultScope)) return notFound;
      }
      const turns = store.listReadingDagTurns(input.sessionId);
      return {
        ok: true,
        graph: buildReadingDagGraphSnapshotFromStore(session, turns),
      };
    },
    notFound,
  );
}

/**
 * 纯只读投影当前项目活跃共读 DAG 图谱摘要（供 Wave 18BC 胶水层接入 `sessionStateNote.ts`）。
 * 严格遵守 `00000` 沙盒零建库零写入与全龄/R18 双轨 Fail-Closed 拦截。
 */
export function projectActiveReadingGraphSnapshot(
  projectDir: string,
  readContext?: unknown,
): ActiveReadingGraphOverviewSnapshot {
  const projectRoot = path.resolve(projectDir);
  const empty: ActiveReadingGraphOverviewSnapshot = {
    projectPath: projectRoot,
    activeSessions: [],
    totalSessions: 0,
    totalTurns: 0,
    summaryLines: [],
  };

  if (isShowcaseSandboxTarget({ projectDir: projectRoot })) {
    return empty;
  }

  const allowAdult = resolveProjectEffectiveRatingTrack(projectRoot, { readContext }).allowAdult;

  return withExistingDeepInquiryStoreReadonly(
    projectRoot,
    (store) => {
      const allSessions = store.listReadingSessions();
      if (allSessions.length === 0) return empty;
      const adultScope = allowAdult ? null : collectDeepInquiryAdultScope(projectRoot);
      const visibleSessions = adultScope
        ? allSessions.filter((s) => !isReadingSessionAdultRestricted(store, s, adultScope))
        : allSessions;
      if (visibleSessions.length === 0) return empty;

      const activeCandidate = visibleSessions.filter((s) => s.status !== 'completed').slice(0, 5);
      const picked = activeCandidate.length > 0 ? activeCandidate : visibleSessions.slice(0, 3);
      const snapshots = picked.map((session) =>
        buildReadingDagGraphSnapshotFromStore(
          session,
          store.listReadingDagTurns(session.sessionId),
        ),
      );
      const totalTurns = visibleSessions.reduce((acc, s) => acc + s.turnCount, 0);
      const summaryLines = snapshots.map((g) => {
        const dagParts: string[] = [];
        if (g.forkCount > 0) dagParts.push(`fork:${g.forkCount}`);
        if (g.compareCount > 0) dagParts.push(`compare:${g.compareCount}`);
        if (g.rereadCount > 0) dagParts.push(`reread:${g.rereadCount}`);
        if (g.presupposeCount > 0) dagParts.push(`presuppose:${g.presupposeCount}`);
        const lensPart = g.lenses.length > 0 ? ` · 透镜[${g.lenses.slice(0, 4).join('/')}]` : '';
        const dagBadge = dagParts.length > 0 ? ` (${dagParts.join(', ')})` : '';
        return `- 《${g.title}》(\`${g.sessionId}\`, ${g.status})：${g.turnCount} 节点 / ${g.edges.length} 边 / ${g.leafTurnIds.length} 活跃分支${dagBadge}${lensPart}`;
      });

      return {
        projectPath: projectRoot,
        activeSessions: snapshots,
        totalSessions: visibleSessions.length,
        totalTurns,
        summaryLines,
      };
    },
    empty,
  );
}
