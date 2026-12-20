// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createDefaultWritingRulesConfig,
  type ClosureDesktopApi,
  type WritingRulesConfig,
} from '@closure/shared-contracts';
import type { ChapterCasConflictResponse } from '../src/shared/store/chapterCasSaveHelper';
type DryRunWritingRulesIpcResult = Awaited<
  ReturnType<ClosureDesktopApi['setting']['dryRunWritingRules']>
>;
import { MotionProvider } from '../src/shared/components/motion';
import { useAppStore } from '../src/shared/store/appStore';
import {
  isChapterMarkdownPath,
  patchTabAfterProvenance,
} from '../src/shared/store/chapterCasSaveHelper';
import { registerEditorContentFlush } from '../src/shared/store/editorContentFlush';
import { ChapterProvenanceLockControl } from '../src/features/writing/ChapterProvenanceLockControl';
import { FileConflictBanner } from '../src/features/editor/FileConflictBanner';
import { ContextDeliveryDrawer } from '../src/features/cocreation/ContextDeliveryDrawer';
import { WritingRulesDryRunDrawer } from '../src/features/writing-rules/WritingRulesDryRunDrawer';
import { ConditionalFeedbackSection } from '../src/features/writing-rules/ConditionalFeedbackSection';
import * as sandboxGuard from '../src/features/tour/sandboxGuard';

vi.mock('../src/shared/i18n/useI18n', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/i18n/useI18n')>();
  return {
    ...actual,
    useI18n: () => ({
      t: (key: string, vars?: Record<string, string | number>) =>
        vars ? `${key}:${JSON.stringify(vars)}` : key,
    }),
  };
});

const PROJECT_PATH = '/books/demo-novel';
const CHAPTER_PATH = '/books/demo-novel/chapters/ch-01.md';

function setDesktopBridge(value: unknown) {
  Object.defineProperty(window, 'closureDesktop', {
    configurable: true,
    writable: true,
    value,
  });
}

function wrap(node: React.ReactElement) {
  return render(<MotionProvider>{node}</MotionProvider>);
}

function resetStore() {
  useAppStore.setState({
    resolvedLocale: 'zh-CN',
    currentProject: {
      projectId: 'proj-1',
      name: 'Demo Novel',
      path: PROJECT_PATH,
      type: 'novel',
    } as never,
    agentSessionId: 'sess-1',
    openFiles: [],
    activeFilePath: null,
    recentlyClosed: [],
    pinnedPaths: new Set(),
    pendingCloseConfirm: null,
    pendingBulkClose: null,
  });
}

const conflictWithoutOverlap: ChapterCasConflictResponse = {
  ok: false,
  kind: 'cas-conflict',
  chapterId: 'ch-01',
  expectedContentHash: 'hash-old',
  actualContentHash: 'hash-disk',
  currentDiskContent: 'disk text',
  mergePreview: {
    ok: true,
    strategy: 'char_auto_merged',
    hasConflict: false,
    conflictCount: 0,
    autoMergedHunkCount: 1,
    mergedText: 'merged clean text',
    hasLockedViolation: false,
    conflicts: [],
  },
};

const conflictWithOverlap: ChapterCasConflictResponse = {
  ok: false,
  kind: 'cas-conflict',
  chapterId: 'ch-01',
  expectedContentHash: 'hash-old',
  actualContentHash: 'hash-disk',
  currentDiskContent: 'disk text',
  mergePreview: {
    ok: false,
    strategy: 'conflict',
    hasConflict: true,
    conflictCount: 1,
    autoMergedHunkCount: 0,
    mergedText: 'conflict merged draft',
    hasLockedViolation: true,
    conflicts: [
      {
        index: 0,
        overlapBaseStart: 0,
        overlapBaseEnd: 4,
        windowBaseStart: 0,
        windowBaseEnd: 4,
        prefixContext: '',
        suffixContext: '',
        baseExcerpt: 'base line',
        mainExcerpt: 'disk line',
        branchExcerpt: 'local line',
        locked: true,
      },
    ],
  },
};

