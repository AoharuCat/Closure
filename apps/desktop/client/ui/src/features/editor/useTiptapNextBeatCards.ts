import { useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type { Editor } from '@tiptap/react';
import type {
  EpisodeOutline,
  NextBeatCardDto,
  PromiseRegistry,
  SceneGraph,
} from '@closure/shared-contracts';
import { callDesktop, hasDesktopMethod, toDesktopErrorMessage } from '../../shared/api/callDesktop';
import type { TranslateVars } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import type { SelectionInfo } from '../../shared/types/editorSelection';
import { useCocreationModalStore } from '../cocreation/cocreationModalStore';
import {
  resolveInlineChapterCraftContext,
  type InlineAiMode,
  type InlineAiRequest,
} from './inlineAiEdit';
import type { NextBeatCardsPopoverProps, NextBeatCardsState } from './NextBeatCardsPopover';

/** Builds a continuation InlineAiRequest from the current selection or cursor anchor. */
export function buildContinueRequestFromEditor(editor: Editor): InlineAiRequest {
  const { from, to, empty } = editor.state.selection;
  const docSize = editor.state.doc.content.size;
  if (!empty && from < to) {
    return {
      mode: 'continue',
      targetText: editor.state.doc.textBetween(from, to, '\n\n'),
      from: to,
      to,
      prefixContext: editor.state.doc.textBetween(0, to, '\n\n'),
      suffixContext: editor.state.doc.textBetween(to, docSize, '\n\n'),
    };
  }
  const safeDocEnd = Math.max(1, docSize - 1);
  let anchorPos = Math.min(Math.max(1, to), safeDocEnd);
  let prefixBefore = editor.state.doc.textBetween(0, anchorPos, '\n\n');
  if (!prefixBefore.trim() && editor.state.doc.textContent.trim().length > 0) {
    anchorPos = safeDocEnd;
    prefixBefore = editor.state.doc.textBetween(0, anchorPos, '\n\n');
  }
  return {
    mode: 'continue',
    targetText: prefixBefore,
    from: anchorPos,
    to: anchorPos,
    prefixContext: prefixBefore,
    suffixContext: editor.state.doc.textBetween(anchorPos, docSize, '\n\n'),
  };
}

/** Resolves chapter craft context (scene blueprint + prose scale) from current app store state. */
export function resolveEditorCraftSnapshot(projectPath?: string | null) {
  const appState = useAppStore.getState();
  return resolveInlineChapterCraftContext({
    projectPath: projectPath ?? appState.currentProject?.path,
    activePage: appState.activePage,
    mainView: appState.mainView,
    activeFilePath: appState.activeFilePath,
    writingChapterId: appState.writingChapterId,
    activeChapterId: appState.activeChapterId,
    novelChapters: appState.novelChapters,
    writingRulesByPath: appState.projectWritingRulesByPath,
    sceneGraph:
      appState.sceneGraphDraft?.graph ??
      appState.sceneGraphCommitted?.graph ??
      (appState.creativeFields?.scene_graph as SceneGraph | undefined) ??
      null,
    episodeOutlines:
      appState.sceneGraphChapterDraft?.episodeOutlines ??
      appState.sceneGraphCommitted?.episodeOutlines ??
      (appState.creativeFields?.episode_outlines as EpisodeOutline[] | undefined) ??
      null,
  });
}

interface UseTiptapNextBeatCardsOptions {
  editor: Editor | null;
  editable: boolean;
  activeProjectPath: string | null;
  isSandboxShowcase: boolean;
  rawAssetCards: unknown;
  mountedRef: RefObject<boolean>;
  readBaseline: () => { baselineText: string; selectionSnapshot?: SelectionInfo };
  clearInlinePreview: () => void;
  flushChange: () => void;
  onScenarioPivot?: (beatPrompt: string) => void;
  triggerInlineAi: (
    mode: InlineAiMode,
    selectionOverride?: SelectionInfo,
    customInstruction?: string,
  ) => Promise<void> | void;
  t: (key: string, vars?: TranslateVars) => string;
}

/** Manages N4 inline next-beat-card generation, continuation handoff, and scenario pivot transition. */
export function useTiptapNextBeatCards({
  editor,
  editable,
  activeProjectPath,
  isSandboxShowcase,
  rawAssetCards,
  mountedRef,
  readBaseline,
  clearInlinePreview,
  flushChange,
  onScenarioPivot,
  triggerInlineAi,
  t,
}: UseTiptapNextBeatCardsOptions) {
  const [state, setState] = useState<NextBeatCardsState | null>(null);
  const seqRef = useRef(0);
  const { activeFilePath, writingChapterId, activeChapterId, promiseRegistry } = useAppStore(
    useShallow((s) => ({
      activeFilePath: s.activeFilePath,
      writingChapterId: s.writingChapterId,
      activeChapterId: s.activeChapterId,
      promiseRegistry:
        s.sceneGraphCommitted?.promiseRegistry ??
        (s.creativeFields?.promise_registry as PromiseRegistry | undefined),
    })),
  );

  useEffect(() => {
    seqRef.current += 1;
    setState(null);
    return () => {
      seqRef.current += 1;
    };
  }, [
    activeProjectPath,
    isSandboxShowcase,
    editor,
    activeFilePath,
    writingChapterId,
    activeChapterId,
  ]);

  const hookTitleById = useMemo(() => {
    const map = new Map<string, string>();
    const promises = promiseRegistry?.promises;
    if (!Array.isArray(promises)) return map;
    for (const entry of promises) {
      if (
        entry &&
        typeof entry.id === 'string' &&
        typeof entry.title === 'string' &&
        entry.title.trim()
      ) {
        map.set(entry.id, entry.title.trim());
      }
    }
    return map;
  }, [promiseRegistry]);

  const characterNameById = useMemo(() => {
    const map = new Map<string, string>();
    if (!Array.isArray(rawAssetCards)) return map;
    for (const card of rawAssetCards) {
      if (!card || typeof card !== 'object') continue;
      const rec = card as Record<string, unknown>;
      if (typeof rec.id === 'string' && typeof rec.name === 'string' && rec.name.trim()) {
        map.set(rec.id, rec.name.trim());
      }
    }
    return map;
  }, [rawAssetCards]);

  const canScenarioPivot = Boolean(onScenarioPivot || (activeProjectPath && !isSandboxShowcase));

  const request = async () => {
    if (!editable || !editor || editor.isDestroyed) return;
    const { baselineText, selectionSnapshot } = readBaseline();
    clearInlinePreview();

    if (!activeProjectPath || isSandboxShowcase) {
      setState({
        status: 'error',
        cards: [],
        errorMessage: t('editor.nextBeatsNeedProject'),
        baselineText,
        selectionSnapshot,
      });
      return;
    }

    if (!hasDesktopMethod('agent', 'runDrawVariants')) {
      setState({
        status: 'error',
        cards: [],
        errorMessage: t('editor.nextBeatsUnavailable'),
        baselineText,
        selectionSnapshot,
      });
      return;
    }

    const seq = ++seqRef.current;
    setState({ status: 'loading', cards: [], baselineText, selectionSnapshot });

    try {
      const resolvedCraft = resolveEditorCraftSnapshot(activeProjectPath);
      const session = await callDesktop('agent', 'runDrawVariants', {
        projectPath: activeProjectPath,
        ...(resolvedCraft.chapterId ? { targetChapterId: resolvedCraft.chapterId } : {}),
        mode: 'next_beat_cards',
        includeSceneAnchors: true,
        variantCount: 4,
        basePrompt: t('editor.nextBeatsBasePrompt'),
        ...(baselineText ? { baselineText } : {}),
      });
      if (!mountedRef.current || editor.isDestroyed || seqRef.current !== seq) return;
      setState({
        status: 'ready',
        cards: session?.nextBeatCards ?? [],
        baselineText,
        selectionSnapshot,
      });
    } catch (err) {
      if (!mountedRef.current || editor.isDestroyed || seqRef.current !== seq) return;
      setState({
        status: 'error',
        cards: [],
        errorMessage: t('editor.aiErrorFailed', { reason: toDesktopErrorMessage(err) }),
        baselineText,
        selectionSnapshot,
      });
    }
  };

  const continueWithCard = (card: NextBeatCardDto) => {
    if (!editor || editor.isDestroyed) {
      seqRef.current += 1;
      setState(null);
      return;
    }
    const currentSnapshot = readBaseline();
    const savedSelection = state?.selectionSnapshot;
    const baselineMatches =
      state?.baselineText !== undefined && currentSnapshot.baselineText === state.baselineText;
    let selectionToUse: SelectionInfo | undefined;
    if (baselineMatches && savedSelection) {
      const docSize = editor.state.doc.content.size;
      const inBounds =
        savedSelection.from >= 0 &&
        savedSelection.to >= savedSelection.from &&
        savedSelection.to <= docSize;
      const sliceMatches =
        inBounds &&
        (!savedSelection.text.trim() ||
          editor.state.doc.textBetween(savedSelection.from, savedSelection.to, '\n\n') ===
            savedSelection.text);
      if (sliceMatches) {
        selectionToUse = savedSelection;
      }
    }
    const instruction = t('editor.nextBeatsContinueInstruction', {
      title: card.title,
      summary: card.beatSummary,
      emotion: card.emotionShift || '-',
    });
    seqRef.current += 1;
    setState(null);
    void triggerInlineAi('continue', selectionToUse, instruction);
  };

  const scenarioPivotWithCard = (card: NextBeatCardDto) => {
    const pivotPrompt = t('editor.nextBeatsContinueInstruction', {
      title: card.title,
      summary: card.beatSummary,
      emotion: card.emotionShift || '-',
    });
    const liveBaseline = editor && !editor.isDestroyed ? readBaseline().baselineText : undefined;
    const baselineText = liveBaseline || state?.baselineText;
    seqRef.current += 1;
    setState(null);
    if (onScenarioPivot) {
      onScenarioPivot(pivotPrompt);
      return;
    }
    if (!activeProjectPath || isSandboxShowcase) return;
    flushChange();
    const resolvedCraft = resolveEditorCraftSnapshot(activeProjectPath);
    useCocreationModalStore.getState().openDrawModal({
      mode: 'scenario_pivot',
      projectPath: activeProjectPath,
      ...(resolvedCraft.chapterId ? { targetChapterId: resolvedCraft.chapterId } : {}),
      initialPrompt: pivotPrompt,
      ...(baselineText ? { baselineText } : {}),
    });
  };

  const close = () => {
    seqRef.current += 1;
    setState(null);
  };

  const popoverProps: Omit<NextBeatCardsPopoverProps, 't'> | null = state
    ? {
        state,
        characterNameById,
        hookTitleById,
        canScenarioPivot,
        onContinueWithCard: continueWithCard,
        onScenarioPivot: scenarioPivotWithCard,
        onClose: close,
      }
    : null;

  return {
    busy: state?.status === 'loading',
    request,
    popoverProps,
  };
}