describe('Wave 1 UI-1 & UI-6', () => {
  beforeEach(() => {
    resetStore();
    setDesktopBridge(undefined);
  });

  afterEach(() => {
    cleanup();
    setDesktopBridge(undefined);
    vi.restoreAllMocks();
  });

  it('ChapterProvenanceLockControl derives lock state, blocks sandbox, and handles lock IPC + CAS conflict', async () => {
    const notifySpy = vi.spyOn(sandboxGuard, 'notifySandboxReadonly').mockImplementation(() => {});
    const setProvenanceLock = vi.fn().mockResolvedValue({
      ok: true,
      chapterId: 'ch-01',
      relativePath: 'chapters/ch-01.md',
      provenance: 'human_locked',
      locked: true,
      contentHash: 'hash-locked',
      writtenContent: '---\nauthor_provenance: human_locked\n---\nbody',
    });
    setDesktopBridge({ chapter: { setProvenanceLock } });
    useAppStore
      .getState()
      .openFile(CHAPTER_PATH, 'ch-01.md', '---\nauthor_provenance: ai_generated\n---\nbody');

    const { rerender } = wrap(
      <ChapterProvenanceLockControl
        projectPath={PROJECT_PATH}
        chapterId="ch-01"
        manuscriptPath={CHAPTER_PATH}
        readOnly
      />,
    );
    fireEvent.click(screen.getByTestId('chapter-provenance-lock-btn'));
    expect(notifySpy).toHaveBeenCalledTimes(1);
    expect(setProvenanceLock).not.toHaveBeenCalled();

    rerender(
      <MotionProvider>
        <ChapterProvenanceLockControl
          projectPath={PROJECT_PATH}
          chapterId="ch-01"
          manuscriptPath={CHAPTER_PATH}
          readOnly={false}
        />
      </MotionProvider>,
    );
    fireEvent.click(screen.getByTestId('chapter-provenance-lock-btn'));
    await waitFor(() => expect(setProvenanceLock).toHaveBeenCalledTimes(1));
    expect(useAppStore.getState().openFiles[0].casContentHash).toBe('hash-locked');
    expect(screen.getByTestId('chapter-provenance-lock-btn')).toHaveAttribute(
      'aria-pressed',
      'true',
    );

    setProvenanceLock.mockResolvedValueOnce(conflictWithOverlap);
    fireEvent.click(screen.getByTestId('chapter-provenance-lock-btn'));
    await waitFor(() => expect(useAppStore.getState().openFiles[0].casConflict).toBeDefined());
  });

  it('fileTabsSlice uses project.writeFileCas for chapters and keeps fs.writeFile for non-chapters', async () => {
    expect(isChapterMarkdownPath(CHAPTER_PATH)).toBe(true);
    expect(isChapterMarkdownPath('/books/demo-novel/notes/idea.md')).toBe(false);

    const writeFileCas = vi.fn().mockResolvedValueOnce(conflictWithoutOverlap);
    const writeFile = vi.fn().mockResolvedValue(true);
    const readFile = vi.fn().mockResolvedValue('base');
    setDesktopBridge({ project: { writeFileCas }, fs: { writeFile, readFile } });

    useAppStore.getState().openFile(CHAPTER_PATH, 'ch-01.md', 'base');
    useAppStore.getState().updateFileContent(CHAPTER_PATH, 'local draft');
    const ok = await useAppStore.getState().saveFile(CHAPTER_PATH);
    expect(ok).toBe(false);
    expect(writeFileCas).toHaveBeenCalledTimes(1);
    expect(writeFile).not.toHaveBeenCalled();
    expect(useAppStore.getState().openFiles[0].content).toBe('local draft');
    expect(useAppStore.getState().openFiles[0].casConflict).toEqual(conflictWithoutOverlap);

    const notePath = '/books/demo-novel/notes/idea.md';
    useAppStore.getState().openFile(notePath, 'idea.md', 'old note');
    useAppStore.getState().updateFileContent(notePath, 'new note');
    const noteOk = await useAppStore.getState().saveFile(notePath);
    expect(noteOk).toBe(true);
    expect(writeFile).toHaveBeenCalledWith(notePath, 'new note', 'old note');
  });

  it('FileConflictBanner renders Fluent AlertBanner for clean merge and overlapping CAS conflicts', async () => {
    const writeFileCas = vi.fn().mockResolvedValue({
      ok: true,
      chapterId: 'ch-01',
      relativePath: 'chapters/ch-01.md',
      contentHash: 'hash-merged',
      writtenContent: 'merged clean text',
    });
    setDesktopBridge({ project: { writeFileCas } });
    useAppStore.getState().openFile(CHAPTER_PATH, 'ch-01.md', 'base');
    useAppStore.getState().setTabCasConflict(CHAPTER_PATH, conflictWithoutOverlap);

    const { rerender } = wrap(<FileConflictBanner file={useAppStore.getState().openFiles[0]} />);
    expect(screen.getByTestId('file-cas-conflict-banner')).toBeTruthy();
    expect(screen.getByTestId('cas-apply-safe-merge-btn')).toBeTruthy();
    fireEvent.click(screen.getByTestId('cas-apply-safe-merge-btn'));
    await waitFor(() => expect(writeFileCas).toHaveBeenCalledTimes(1));
    expect(writeFileCas).toHaveBeenCalledWith(
      expect.objectContaining({ content: 'merged clean text', expectedContentHash: 'hash-disk' }),
    );

    act(() => {
      useAppStore.getState().setTabCasConflict(CHAPTER_PATH, conflictWithOverlap);
    });
    rerender(
      <MotionProvider>
        <FileConflictBanner file={useAppStore.getState().openFiles[0]} />
      </MotionProvider>,
    );
    expect(screen.getByTestId('cas-toggle-preview-btn')).toBeTruthy();
    fireEvent.click(screen.getByTestId('cas-toggle-preview-btn'));
    expect(screen.getByTestId('cas-merge-preview-panel')).toBeTruthy();
    expect(screen.getByTestId('cas-conflict-window-0')).toBeTruthy();
    expect(screen.getByTestId('cas-overwrite-mine-btn')).toBeTruthy();
    expect(screen.getByTestId('cas-reload-disk-btn')).toBeTruthy();
  });

  it('ContextDeliveryDrawer renders read-only delivery receipt without any editor inputs', async () => {
    const listFinalContextSnapshots = vi.fn().mockResolvedValueOnce({
      sessionId: 'sess-1',
      maxSlots: 5,
      slots: [],
    });
    setDesktopBridge({
      workbench: {
        previewZeroLlmRecall: vi.fn(),
        listFinalContextSnapshots,
        clearFinalContextSnapshots: vi.fn(),
      },
    });

    const { rerender } = wrap(
      <ContextDeliveryDrawer
        open
        onClose={vi.fn()}
        projectPath={PROJECT_PATH}
        sessionId="sess-1"
      />,
    );
    await waitFor(() => expect(screen.getByTestId('context-delivery-empty')).toBeTruthy());

    listFinalContextSnapshots.mockResolvedValueOnce({
      sessionId: 'sess-1',
      maxSlots: 5,
      slots: [
        {
          slotSeq: 1,
          sessionId: 'sess-1',
          turnId: 'turn-1',
          recordedAt: 1,
          compactionEpoch: 0,
          contextWindowTokens: 32000,
          totalEstimatedTokens: 4200,
          utilizationPercent: 13,
          tiers: [],
          prunedItems: [],
          payloadDigest: 'd',
          payloadSha256: 's',
          redactionCount: 0,
          deliveryReceipt: {
            schemaVersion: 1,
            episodeId: 'ep-1',
            effectiveEpisodeIds: ['ep-1'],
            totalEstimatedTokens: 4200,
            selectedCount: 1,
            compressedCount: 1,
            droppedCount: 0,
            missingRequiredCount: 0,
            mutedClosureSlots: ['legacy_hint'],
            blocks: [
              {
                blockId: 'chapter_nodes',
                status: 'selected',
                required: true,
                estimatedTokens: 3000,
                charLength: 5000,
              },
              {
                blockId: 'spatial_world_sim',
                status: 'compressed',
                required: false,
                estimatedTokens: 1200,
                charLength: 2000,
                reason: 'budget trimmed',
              },
            ],
          },
        },
      ],
    });
    rerender(
      <MotionProvider>
        <ContextDeliveryDrawer
          open={false}
          onClose={vi.fn()}
          projectPath={PROJECT_PATH}
          sessionId="sess-1"
        />
      </MotionProvider>,
    );
    rerender(
      <MotionProvider>
        <ContextDeliveryDrawer
          open
          onClose={vi.fn()}
          projectPath={PROJECT_PATH}
          sessionId="sess-1"
        />
      </MotionProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('context-delivery-summary')).toBeTruthy());
    expect(screen.getByTestId('delivery-block-chapter_nodes')).toBeTruthy();
    expect(screen.getByTestId('context-delivery-muted-notice')).toBeTruthy();
    expect(document.querySelector('textarea')).toBeNull();
    expect(document.querySelector('input')).toBeNull();
  });

  it('WritingRulesDryRunDrawer calls setting.dryRunWritingRules without allowAdult', async () => {
    const result: DryRunWritingRulesIpcResult = {
      effectiveRatingTrack: { allowAdult: false } as never,
      allowAdult: false,
      effectiveAutoRewrite: true,
      matchedRules: [
        {
          ruleId: 'r1',
          title: '少用抽象词',
          matched: true,
          autoRewriteEligible: true,
          ruleLayer: 'style',
          ratingScope: 'general',
          priority: 10,
        },
      ],
      excludedRules: [
        {
          ruleId: 'r2',
          title: '成人规则',
          matched: false,
          exclusionReason: 'adult_track_blocked',
          autoRewriteEligible: false,
          ruleLayer: 'style',
          ratingScope: 'adult_only',
          priority: 5,
        },
      ],
      ruleEvaluations: [],
      ephemeralNoteWouldApply: true,
      compiledPromptPreview: 'compiled prompt text',
      forbiddenTermHits: [{ term: '不禁', count: 2 }],
      estimatedPromptTokens: 280,
    };
    const dryRunWritingRules = vi.fn().mockResolvedValue(result);
    setDesktopBridge({ setting: { dryRunWritingRules } });

    wrap(
      <WritingRulesDryRunDrawer
        open
        onClose={vi.fn()}
        projectPath={PROJECT_PATH}
        novelChapters={[{ id: 'ch-01', title: '第一章' }]}
      />,
    );
    fireEvent.change(screen.getByTestId('writing-rules-dryrun-sample-input'), {
      target: { value: '他不禁叹了口气' },
    });
    fireEvent.click(screen.getByTestId('writing-rules-dryrun-run-btn'));
    await waitFor(() => expect(screen.getByTestId('writing-rules-dryrun-result')).toBeTruthy());
    const callArg = dryRunWritingRules.mock.calls[0][0];
    expect(callArg).not.toHaveProperty('allowAdult');
    expect(screen.getByTestId('writing-rules-dryrun-matched-list')).toHaveTextContent('少用抽象词');
    expect(screen.getByTestId('writing-rules-dryrun-excluded-list')).toHaveTextContent('成人规则');
    expect(screen.getByTestId('writing-rules-dryrun-forbidden-list')).toHaveTextContent(
      'forbiddenHitBadge',
    );
  });

  it('ConditionalFeedbackSection toggles autoRewrite on draft form and rule card, disables on narrative layer', () => {
    let cfg: WritingRulesConfig = {
      ...createDefaultWritingRulesConfig(),
      conditionalFeedbackRules: [
        {
          id: 'r-style',
          title: '风格规则',
          instruction: '动作替代形容词',
          enabled: true,
          applyTo: ['write'],
          condition: { always: true },
          ratingScope: 'general',
          ruleLayer: 'style',
          autoRewrite: true,
        },
        {
          id: 'r-narr',
          title: '叙事规则',
          instruction: '保持伏笔线索',
          enabled: true,
          applyTo: ['review'],
          condition: { always: true },
          ratingScope: 'general',
          ruleLayer: 'narrative',
        },
      ],
    };
    const onChange = vi.fn((next: WritingRulesConfig) => {
      cfg = next;
    });
    wrap(
      <ConditionalFeedbackSection
        config={cfg}
        allowAdult={false}
        onChange={onChange}
        t={(k) => k}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'conditionalFeedback.sectionTitle' }));
    const styleSwitch = screen.getByTestId('cf-auto-rewrite-toggle-r-style');
    const narrSwitch = screen.getByTestId('cf-auto-rewrite-toggle-r-narr');
    expect(narrSwitch).toBeDisabled();
    fireEvent.click(styleSwitch);
    expect(cfg.conditionalFeedbackRules[0]?.autoRewrite).toBe(false);

    fireEvent.click(screen.getByTestId('cf-add-rule-btn'));
    expect(screen.getByTestId('cf-form-auto-rewrite')).toBeTruthy();
  });

  it('BLOCKER #1: locking a dirty tab saves first, aborts on failure, and preserves in-flight edits', async () => {
    const writeFileCas = vi.fn().mockResolvedValueOnce(conflictWithOverlap);
    const setProvenanceLock = vi.fn().mockResolvedValue({
      ok: true,
      chapterId: 'ch-01',
      relativePath: 'chapters/ch-01.md',
      provenance: 'human_locked',
      locked: true,
      contentHash: 'hash-locked',
      writtenContent: '---\nauthor_provenance: human_locked\n---\nsaved body',
    });
    setDesktopBridge({ project: { writeFileCas }, chapter: { setProvenanceLock } });
    useAppStore
      .getState()
      .openFile(CHAPTER_PATH, 'ch-01.md', '---\nauthor_provenance: ai_generated\n---\nold body');
    useAppStore
      .getState()
      .updateFileContent(CHAPTER_PATH, '---\nauthor_provenance: ai_generated\n---\nunsaved draft');

    wrap(
      <ChapterProvenanceLockControl
        projectPath={PROJECT_PATH}
        chapterId="ch-01"
        manuscriptPath={CHAPTER_PATH}
        readOnly={false}
      />,
    );
    fireEvent.click(screen.getByTestId('chapter-provenance-lock-btn'));
    await waitFor(() => expect(writeFileCas).toHaveBeenCalledTimes(1));
    expect(setProvenanceLock).not.toHaveBeenCalled();
    expect(useAppStore.getState().openFiles[0].content).toContain('unsaved draft');

    const patched = patchTabAfterProvenance(
      {
        ...useAppStore.getState().openFiles[0],
        content: '---\nauthor_provenance: ai_generated\n---\nin-flight edit',
        savedContent: '---\nauthor_provenance: ai_generated\n---\nsaved body',
      },
      '---\nauthor_provenance: human_locked\n---\nsaved body',
      'hash-locked-2',
    );
    expect(patched.content).toContain('author_provenance: human_locked');
    expect(patched.content).toContain('in-flight edit');
    expect(patched.casContentHash).toBe('hash-locked-2');
    expect(patched.content).not.toBe(patched.savedContent);
  });

  it('BLOCKER #2: reconcileExternalFile and ensureFileTabLoaded clear stale CAS hash and update base', async () => {
    const readFile = vi.fn().mockResolvedValue('disk-v2');
    setDesktopBridge({ fs: { readFile } });
    useAppStore.getState().openFile(CHAPTER_PATH, 'ch-01.md', 'disk-v1');
    useAppStore.getState().applyTabProvenanceUpdate(CHAPTER_PATH, 'disk-v1', 'hash-v1');
    expect(useAppStore.getState().openFiles[0].casContentHash).toBe('hash-v1');

    useAppStore.getState().reconcileExternalFile(CHAPTER_PATH, 'disk-v2', 'disk-v1');
    const synced = useAppStore.getState().openFiles[0];
    expect(synced.content).toBe('disk-v2');
    expect(synced.casBaseContent).toBe('disk-v2');
    expect(synced.casContentHash).toBeUndefined();

    useAppStore.setState({
      openFiles: [
        {
          id: 'tab-unloaded',
          path: CHAPTER_PATH,
          name: 'ch-01.md',
          content: '',
          savedContent: '',
          kind: 'text',
          unloaded: true,
          casContentHash: 'stale-hash',
          casBaseContent: 'stale-base',
        },
      ],
    });
    await useAppStore.getState().ensureFileTabLoaded(CHAPTER_PATH);
    const loaded = useAppStore.getState().openFiles[0];
    expect(loaded.casBaseContent).toBe('disk-v2');
    expect(loaded.casContentHash).toBeUndefined();
  });

  it('MAJOR #3: conflict banner interpolates count, applyCasMerge flushes first, and keepLocalVersion forwards forceOverwrite', async () => {
    const writeFileCas = vi.fn().mockResolvedValue({
      ok: true,
      chapterId: 'ch-01',
      relativePath: 'chapters/ch-01.md',
      contentHash: 'hash-after',
      writtenContent: 'merged clean text',
    });
    setDesktopBridge({ project: { writeFileCas } });
    useAppStore.getState().openFile(CHAPTER_PATH, 'ch-01.md', 'base');
    useAppStore.getState().setTabCasConflict(CHAPTER_PATH, conflictWithOverlap);
    wrap(<FileConflictBanner file={useAppStore.getState().openFiles[0]} />);
    expect(screen.getByTestId('file-cas-conflict-banner')).toHaveTextContent(
      'writing.cas.overlapConflictTitle:{"count":1}',
    );

    const order: string[] = [];
    let pendingFlush: string | null = 'stale-flushed-edit';
    const unregister = registerEditorContentFlush(() => {
      if (pendingFlush === null) return;
      order.push('flush');
      useAppStore.getState().updateFileContent(CHAPTER_PATH, pendingFlush);
      pendingFlush = null;
    });
    writeFileCas.mockImplementationOnce(async (input) => {
      order.push(`write:${input.content}`);
      return {
        ok: true,
        chapterId: 'ch-01',
        relativePath: 'chapters/ch-01.md',
        contentHash: 'hash-merged',
        writtenContent: input.content,
      };
    });
    const ok = await useAppStore
      .getState()
      .applyCasMerge(CHAPTER_PATH, 'merged clean text', 'hash-disk', 'disk text');
    unregister();
    expect(ok).toBe(true);
    expect(order[0]).toBe('flush');
    expect(order[1]).toBe('write:merged clean text');

    useAppStore.getState().keepLocalVersion(CHAPTER_PATH);
    useAppStore.getState().updateFileContent(CHAPTER_PATH, 'forced draft');
    writeFileCas.mockResolvedValueOnce({
      ok: true,
      chapterId: 'ch-01',
      relativePath: 'chapters/ch-01.md',
      contentHash: 'hash-forced',
      writtenContent: 'forced draft',
    });
    await useAppStore.getState().saveFile(CHAPTER_PATH);
    expect(writeFileCas).toHaveBeenLastCalledWith(
      expect.objectContaining({ content: 'forced draft', forceOverwrite: true }),
    );
  });

  it('MAJOR #6: editing a narrative rule disables autoRewrite and preserves ruleLayer, ttl, and philosophyLenses', () => {
    let cfg: WritingRulesConfig = {
      ...createDefaultWritingRulesConfig(),
      conditionalFeedbackRules: [
        {
          id: 'r-narr-edit',
          title: '叙事保护规则',
          instruction: '维持核心悬念',
          enabled: true,
          applyTo: ['review'],
          condition: {
            sceneTags: ['夜晚'],
            philosophyLenses: ['tragic_irony'],
          },
          ratingScope: 'general',
          ruleLayer: 'narrative',
          ttl: { expiresAfterChapters: 5 },
          autoRewrite: false,
        },
      ],
    };
    const onChange = vi.fn((next: WritingRulesConfig) => {
      cfg = next;
    });
    wrap(
      <ConditionalFeedbackSection
        config={cfg}
        allowAdult={false}
        onChange={onChange}
        t={(k) => k}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'conditionalFeedback.sectionTitle' }));
    fireEvent.click(screen.getByTestId('cf-edit-r-narr-edit'));
    expect(screen.getByTestId('cf-form-auto-rewrite')).toBeDisabled();
    fireEvent.change(screen.getByTestId('cf-form-title'), { target: { value: '叙事保护规则v2' } });
    fireEvent.click(screen.getByTestId('cf-save-rule-btn'));
    const saved = cfg.conditionalFeedbackRules[0]!;
    expect(saved.title).toBe('叙事保护规则v2');
    expect(saved.ruleLayer).toBe('narrative');
    expect(saved.ttl).toEqual({ expiresAfterChapters: 5 });
    expect(saved.condition.philosophyLenses).toEqual(['tragic_irony']);
    expect(saved.autoRewrite).toBe(false);
  });
});
