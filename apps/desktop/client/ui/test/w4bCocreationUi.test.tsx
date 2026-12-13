import { readdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ModelConfig } from '@closure/shared-contracts';
import { FluentProvider, webLightTheme } from '@fluentui/react-components';
import { AppConfirmDialog } from '../src/shared/components/shells';
import { _resetI18nCacheForTest, _seedI18nMessagesForTest } from '../src/shared/i18n/useI18n';
import { useAppStore } from '../src/shared/store/appStore';
import { useConfirmStore } from '../src/shared/store/confirmStore';
import { useModalStackStore } from '../src/shared/store/modalStackStore';
import { useToastStore } from '../src/shared/store/toastStore';
import { resetPendingEditCoordinatorForTests } from '../src/shared/store/pendingEditCoordinator';
import { StyleLearningDrawer } from '../src/features/cocreation/StyleLearningDrawer';
import { RecallPreviewDrawer } from '../src/features/cocreation/RecallPreviewDrawer';
import { FinalContextInspectorModal } from '../src/features/cocreation/FinalContextInspectorModal';
import { ForeshadowFooterBar } from '../src/features/cocreation/ForeshadowFooterBar';
import { ForeshadowGanttChart } from '../src/features/cocreation/ForeshadowGanttChart';
import { VolumeRetrospectivePanel } from '../src/features/cocreation/VolumeRetrospectivePanel';
import { DrawVariantsModal } from '../src/features/cocreation/DrawVariantsModal';
import { SafeEntityRenameModal } from '../src/features/cocreation/SafeEntityRenameModal';
import { TurnReverseUndoAction } from '../src/features/cocreation/TurnReverseUndoAction';
import {
  WritingCocreationToolbarSlot,
  openWritingCocreationSurface,
} from '../src/features/cocreation/WritingCocreationSlot';
import {
  AgentCocreationOverlays,
  AgentInputCocreationSlot,
  openAgentCocreationModal,
} from '../src/features/cocreation/AgentCocreationSlot';
import { SettingCocreationRenameSlot } from '../src/features/cocreation/SettingCocreationRenameSlot';

const HERE = dirname(fileURLToPath(import.meta.url));
const COCREATION_DIR = resolve(HERE, '../src/features/cocreation');

const TEST_MODEL_CONFIG: ModelConfig = {
  keys: [
    {
      id: 'k1',
      name: 'Primary',
      baseUrl: 'https://api.example.com',
      apiKey: 'sk-test',
      models: [{ id: 'writer-pro', alias: 'Writer Pro', capability: 'text', enabled: true }],
    },
  ],
};

function renderWithProvider(ui: React.ReactElement) {
  return render(
    <FluentProvider theme={webLightTheme}>
      {ui}
      <AppConfirmDialog />
    </FluentProvider>,
  );
}

function seedTestI18n() {
  _seedI18nMessagesForTest('zh-CN', {
    common: { confirm: 'Confirm', cancel: 'Cancel' },
    fluent: { close: 'Close' },
    panel: { loading: 'Loading...' },
    cocreation: {
      common: {
        loading: 'Loading...',
        saving: 'Saving...',
        save: 'Save',
        cancel: 'Cancel',
        close: 'Close',
        back: 'Back',
        delete: 'Delete',
        refresh: 'Refresh',
        expand: 'Expand',
        collapse: 'Collapse',
        loadFailed: 'Load failed',
        actionFailed: 'Action failed',
        openModelSettings: 'Open Model Settings',
        chapterNumber: 'Ch.{order}',
        bridgeUnavailableTitle: 'Co-Creation Kernel Unavailable',
        bridgeUnavailableDesc: 'Open a project to use this feature.',
        track: {
          all_ages: 'All Ages',
          adult_only: 'Adult Track',
          dual_track_public: 'Dual Public',
          dual_track_adult: 'Dual Adult',
        },
      },
      style: {
        title: 'Style Learning',
        subtitle: 'Learn voice from author revisions',
        profileTitle: 'Style Profile',
        recordButton: 'Record Sample',
        recordFormTitle: 'Record Revision Pair',
        submitRecord: 'Save Sample',
        approve: 'Approve',
        reject: 'Reject',
        beforeTextLabel: 'AI Draft',
        afterTextLabel: 'Author Final',
        chapterTitleLabel: 'Chapter',
        chapterTitlePlaceholder: 'Chapter title',
        beforeTextPlaceholder: 'Before',
        afterTextPlaceholder: 'After',
        authorNoteLabel: 'Note',
        authorNotePlaceholder: 'Note',
        recordHint: 'Recorded locally',
        sampleCount: '{count} samples',
        charRatioBadge: '{ratio}x',
        slopDropBadge: 'Slop -{value}',
        filter: { all: 'All', pending: 'Pending', approved: 'Approved', rejected: 'Rejected' },
        status: { pending: 'Pending', approved: 'Approved', rejected: 'Rejected' },
        kpi: {
          approved: 'Approved',
          pending: 'Pending',
          charRatio: 'Char Ratio',
          slopReduction: 'Slop Drop',
        },
        toast: {
          approve: 'Approved',
          reject: 'Rejected',
          delete: 'Deleted',
          recorded: 'Recorded',
          noDiff: 'No diff',
        },
        trait: { tighterProse: 'Tighter prose' },
      },
      recall: {
        title: 'Zero-LLM Recall Preview',
        subtitle: 'Preview 3-way recall at zero token cost',
        zeroLlmBadge: '0 LLM',
        queryLabel: 'Query',
        queryPlaceholder: 'Enter query...',
        horizonLabel: 'Horizon',
        horizonChapterOption: 'Ch.{order} {title}',
        budgetLabel: 'Budget',
        budgetOption: '{tokens} tokens',
        zeroCostHint: 'Zero LLM calls',
        runPreview: 'Run Recall Preview',
        llmCallsCount: '{count} LLM Calls',
        trackBadge: 'Track: {track}',
        totalTokensBadge: '{tokens} tokens',
        excludedBadge: 'Filtered: {count}',
        delimitersBalanced: 'Balanced',
        delimitersUnbalanced: 'Unbalanced',
        tiersTitle: '4-Tier Budget',
        tier: { L0: 'L0 Core', L1: 'L1 Cards', L2: 'L2 Recent', L3: 'L3 Recall' },
        truncated: 'Truncated',
        channelsTitle: '3-Way Retrieval',
        channel: {
          fts5: 'FTS5',
          vecPrimary: 'Vec Primary',
          vecResidual: 'Vec Residual',
          storyGraph: 'StoryGraph',
        },
        backfilledTitle: 'Backfilled ({count})',
        hitsTitle: 'Hits ({count})',
        rrfScore: 'RRF {score}',
        assembledPromptTitle: 'Assembled Prompt',
      },
      inspector: {
        title: '5-Slot Final Context Inspector',
        subtitle: 'Up to {maxSlots} slots in memory',
        clearAction: 'Clear Slots',
        clearConfirmTitle: 'Clear Context Slots?',
        clearConfirmMessage: 'All cached slots will be cleared.',
        slotsAria: 'Context slots',
        slotLabel: 'Slot #{seq} ({percent}%)',
        kpi: {
          utilization: 'Utilization',
          tokens: 'Tokens',
          compaction: 'Compaction',
          redactions: 'Redactions',
        },
        tierBreakdownTitle: 'Tier Breakdown',
        turnMeta: 'Turn {turnId} · {sha}',
        tierStat: '{tokens}t ({percent}%) · {items}',
        prunedTitle: 'Pruned ({count})',
        savedTokens: '-{tokens}t',
        payloadTitle: 'Redacted Payload',
        sanitizedBadge: 'Sanitized',
        toast: { cleared: 'Cleared' },
      },
      foreshadow: {
        ganttTitle: 'Suspense Gantt',
        ganttSubtitle: 'Pure CSS timeline',
        addButton: 'Add Thread',
        formTitle: 'Record Thread',
        formHint: 'Saved to SQLite',
        threadColumn: 'Thread',
        currentCursor: 'Now Ch.{order}',
        holderBadge: 'Holder: {name}',
        spanLabel: 'Ch.{start}-{end}',
        detailLine: 'Ch.{start} to Ch.{end} ({span} ch)',
        deadlineNote: 'Deadline Ch.{chapter}',
        field: {
          title: 'Title',
          titlePlaceholder: 'Thread title',
          kind: 'Kind',
          status: 'Status',
          plantedChapter: 'Planted Ch',
          deadlineChapter: 'Deadline Ch',
          deadlinePlaceholder: 'Optional',
          holderCharacter: 'Holder',
          holderPlaceholder: 'Character',
          summary: 'Summary',
          summaryPlaceholder: 'Summary',
        },
        kind: {
          foreshadow: 'Foreshadow',
          promise: 'Promise',
          info_gap: 'Info Gap',
          mystery: 'Mystery',
        },
        status: {
          planted: 'Planted',
          echoed: 'Echoed',
          overdue: 'Overdue',
          resolved: 'Resolved',
          abandoned: 'Abandoned',
        },
        badge: {
          overdue: 'Overdue {count}',
          dueSoon: 'Due soon {count}',
          infoGap: 'Info gap {count}',
        },
        legend: {
          planted: 'Planted',
          resolved: 'Resolved',
          overdue: 'Overdue',
          infoGap: 'Info Gap',
        },
        footer: {
          clear: 'No urgent threads',
          overduePart: '{count} overdue',
          dueSoonPart: '{count} due soon',
          infoGapPart: '{count} info gaps',
          withTop: '{summary} · {title}',
          withTopAndHolder: '{summary} · {title} ({holder})',
          openTooltip: 'Open Suspense Gantt',
        },
        toast: { saved: 'Saved thread' },
      },
      retro: {
        title: 'Volume Retrospective',
        subtitle: 'Review volume arcs & carry-over',
        buildButton: 'Build Retrospective',
        loadNextOpening: 'Next Volume Opening',
        pacingTitle: 'Pacing Summary',
        growthTitle: 'Character Growth',
        unresolvedListTitle: 'Unresolved Threads',
        handoffTitle: 'Volume Handoff',
        nextOpeningTitle: 'Vol.{volume} Opening Handoff',
        carryOverCount: '{count} carry-over',
        field: {
          volumeIndex: 'Volume #',
          volumeTitle: 'Title',
          volumeTitlePlaceholder: 'Title',
          startChapter: 'Start Ch',
          endChapter: 'End Ch',
        },
        kpi: {
          fulfillment: 'Fulfillment',
          unresolved: 'Unresolved',
          infoGaps: 'Info Gaps',
          growthCount: 'Growth',
        },
        pacing: {
          empty: 'No pacing data',
          summary: '{chapterCount} ch · avg {avgWordCountPerChapter} words',
        },
        toast: { built: 'Retrospective built', noOpeningContext: 'None found' },
      },
      pov: {
        title: '4-Verb POV Omniscient Audit',
        subtitle: 'Check character knowledge boundaries',
        runButton: 'Run POV Audit',
        characterLabel: 'Character',
        characterPlaceholder: 'Name',
        knowledgeKeyLabel: 'Knowledge Key',
        knowledgeKeyPlaceholder: 'secret_key',
        quoteLabel: 'Quote',
        quotePlaceholder: 'Quote',
        chapterTextLabel: 'Chapter Text',
        chapterTextPlaceholder: 'Text',
        passTitle: 'No POV Leaks',
        leakTitle: '{count} POV Leak(s) Detected',
        checkedSummary: 'Checked {checked}, skipped {skipped}',
        leakType: {
          'unacquired-knowledge': 'Unacquired Knowledge',
          'mistaken-belief-violation': 'Mistaken Belief Violation',
        },
      },
      draw: {
        title: 'Draw Mode Multi-Draft',
        subtitle: 'Compare 2-4 prose variants',
        textOnlyBadge: 'Text Only',
        targetChapterLabel: 'Target Chapter',
        targetChapterPlaceholder: 'Select target chapter...',
        noTargetChapterHint: 'Create or select a chapter before adopting a candidate.',
        basePromptLabel: 'Scene Prompt',
        basePromptPlaceholder: 'Describe scene...',
        directionsTitle: 'Directions ({count})',
        addDirection: 'Add Direction',
        removeDirection: 'Remove',
        directionLabelAria: 'Direction {index} label',
        directionLabelPlaceholder: 'Label',
        directionStyleAria: 'Direction {index} prompt',
        directionStylePlaceholder: 'Style prompt',
        runButton: 'Draw {count} Variants',
        generating: 'Generating...',
        generatingDesc: 'Running {count} variants',
        resultsTitle: 'Candidates ({count})',
        winnerBadge: 'Winner',
        charsBadge: '{count} chars',
        errorBadge: 'Failed',
        dialogueRatio: 'Dialogue {percent}%',
        avgSentence: 'Avg {value}',
        latencyMs: '{ms}ms',
        adoptAction: 'Adopt & Write',
        adoptedLabel: 'Adopted',
        adoptConfirmTitle: 'Adopt Variant?',
        adoptConfirmMessage: 'Write "{label}" to chapter?',
        noModelBadge: 'Model Required',
        noModelTitle: 'Configure a Text Model First',
        noModelDesc: 'Enable at least one text model to use Draw Mode.',
        preset: {
          tensionLabel: 'High Tension',
          tensionPrompt: 'Tight pacing',
          atmosphereLabel: 'Atmospheric',
          atmospherePrompt: 'Sensory depth',
          dialogueLabel: 'Dialogue Driven',
          dialoguePrompt: 'Sharp banter',
          extraLabel: 'Variant {index}',
          extraPrompt: 'Alternative voice',
        },
        toast: { adopted: 'Adopted {label} ({chars} chars)' },
      },
      rename: {
        title: 'Safe Global Entity Rename',
        subtitle: 'Preview, commit, and undo atomically',
        stepperAria: 'Rename steps',
        step: { configure: 'Configure', preview: 'Impact Preview', committed: 'Committed' },
        entitySelectLabel: 'Entity',
        currentNameBadge: 'Current: {name}',
        newNameLabel: 'New Name',
        newNamePlaceholder: 'Enter new name...',
        step1Hint: 'Zero mutation during preview',
        previewAction: 'Preview Impact',
        executeAction: 'Execute Rename',
        scanning: 'Scanning...',
        blockersTitle: 'Blocked',
        warningsTitle: 'Warnings',
        kpi: { files: 'Files', chapterHits: 'Chapter Hits', manualReview: 'Manual Review' },
        fileChangesTitle: 'Affected Files ({count})',
        hitsCount: '{count} hits',
        committedTitle: 'Rename Committed',
        committedSummary: '{oldName} -> {newName} across {files} files',
        undoCardTitle: 'Transactional Undo',
        patchIdLabel: 'Patch: {patchId}',
        undoAction: 'Undo This Rename',
        undoResultSummary: 'Restored {restored}, skipped {skipped}',
        diag: {
          sandboxReadonly: 'Sandbox is read-only',
          emptyName: 'New name cannot be empty',
          sameName: 'Name unchanged ({name})',
          lockedCard: 'Card is locked ({oldName})',
          lockedGraphNode: 'Graph node locked ({nodeId})',
          oldNameCollision: 'Old name collision ({count})',
          newNameCollision: 'New name collision ({newName})',
          manualReviewItems: '{count} manual review items',
          snapshotsKeepHistory: 'Historical snapshots keep previous name',
          siblingCardMention: 'Sibling card mention',
        },
        toast: {
          executed: 'Renamed in {files} files',
          undoComplete: 'Restored {restored}',
          undoPartial: 'Restored {restored}, skipped {skipped}',
        },
      },
      turnUndo: {
        button: 'Undo Turn ({count})',
        tooltip: 'Reverse undo {count} write(s)',
        confirmTitle: 'Reverse Undo Turn?',
        confirmMessage: 'Restore {count} write(s) in reverse order?',
        confirmAction: 'Reverse Undo',
        skipNoticeTitle: 'Protected {skipped} manually edited file(s) (restored {restored})',
        skipNoticeDesc: 'Files edited after this turn were skipped to protect your work:',
        skipReason: {
          'user-modified-after-turn': 'Edited after turn',
          'target-missing-on-disk': 'Missing on disk',
        },
        toast: {
          allRestored: 'Restored {count}',
          partialWithSkips: 'Restored {restored}, skipped {skipped}',
          failed: 'Failed {count}',
        },
      },
      errors: {
        permissionDenied: 'Permission denied for current mode',
        showcaseWriteDenied: 'Showcase sandbox is read-only',
        showcaseBillingDenied: 'Showcase sandbox blocks billed generation',
        ratingTrackBlocked: 'Blocked by current rating track',
        drawTargetRequired: 'Select a target chapter before committing',
        bridgeUnavailable: 'Co-creation desktop bridge is unavailable',
      },
      enums: {
        entityKind: {
          character: 'Character',
          location: 'Location',
          prop: 'Prop',
          organization: 'Organization',
          lore: 'Lore',
          rule: 'Rule',
          codex: 'Codex',
          unknown: 'Entity',
        },
        targetKind: {
          projectYaml: 'Project Metadata',
          chapterMd: 'Chapter Markdown',
          settingMd: 'Setting Document',
          chapter: 'Chapter',
          memory: 'Story Memory',
          other: 'Other File',
        },
        pruneReason: {
          budget: 'Token Budget',
          horizon: 'Chapter Horizon',
          ratingTrack: 'Rating Track',
          duplicate: 'Deduplicated',
          covered: 'Already Covered',
          stale: 'Stale Entry',
          compacted: 'Compacted',
          other: 'Pruned',
        },
      },
    },
  });
}

function createBridgeMocks() {
  return {
    craft: {
      listStyleSamples: vi.fn().mockResolvedValue({
        pairs: [
          {
            id: 'pair-1',
            sourceChapterId: 'ch-1',
            chapterTitle: 'Chapter 1',
            beforeText: 'The hero felt very sad and sighed deeply.',
            afterText: 'The hero stared at the ash, silent.',
            status: 'pending',
            signals: {
              charDelta: -8,
              charRatio: 0.82,
              avgSentenceLengthDelta: -4.2,
              dialogueRatioDelta: 0.02,
              slopScoreReduction: 18,
              inferredTraits: ['style.trait.tighter_prose'],
            },
            capturedAt: 1700000000000,
          },
        ],
        total: 1,
      }),
      recordStyleDiff: vi.fn().mockResolvedValue({
        recorded: true,
        pair: { id: 'pair-2' },
        total: 2,
      }),
      reviewStyleSample: vi.fn().mockResolvedValue({
        ok: true,
        pairs: [
          {
            id: 'pair-1',
            sourceChapterId: 'ch-1',
            chapterTitle: 'Chapter 1',
            beforeText: 'The hero felt very sad and sighed deeply.',
            afterText: 'The hero stared at the ash, silent.',
            status: 'approved',
            signals: {
              charDelta: -8,
              charRatio: 0.82,
              avgSentenceLengthDelta: -4.2,
              dialogueRatioDelta: 0.02,
              slopScoreReduction: 18,
              inferredTraits: ['style.trait.tighter_prose'],
            },
            capturedAt: 1700000000000,
          },
        ],
      }),
      getStyleProfile: vi.fn().mockResolvedValue({
        profile: {
          approvedPairCount: 1,
          pendingPairCount: 1,
          avgCharRatio: 0.84,
          avgSentenceLengthDelta: -3.8,
          avgDialogueRatioDelta: 0.05,
          avgSlopScoreReduction: 15,
          topTraits: ['style.trait.tighter_prose'],
        },
        fewShotPrompt: '### Style Sample\nKeep prose crisp.',
        selectedPairIds: ['pair-1'],
      }),
    },
    workbench: {
      previewZeroLlmRecall: vi.fn().mockResolvedValue({
        llmCalls: 0,
        query: 'silver blade',
        effectiveRatingTrack: 'all_ages',
        totalEstimatedTokens: 2150,
        delimitersBalanced: true,
        promptPreview: '### Assembled Context\nSilver blade clue.',
        coveredChapterIds: ['ch-1'],
        skippedCoveredItemIds: [],
        backfilledItemIds: ['gap-clue-1'],
        excludedByHorizonOrTrack: 2,
        tiers: {
          L0: { estimatedTokens: 400, budgetTokens: 1000, truncated: false },
          L1: { estimatedTokens: 600, budgetTokens: 2000, truncated: false },
          L2: { estimatedTokens: 700, budgetTokens: 2000, truncated: false },
          L3: { estimatedTokens: 450, budgetTokens: 1000, truncated: false },
        },
        retrievalHits: [
          {
            id: 'hit-1',
            chunkKey: 'ch-1#0',
            chapterId: 'ch-1',
            chapterOrder: 0,
            ratingScope: 'general',
            rrfScore: 0.912,
            channels: ['fts5', 'story_graph'],
            snippet: 'Lin hid the silver blade under the floorboards.',
          },
        ],
        diagnostics: {
          ftsCount: 3,
          vecPrimaryCount: 2,
          vecResidualCount: 1,
          graphChunkCount: 2,
          graphFallbackTriggered: false,
          recentWindowExcludedChapters: ['ch-5'],
        },
        generatedAt: 1700000000000,
      }),
      listFinalContextSnapshots: vi.fn().mockResolvedValue({
        sessionId: 'sess-1',
        maxSlots: 5,
        slots: [
          {
            slotSeq: 2,
            sessionId: 'sess-1',
            turnId: 'turn-2',
            recordedAt: 1700000000000,
            compactionEpoch: 1,
            contextWindowTokens: 32000,
            totalEstimatedTokens: 12800,
            utilizationPercent: 40,
            tiers: [
              { tier: 'L0', tokens: 2000, sharePercent: 16, itemCount: 2, labels: ['skeleton'] },
              { tier: 'L3', tokens: 4000, sharePercent: 31, itemCount: 5, labels: ['recall'] },
            ],
            prunedItems: [{ label: 'old-turn', reason: 'budget', savedTokens: 600 }],
            payloadDigest: '### Final Context Slot 2\nSanitized prompt.',
            payloadSha256: 'abcdef1234567890',
            redactionCount: 2,
          },
          {
            slotSeq: 1,
            sessionId: 'sess-1',
            turnId: 'turn-1',
            recordedAt: 1699999900000,
            compactionEpoch: 0,
            contextWindowTokens: 32000,
            totalEstimatedTokens: 8000,
            utilizationPercent: 25,
            tiers: [
              { tier: 'L0', tokens: 2000, sharePercent: 25, itemCount: 2, labels: ['skeleton'] },
            ],
            prunedItems: [],
            payloadDigest: '### Final Context Slot 1\nEarlier prompt.',
            payloadSha256: '123456abcdef7890',
            redactionCount: 0,
          },
        ],
      }),
      clearFinalContextSnapshots: vi.fn().mockResolvedValue({ ok: true, clearedScope: 'session' }),
    },
    agent: {
      enqueueSteering: vi.fn().mockResolvedValue({
        id: 'st-2',
        sessionId: 'sess-1',
        seq: 2,
        text: 'Keep dialogue sharp',
        source: 'author',
        createdAt: 1700000001000,
        status: 'queued',
      }),
      listPendingSteering: vi.fn().mockResolvedValue({
        sessionId: 'sess-1',
        safeBoundary: true,
        pending: [
          {
            id: 'st-1',
            sessionId: 'sess-1',
            seq: 1,
            text: 'Slow down the reveal',
            source: 'author',
            createdAt: 1700000000000,
            status: 'queued',
          },
        ],
      }),
      getProposalOverlay: vi.fn().mockResolvedValue({
        turnKey: 'turn-1',
        totalCount: 2,
        selectedCount: 1,
        pendingCount: 2,
        conflicts: [
          {
            kind: 'same-target-overlap',
            targetPath: 'chapters/ch-1.md',
            proposalIds: ['p-1', 'p-2'],
            message: 'overlap',
          },
        ],
        hasBlockingConflicts: false,
        items: [
          {
            proposalId: 'p-1',
            seq: 1,
            toolId: 'write_chapter',
            targetPath: 'chapters/ch-1.md',
            targetKind: 'chapter',
            summary: 'Update opening beat',
            selected: true,
            status: 'pending',
            addedChars: 120,
            removedChars: 30,
            beforeHash: 'h1',
            afterHash: 'h2',
          },
          {
            proposalId: 'p-2',
            seq: 2,
            toolId: 'update_setting',
            targetPath: 'settings/hero.md',
            targetKind: 'setting_md',
            summary: 'Add scar note',
            selected: false,
            status: 'pending',
            addedChars: 45,
            removedChars: 0,
            beforeHash: 'h3',
            afterHash: 'h4',
          },
        ],
      }),
      decideProposalOverlay: vi.fn().mockResolvedValue({
        ok: true,
        action: 'commit',
        preview: {
          turnKey: 'turn-1',
          totalCount: 0,
          selectedCount: 0,
          pendingCount: 0,
          conflicts: [],
          hasBlockingConflicts: false,
          items: [],
        },
        appliedIds: ['p-1'],
        rejectedIds: [],
        rolledBackIds: [],
      }),
      runDrawVariants: vi.fn().mockResolvedValue({
        drawSessionId: 'draw-1',
        projectPath: '/book',
        targetChapterId: 'ch-1',
        effectiveRatingTrack: 'all_ages',
        baselineHash: 'base-hash',
        variants: [
          {
            variantId: 'var-a',
            index: 0,
            label: 'High Tension',
            stylePrompt: 'Tight pacing',
            status: 'ok',
            text: 'Steel rang against stone as the lantern went out.',
            contentSha256: 'sha-a',
            latencyMs: 620,
            metrics: {
              charCount: 48,
              paragraphCount: 1,
              dialogueRatio: 0.15,
              avgSentenceLength: 16,
              sentenceLengthStdDev: 3,
              lexicalDiversity: 0.85,
            },
          },
          {
            variantId: 'var-b',
            index: 1,
            label: 'Atmospheric',
            stylePrompt: 'Sensory depth',
            status: 'ok',
            text: 'Rain threaded silver needles down the dark alley.',
            contentSha256: 'sha-b',
            latencyMs: 740,
            metrics: {
              charCount: 49,
              paragraphCount: 1,
              dialogueRatio: 0.0,
              avgSentenceLength: 18,
              sentenceLengthStdDev: 2,
              lexicalDiversity: 0.9,
            },
          },
        ],
        pairwiseDivergence: [{ leftId: 'var-a', rightId: 'var-b', jaccardDistance: 0.82 }],
        createdAt: 1700000000000,
        committed: false,
      }),
      selectDrawVariant: vi.fn().mockResolvedValue({
        ok: true,
        drawSessionId: 'draw-1',
        winnerVariantId: 'var-a',
        discardedVariantIds: ['var-b'],
        contentSha256: 'sha-a',
        charCount: 48,
        writtenRelativePath: 'chapters/ch-1.md',
      }),
      listTurnWriteJournals: vi.fn().mockResolvedValue({
        sessionId: 'sess-1',
        turnId: 'turn-9',
        entries: [
          {
            entryId: 'e-1',
            sessionId: 'sess-1',
            turnId: 'turn-9',
            seq: 1,
            toolId: 'write_chapter',
            targetPath: 'chapters/ch-1.md',
            targetKind: 'chapter',
            existedBefore: true,
            beforeHash: 'bh1',
            afterHash: 'ah1',
            recordedAt: 1700000000000,
          },
          {
            entryId: 'e-2',
            sessionId: 'sess-1',
            turnId: 'turn-9',
            seq: 2,
            toolId: 'update_setting',
            targetPath: 'settings/hero.md',
            targetKind: 'setting_md',
            existedBefore: true,
            beforeHash: 'bh2',
            afterHash: 'ah2',
            recordedAt: 1700000001000,
          },
        ],
      }),
      executeTurnReverseUndo: vi.fn().mockResolvedValue({
        sessionId: 'sess-1',
        turnId: 'turn-9',
        status: 'partial_with_skips',
        processedOrder: [2, 1],
        restored: [
          {
            entryId: 'e-2',
            seq: 2,
            targetPath: 'settings/hero.md',
            action: 'restored-before-snapshot',
            restoredHash: 'bh2',
          },
        ],
        skipped: [
          {
            entryId: 'e-1',
            seq: 1,
            targetPath: 'chapters/ch-1.md',
            reason: 'user-modified-after-turn',
            expectedAfterHash: 'ah1',
            actualCurrentHash: 'manual-edit-hash',
            message: 'Modified by author',
          },
        ],
        failed: [],
      }),
    },
    world: {
      getForeshadowFooterReminder: vi.fn().mockResolvedValue({
        messageKey: 'foreshadow.footer.reminder',
        messageParams: {
          overdueCount: 1,
          dueSoonCount: 2,
          activeInfoGapCount: 1,
          topItemTitle: 'Poisoned Seal',
          topItemKind: 'info_gap',
          holderCharacter: 'Lord Shen',
        },
        line: 'overdue=1',
        overdueCount: 1,
        dueSoonCount: 2,
        activeInfoGapCount: 1,
        topItemId: 'fs-1',
        topItemTitle: 'Poisoned Seal',
        topItemKind: 'info_gap',
      }),
      getForeshadowGantt: vi.fn().mockResolvedValue({
        minChapter: 1,
        maxChapter: 20,
        currentChapterOrder: 10,
        totalTracks: 2,
        rows: [
          {
            itemId: 'fs-1',
            title: 'Poisoned Seal',
            kind: 'info_gap',
            status: 'planted',
            startChapter: 2,
            endChapter: 10,
            deadlineChapter: 12,
            holderCharacter: 'Lord Shen',
            isOverdue: false,
            spanChapters: 9,
            startPercent: 5,
            widthPercent: 45,
            trackSlot: 0,
          },
          {
            itemId: 'fs-2',
            title: 'Broken Oath',
            kind: 'promise',
            status: 'overdue',
            startChapter: 1,
            endChapter: 10,
            deadlineChapter: 8,
            holderCharacter: null,
            isOverdue: true,
            spanChapters: 10,
            startPercent: 0,
            widthPercent: 50,
            trackSlot: 1,
          },
        ],
      }),
      upsertForeshadowItem: vi.fn().mockResolvedValue({
        record: { itemId: 'fs-3' },
        blockedLockedFields: [],
      }),
      buildVolumeRetrospective: vi.fn().mockResolvedValue({
        retroId: 'retro-1',
        projectId: 'proj-1',
        volumeId: 'vol-1',
        volumeIndex: 1,
        startChapterOrder: 1,
        endChapterOrder: 10,
        ratingScope: 'general',
        payload: {
          volumeTitle: 'Volume 1',
          unresolvedForeshadows: [
            {
              itemId: 'fs-1',
              title: 'Poisoned Seal',
              kind: 'info_gap',
              status: 'planted',
              plantedChapterOrder: 2,
              deadlineChapterOrder: 12,
              holderCharacter: 'Lord Shen',
            },
          ],
          unresolvedInfoGaps: [
            {
              itemId: 'fs-1',
              title: 'Poisoned Seal',
              holderCharacter: 'Lord Shen',
              secretFromCharacters: ['Lin'],
            },
          ],
          characterGrowth: [
            {
              subjectKey: 'hero',
              subjectName: 'Lin',
              predicate: 'rank',
              fromValue: 'Initiate',
              toValue: 'Commander',
              chapterId: 'ch-10',
            },
          ],
          promiseFulfillment: {
            total: 4,
            resolved: 3,
            open: 1,
            overdue: 0,
            abandoned: 0,
            fulfillmentRate: 0.75,
          },
          pacing: {
            chapterCount: 10,
            totalWordCount: 32000,
            avgWordCountPerChapter: 3200,
            minWordCount: 2800,
            maxWordCount: 3600,
            unresolvedThreadCount: 1,
            pacingCode: 'volume.retrospective.pacing.summary',
            pacingParams: {
              chapterCount: 10,
              avgWordCountPerChapter: 3200,
              minWordCount: 2800,
              maxWordCount: 3600,
              unresolvedThreadCount: 1,
            },
          },
        },
        handoffPrompt: '### Volume 1 Handoff\nCarry forward Poisoned Seal.',
        createdAtMs: 1700000000000,
        updatedAtMs: 1700000000000,
      }),
      getNextVolumeOpeningContext: vi.fn().mockResolvedValue({
        sourceVolumeId: 'vol-1',
        sourceVolumeIndex: 1,
        targetVolumeIndex: 2,
        ratingScope: 'general',
        carryOverForeshadowIds: ['fs-1'],
        carryOverInfoGapIds: ['fs-1'],
        handoffPrompt: '### Opening Vol 2\nResolve Poisoned Seal early.',
        payload: {},
      }),
      auditChapterPov: vi.fn().mockResolvedValue({
        ok: false,
        findings: [
          {
            severity: 'hard',
            category: 'pov-cognition-boundary',
            characterId: 'lin',
            characterName: 'Lin',
            knowledgeKey: 'poison_source',
            quote: 'Lin already knew Shen poisoned the tea.',
            leakType: 'unacquired-knowledge',
            reason: 'Lin has not acquired poison_source before Chapter 10.',
            suggestion: 'Remove omniscient phrasing or add an earlier discovery beat.',
            evidenceEventIds: ['ev-1'],
          },
        ],
        checkedClaims: 1,
        skippedUnverifiedQuotes: 0,
        effectiveRatingTrack: 'all_ages',
        boundaryContext: '### POV Horizon\nLin does not know poison_source.',
      }),
    },
    project: {
      previewEntityRename: vi.fn().mockResolvedValue({
        projectPath: '/book',
        entity: { entityId: 'char-1', kind: 'character', oldName: 'Lin', locked: false },
        newName: 'Shen Lin',
        blockers: [],
        warnings: ['entity_rename.warning.snapshots_keep_historical_name'],
        blockerDetails: [],
        warningDetails: [{ code: 'entity_rename.warning.snapshots_keep_historical_name' }],
        chapterMatches: [
          { filePath: 'chapters/ch-1.md', chapterId: 'ch-1', count: 4, locations: [] },
        ],
        chapterReplacementCount: 4,
        structuredCounts: [{ label: 'asset_card_master', count: 1 }],
        manualReview: [],
        fileChanges: [
          {
            filePath: 'project.yaml',
            targetKind: 'project_yaml',
            beforeHash: 'b1',
            afterHash: 'a1',
            beforeContent: '',
            afterContent: '',
            replacementCount: 1,
          },
          {
            filePath: 'chapters/ch-1.md',
            targetKind: 'chapter_md',
            beforeHash: 'b2',
            afterHash: 'a2',
            beforeContent: '',
            afterContent: '',
            replacementCount: 4,
          },
        ],
        baselineHash: 'base-rename-hash',
      }),
      executeEntityRename: vi.fn().mockResolvedValue({
        ok: true,
        snapshotId: 'snap-1',
        changedFiles: 2,
        chapterReplacements: 4,
        structuredReplacements: 1,
        undoPatch: {
          patchId: 'patch-server-77',
          label: 'Rename Lin -> Shen Lin',
          snapshotId: 'snap-1',
          projectPath: '/book',
          entityId: 'char-1',
          oldName: 'Lin',
          newName: 'Shen Lin',
          createdAt: 1700000000000,
          fileChanges: [],
        },
      }),
      undoEntityRename: vi.fn().mockResolvedValue({
        ok: true,
        restoredFiles: ['project.yaml', 'chapters/ch-1.md'],
        skippedFiles: [],
        failedFiles: [],
      }),
    },
  };
}

describe('W4B Co-Creation UI (#1/#2/#3/#4/#6/#7)', () => {
  let mocks: ReturnType<typeof createBridgeMocks>;

  beforeEach(() => {
    vi.stubGlobal('matchMedia', () => ({
      matches: false,
      addEventListener() {},
      removeEventListener() {},
    }));
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    _resetI18nCacheForTest();
    seedTestI18n();
    useModalStackStore.setState({ entries: [] });
    useToastStore.setState({ toasts: [] });
    useConfirmStore.setState({
      confirmOpen: false,
      confirmOptions: null,
      confirmResolve: null,
      confirmChoiceResolve: null,
    });
    resetPendingEditCoordinatorForTests();
    openWritingCocreationSurface('none');
    openAgentCocreationModal('none');
    mocks = createBridgeMocks();
    (window as unknown as { closureDesktop?: unknown }).closureDesktop = mocks;
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      currentProject: { projectId: 'proj-1', name: 'Demo Book', path: '/book', type: 'novel' },
      agentSessionId: 'sess-1',
      modelConfig: TEST_MODEL_CONFIG,
      novelChapters: [
        { id: 'ch-1', title: 'First Chapter' },
        { id: 'ch-2', title: 'Second Chapter' },
      ],
      creativeFields: {
        asset_cards: [{ id: 'char-1', type: 'character', name: 'Lin' }],
      },
    } as never);
  });

  afterEach(() => {
    openWritingCocreationSurface('none');
    openAgentCocreationModal('none');
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    delete (window as unknown as { closureDesktop?: unknown }).closureDesktop;
  });

  it('#1 StyleLearningDrawer renders diff highlights, approves a sample, and records a new pair', async () => {
    renderWithProvider(<StyleLearningDrawer open onClose={vi.fn()} projectPath="/book" />);

    await waitFor(() => {
      expect(screen.getByTestId('style-sample-card-pair-1')).toBeTruthy();
    });
    expect(screen.getByTestId('style-profile-summary')).toBeTruthy();

    fireEvent.click(screen.getByTestId('style-approve-pair-1'));
    await waitFor(() => {
      expect(mocks.craft.reviewStyleSample).toHaveBeenCalledWith(
        expect.objectContaining({ projectPath: '/book', id: 'pair-1', action: 'approve' }),
      );
    });

    fireEvent.click(screen.getByTestId('style-toggle-record-btn'));
    fireEvent.change(screen.getByTestId('style-before-input'), {
      target: { value: 'Old AI draft' },
    });
    fireEvent.change(screen.getByTestId('style-after-input'), {
      target: { value: 'Crisp author revision' },
    });
    fireEvent.click(screen.getByTestId('style-submit-record-btn'));

    await waitFor(() => {
      expect(mocks.craft.recordStyleDiff).toHaveBeenCalledWith(
        expect.objectContaining({ beforeText: 'Old AI draft', afterText: 'Crisp author revision' }),
      );
    });
  });

  it('#2 RecallPreviewDrawer runs 0-LLM preview and FinalContextInspectorModal switches & clears 5 slots', async () => {
    const { unmount } = renderWithProvider(
      <RecallPreviewDrawer open onClose={vi.fn()} projectPath="/book" />,
    );

    fireEvent.change(screen.getByTestId('recall-query-input'), {
      target: { value: 'silver blade' },
    });
    fireEvent.click(screen.getByTestId('recall-run-preview-btn'));

    await waitFor(() => {
      expect(screen.getByTestId('recall-preview-result')).toBeTruthy();
    });
    expect(mocks.workbench.previewZeroLlmRecall).toHaveBeenCalledWith(
      expect.objectContaining({ projectPath: '/book', query: 'silver blade' }),
    );
    expect(screen.getByText('0 LLM Calls')).toBeTruthy();
    expect(screen.getByText('gap-clue-1')).toBeTruthy();
    unmount();

    renderWithProvider(
      <FinalContextInspectorModal open onClose={vi.fn()} projectPath="/book" sessionId="sess-1" />,
    );

    await waitFor(() => {
      expect(screen.getByTestId('inspector-slot-tab-2')).toBeTruthy();
    });
    expect(screen.getByTestId('inspector-payload-view').textContent).toContain(
      'Final Context Slot 2',
    );

    fireEvent.click(screen.getByTestId('inspector-slot-tab-1'));
    expect(screen.getByTestId('inspector-payload-view').textContent).toContain(
      'Final Context Slot 1',
    );

    fireEvent.click(screen.getByTestId('inspector-clear-btn'));
    const confirmDialog = await screen.findByRole('alertdialog');
    fireEvent.click(within(confirmDialog).getByRole('button', { name: 'Clear Slots' }));

    await waitFor(() => {
      expect(mocks.workbench.clearFinalContextSnapshots).toHaveBeenCalledWith(
        expect.objectContaining({ projectPath: '/book', sessionId: 'sess-1' }),
      );
    });
  });

  it('#3 retired steering bar & proposal overlay stay unmounted while AgentInputCocreationSlot returns null', () => {
    renderWithProvider(<AgentInputCocreationSlot projectPath="/book" sessionId="sess-1" running />);
    expect(screen.queryByTestId('cocreation-steering-bar')).toBeNull();
    expect(screen.queryByTestId('cocreation-proposal-overlay-card')).toBeNull();
  });

  it('#4 ForeshadowFooterBar, pure-CSS ForeshadowGanttChart, and VolumeRetrospectivePanel + POV audit work end-to-end', async () => {
    const onOpenGantt = vi.fn();
    renderWithProvider(
      <>
        <ForeshadowFooterBar
          projectPath="/book"
          currentChapterOrder={10}
          onOpenGantt={onOpenGantt}
        />
        <ForeshadowGanttChart projectPath="/book" currentChapterOrder={10} totalChapters={20} />
        <VolumeRetrospectivePanel
          projectPath="/book"
          currentChapterId="ch-10"
          currentChapterText="Lin already knew Shen poisoned the tea."
        />
      </>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('foreshadow-footer-text').textContent).toContain('Poisoned Seal');
      expect(screen.getByTestId('gantt-row-fs-1')).toBeTruthy();
      expect(screen.getByTestId('gantt-row-fs-2')).toBeTruthy();
    });

    fireEvent.click(screen.getByTestId('cocreation-foreshadow-footer-bar'));
    expect(onOpenGantt).toHaveBeenCalledTimes(1);

    // Pure CSS Gantt renders semantic bar variants including info_gap + overdue
    const infoGapRow = screen.getByTestId('gantt-row-fs-1');
    expect(infoGapRow.textContent).toContain('Holder: Lord Shen');
    expect(infoGapRow.querySelector('[data-gantt-variant="info_gap"]')).toBeTruthy();
    expect(
      screen.getByTestId('gantt-row-fs-2').querySelector('[data-gantt-variant="overdue"]'),
    ).toBeTruthy();

    // Quick add foreshadow item
    fireEvent.click(screen.getByTestId('gantt-toggle-add-btn'));
    fireEvent.change(screen.getByTestId('gantt-title-input'), { target: { value: 'Hidden Key' } });
    fireEvent.click(screen.getByTestId('gantt-submit-btn'));
    await waitFor(() => {
      expect(mocks.world.upsertForeshadowItem).toHaveBeenCalledWith(
        expect.objectContaining({ title: 'Hidden Key' }),
      );
    });

    // Volume Retrospective + Next Volume Opening + 4-Verb POV Audit
    fireEvent.click(screen.getByTestId('retro-build-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('retro-report-body')).toBeTruthy();
    });
    expect(screen.getByTestId('retro-report-body').textContent).toContain('75%');

    fireEvent.click(screen.getByTestId('retro-next-opening-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('retro-next-opening-card')).toBeTruthy();
    });

    fireEvent.change(screen.getByTestId('pov-character-input'), { target: { value: 'Lin' } });
    fireEvent.change(screen.getByTestId('pov-knowledge-input'), {
      target: { value: 'poison_source' },
    });
    fireEvent.click(screen.getByTestId('retro-pov-audit-btn'));

    await waitFor(() => {
      expect(screen.getByTestId('retro-pov-audit-result')).toBeTruthy();
    });
    expect(mocks.world.auditChapterPov).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('retro-pov-audit-result').textContent).toContain(
      'Unacquired Knowledge',
    );
  });

  it('#6 DrawVariantsModal guides gracefully when no model is ready and adopts winner via PendingEditCoordinator when ready', async () => {
    useAppStore.setState({ modelConfig: { keys: [] } } as never);
    const { rerender } = renderWithProvider(
      <DrawVariantsModal open onClose={vi.fn()} projectPath="/book" targetChapterId="ch-1" />,
    );
    expect(screen.getByTestId('draw-no-model-empty')).toBeTruthy();
    expect(mocks.agent.runDrawVariants).not.toHaveBeenCalled();

    act(() => {
      useAppStore.setState({ modelConfig: TEST_MODEL_CONFIG } as never);
    });
    rerender(
      <FluentProvider theme={webLightTheme}>
        <DrawVariantsModal open onClose={vi.fn()} projectPath="/book" targetChapterId="ch-1" />
        <AppConfirmDialog />
      </FluentProvider>,
    );

    fireEvent.change(screen.getByTestId('draw-base-prompt-input'), {
      target: { value: 'Alley ambush scene' },
    });
    fireEvent.click(screen.getByTestId('draw-run-btn'));

    await waitFor(() => {
      expect(screen.getByTestId('draw-variants-grid')).toBeTruthy();
    });
    expect(screen.getByTestId('draw-variant-card-var-a')).toBeTruthy();

    fireEvent.click(screen.getByTestId('draw-adopt-var-a'));
    const confirmDialog = await screen.findByRole('alertdialog');
    fireEvent.click(within(confirmDialog).getByRole('button', { name: 'Adopt & Write' }));

    await waitFor(() => {
      expect(mocks.agent.selectDrawVariant).toHaveBeenCalledWith(
        expect.objectContaining({
          drawSessionId: 'draw-1',
          winnerVariantId: 'var-a',
          expectedBaselineHash: 'base-hash',
        }),
      );
    });
  });

  it('#7 SafeEntityRenameModal runs preview -> execute -> undo(patchId) and TurnReverseUndoAction surfaces protected skip notice', async () => {
    const { unmount } = renderWithProvider(
      <SafeEntityRenameModal
        open
        onClose={vi.fn()}
        projectPath="/book"
        initialEntity={{ id: 'char-1', name: 'Lin', kind: 'character' }}
      />,
    );

    // 3-step entity rename flow
    fireEvent.change(screen.getByTestId('rename-new-name-input'), {
      target: { value: 'Shen Lin' },
    });
    fireEvent.click(screen.getByTestId('rename-preview-btn'));

    await waitFor(() => {
      expect(screen.getByTestId('rename-preview-stage')).toBeTruthy();
    });
    expect(screen.getByTestId('rename-warnings-bar')).toBeTruthy();

    fireEvent.click(screen.getByTestId('rename-execute-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('rename-committed-stage')).toBeTruthy();
    });
    expect(mocks.project.executeEntityRename).toHaveBeenCalledWith(
      expect.objectContaining({
        entityId: 'char-1',
        newName: 'Shen Lin',
        expectedBaselineHash: 'base-rename-hash',
      }),
    );

    fireEvent.click(screen.getByTestId('rename-undo-btn'));
    await waitFor(() => {
      expect(mocks.project.undoEntityRename).toHaveBeenCalledWith(
        expect.objectContaining({
          projectPath: '/book',
          patchId: 'patch-server-77',
        }),
      );
    });
    unmount();

    // Turn reverse undo with safe skip protection notice
    renderWithProvider(
      <TurnReverseUndoAction projectPath="/book" sessionId="sess-1" turnId="turn-9" />,
    );
    await waitFor(() => {
      expect(screen.getByTestId('turn-reverse-undo-btn-turn-9')).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId('turn-reverse-undo-btn-turn-9'));
    const confirmUndoDialog = await screen.findByRole('alertdialog');
    fireEvent.click(within(confirmUndoDialog).getByRole('button', { name: 'Reverse Undo' }));

    await waitFor(() => {
      expect(screen.getByTestId('turn-reverse-undo-skip-notice-turn-9')).toBeTruthy();
    });
    const notice = screen.getByTestId('turn-reverse-undo-skip-notice-turn-9');
    expect(notice.textContent).toContain('chapters/ch-1.md');
    expect(notice.textContent).toContain('Edited after turn');
  });

  it('enforces zero hardcoded CJK UI literals across all features/cocreation source files', () => {
    const files = readdirSync(COCREATION_DIR).filter((name) => /\.(ts|tsx)$/.test(name));
    expect(files.length).toBeGreaterThanOrEqual(12);

    const offenders: string[] = [];
    for (const file of files) {
      const raw = readFileSync(resolve(COCREATION_DIR, file), 'utf8');
      const stripped = raw.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
      const matches = stripped.match(/[\u4e00-\u9fff]+/g);
      if (matches && matches.length > 0) {
        offenders.push(`${file}: ${matches.join(', ')}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('Review #1 & #8: author direct GUI omits sessionId/permissionMode, localizes backend errors and eliminates all 4 raw English enums', async () => {
    mocks.craft.reviewStyleSample.mockRejectedValueOnce(new Error('permission-denied: readonly'));
    const { unmount } = renderWithProvider(
      <StyleLearningDrawer open onClose={vi.fn()} projectPath="/book" />,
    );
    await waitFor(() => {
      expect(screen.getByTestId('style-approve-pair-1')).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId('style-approve-pair-1'));

    await waitFor(() => {
      const payload = mocks.craft.reviewStyleSample.mock.calls[0]?.[0] as Record<string, unknown>;
      expect(payload).toBeDefined();
      expect('sessionId' in payload).toBe(false);
      expect('permissionMode' in payload).toBe(false);
      expect(screen.getByRole('alert').textContent).toContain('Permission denied for current mode');
      expect(screen.getByRole('alert').textContent).not.toContain('permission-denied');
    });
    unmount();

    // #8 enums: FinalContextInspectorModal prune reason
    const { unmount: unmountInspector } = renderWithProvider(
      <FinalContextInspectorModal open onClose={vi.fn()} projectPath="/book" sessionId="sess-1" />,
    );
    await waitFor(() => {
      expect(screen.getByTestId('inspector-slot-tab-2')).toBeTruthy();
    });
    const inspectorText = screen.getByTestId('cocreation-final-context-modal').textContent ?? '';
    expect(inspectorText).toContain('Token Budget');
    expect(inspectorText).not.toContain('>budget<');
    unmountInspector();

    // #8 enums: SafeEntityRenameModal entityKind + targetKind
    renderWithProvider(
      <SafeEntityRenameModal
        open
        onClose={vi.fn()}
        projectPath="/book"
        initialEntity={{ id: 'char-1', name: 'Lin', kind: 'character' }}
      />,
    );
    expect(screen.getByTestId('rename-entity-kind-badge').textContent).toBe('Character');
    fireEvent.change(screen.getByTestId('rename-new-name-input'), {
      target: { value: 'Shen Lin' },
    });
    fireEvent.click(screen.getByTestId('rename-preview-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('rename-preview-stage')).toBeTruthy();
    });
    const previewText = screen.getByTestId('rename-preview-stage').textContent ?? '';
    expect(previewText).toContain('Project Metadata');
    expect(previewText).toContain('Chapter Markdown');
    expect(previewText).not.toContain('project_yaml');
    expect(previewText).not.toContain('chapter_md');
  });

  it('Review #2: SafeEntityRenameModal preserves Step 3 committed receipt & undoPatch.patchId when candidates refresh', async () => {
    const { rerender } = renderWithProvider(
      <SafeEntityRenameModal
        open
        onClose={vi.fn()}
        projectPath="/book"
        initialEntity={{ id: 'char-1', name: 'Lin', kind: 'character' }}
        candidates={[{ id: 'char-1', name: 'Lin', kind: 'character' }]}
      />,
    );

    fireEvent.change(screen.getByTestId('rename-new-name-input'), {
      target: { value: 'Shen Lin' },
    });
    fireEvent.click(screen.getByTestId('rename-preview-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('rename-preview-stage')).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId('rename-execute-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('rename-committed-stage')).toBeTruthy();
    });

    // Simulate store refresh updating entity name & candidates array reference
    rerender(
      <FluentProvider theme={webLightTheme}>
        <SafeEntityRenameModal
          open
          onClose={vi.fn()}
          projectPath="/book"
          initialEntity={{ id: 'char-1', name: 'Shen Lin', kind: 'character' }}
          candidates={[{ id: 'char-1', name: 'Shen Lin', kind: 'character' }]}
        />
        <AppConfirmDialog />
      </FluentProvider>,
    );

    expect(screen.getByTestId('rename-committed-stage')).toBeTruthy();
    expect(screen.getByTestId('rename-undo-btn')).toBeTruthy();
  });

  it('Review #3 & #4: DrawVariantsModal provides chapter picker, disables adopt when no chapters exist, and neither Draw nor Style bounces back cleared input', async () => {
    // #3: No chapters -> show localized warning and disable adopt
    useAppStore.setState({ novelChapters: [] } as never);
    const { unmount } = renderWithProvider(
      <DrawVariantsModal
        open
        onClose={vi.fn()}
        projectPath="/book"
        initialPrompt="Initial prompt"
      />,
    );
    expect(screen.getByTestId('draw-no-target-banner')).toBeTruthy();

    // #4: Clearing initialPrompt must NOT bounce back while open
    const promptInput = screen.getByTestId('draw-base-prompt-input') as HTMLTextAreaElement;
    expect(promptInput.value).toBe('Initial prompt');
    fireEvent.change(promptInput, { target: { value: '' } });
    expect((screen.getByTestId('draw-base-prompt-input') as HTMLTextAreaElement).value).toBe('');

    fireEvent.change(promptInput, { target: { value: 'Custom battle' } });
    fireEvent.click(screen.getByTestId('draw-run-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('draw-adopt-var-a')).toBeTruthy();
    });
    expect((screen.getByTestId('draw-adopt-var-a') as HTMLButtonElement).disabled).toBe(true);
    unmount();

    // #3: With chapters having real contentFile -> chapter picker selects & writes real contentFile
    useAppStore.setState({
      novelChapters: [
        {
          id: 'ch-1',
          title: 'Chapter One',
          sortOrder: 1,
          sections: [{ id: 's1', sortOrder: 1, contentFile: 'chapters/001-intro.md' }],
        },
      ],
    } as never);
    const onCommitted = vi.fn();
    const { unmount: unmountDraw2 } = renderWithProvider(
      <DrawVariantsModal open onClose={vi.fn()} projectPath="/book" onCommitted={onCommitted} />,
    );
    expect(screen.getByTestId('draw-target-chapter-select')).toBeTruthy();
    fireEvent.change(screen.getByTestId('draw-base-prompt-input'), {
      target: { value: 'Scene draft' },
    });
    fireEvent.click(screen.getByTestId('draw-run-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('draw-adopt-var-a')).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId('draw-adopt-var-a'));
    const confirmDialog = await screen.findByRole('alertdialog');
    fireEvent.click(within(confirmDialog).getByRole('button', { name: 'Adopt & Write' }));
    await waitFor(() => {
      expect(mocks.agent.selectDrawVariant).toHaveBeenCalledWith(
        expect.objectContaining({ targetRelativePath: 'chapters/001-intro.md' }),
      );
      expect(onCommitted).toHaveBeenCalled();
    });
    unmountDraw2();

    // #4: StyleLearningDrawer clearing chapter title does NOT bounce back
    renderWithProvider(
      <StyleLearningDrawer open onClose={vi.fn()} projectPath="/book" chapterTitle="Chapter 9" />,
    );
    fireEvent.click(screen.getByTestId('style-toggle-record-btn'));
    const titleInput = screen.getByPlaceholderText('Chapter title') as HTMLInputElement;
    expect(titleInput.value).toBe('Chapter 9');
    fireEvent.change(titleInput, { target: { value: '' } });
    expect((screen.getByPlaceholderText('Chapter title') as HTMLInputElement).value).toBe('');
  });

  it('Review #7: direct Project A -> Project B switch closes Writing, Agent, and Setting cocreation overlays immediately', async () => {
    useAppStore.setState({
      currentProject: { projectId: 'proj-a', name: 'Book A', path: '/book-a', type: 'novel' },
    } as never);
    openWritingCocreationSurface('style');
    openAgentCocreationModal('inspector');

    const { rerender } = renderWithProvider(
      <>
        <WritingCocreationToolbarSlot chapterOrder={1} />
        <AgentCocreationOverlays projectPath="/book-a" sessionId="sess-1" />
        <SettingCocreationRenameSlot />
      </>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('cocreation-style-learning-drawer')).toBeTruthy();
      expect(screen.getByTestId('cocreation-final-context-modal')).toBeTruthy();
    });

    // Open Setting rename modal too
    fireEvent.click(screen.getByTestId('setting-safe-entity-rename-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('cocreation-safe-entity-rename-modal')).toBeTruthy();
    });

    // Switch directly from Project A -> Project B without clearing projectPath to empty first
    act(() => {
      useAppStore.setState({
        currentProject: { projectId: 'proj-b', name: 'Book B', path: '/book-b', type: 'novel' },
      } as never);
    });
    rerender(
      <FluentProvider theme={webLightTheme}>
        <>
          <WritingCocreationToolbarSlot chapterOrder={1} />
          <AgentCocreationOverlays projectPath="/book-b" sessionId="sess-2" />
          <SettingCocreationRenameSlot />
        </>
        <AppConfirmDialog />
      </FluentProvider>,
    );

    await waitFor(() => {
      expect(screen.queryByTestId('cocreation-style-learning-drawer')).toBeNull();
      expect(screen.queryByTestId('cocreation-final-context-modal')).toBeNull();
      expect(screen.queryByTestId('cocreation-safe-entity-rename-modal')).toBeNull();
    });
  });

  it('Review R2 #1: DrawVariantsModal opened from AgentCocreationOverlays omits sessionId and permissionMode for author-direct GUI', async () => {
    useAppStore.setState({
      novelChapters: [
        {
          id: 'ch-1',
          title: 'First Chapter',
          sortOrder: 1,
          sections: [{ id: 's1', sortOrder: 1, contentFile: 'chapters/001-intro.md' }],
        },
      ],
    } as never);
    openAgentCocreationModal('draw');

    renderWithProvider(<AgentCocreationOverlays projectPath="/book" sessionId="sess-suggest-1" />);

    const promptInput = await screen.findByTestId('draw-base-prompt-input');
    fireEvent.change(promptInput, { target: { value: 'Duel in the courtyard' } });
    fireEvent.click(screen.getByTestId('draw-run-btn'));

    await waitFor(() => {
      expect(mocks.agent.runDrawVariants).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('draw-adopt-var-a')).toBeTruthy();
    });
    const runPayload = mocks.agent.runDrawVariants.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(runPayload).toBeTruthy();
    expect(runPayload.sessionId).toBeUndefined();
    expect('sessionId' in runPayload).toBe(false);
    expect('permissionMode' in runPayload).toBe(false);

    fireEvent.click(screen.getByTestId('draw-adopt-var-a'));
    const confirmDialog = await screen.findByRole('alertdialog');
    fireEvent.click(within(confirmDialog).getByRole('button', { name: 'Adopt & Write' }));

    await waitFor(() => {
      expect(mocks.agent.selectDrawVariant).toHaveBeenCalledTimes(1);
    });
    const selectPayload = mocks.agent.selectDrawVariant.mock.calls[0]?.[0] as Record<
      string,
      unknown
    >;
    expect(selectPayload).toBeTruthy();
    expect(selectPayload.sessionId).toBeUndefined();
    expect('sessionId' in selectPayload).toBe(false);
    expect('permissionMode' in selectPayload).toBe(false);
    expect(selectPayload.targetChapterId).toBe('ch-1');
    expect('requireAdultTrack' in selectPayload).toBe(false);
  });

  it('Round 22 [Micro P1-1]: DrawVariantsModal forwards targetChapterId and requireAdultTrack on dual_track_adult adopt, and resolves chapter by targetRelativePath without falling back to novelChapters[0]', async () => {
    useAppStore.setState({
      novelChapters: [
        {
          id: 'ch-public',
          title: 'Public Opening',
          sortOrder: 1,
          sections: [{ id: 's1', sortOrder: 1, contentFile: 'chapters/001-public.md' }],
        },
        {
          id: 'ch-adult',
          title: 'Hidden Night',
          sortOrder: 2,
          sections: [{ id: 's2', sortOrder: 1, contentFile: 'chapters/002-adult.md' }],
        },
      ],
    } as never);

    mocks.agent.runDrawVariants.mockResolvedValueOnce({
      drawSessionId: 'draw-adult-1',
      projectPath: '/book',
      targetChapterId: 'ch-adult',
      effectiveRatingTrack: 'dual_track_adult',
      baselineHash: 'hash-adult-1',
      variants: [
        {
          variantId: 'var-adult',
          index: 0,
          label: 'Adult Variant',
          stylePrompt: 'Intense',
          status: 'ok',
          text: 'Adult chapter candidate text.',
          contentSha256: 'sha-adult',
          latencyMs: 320,
          metrics: {
            charCount: 29,
            paragraphCount: 1,
            dialogueRatio: 0.1,
            avgSentenceLength: 14,
            sentenceLengthStdDev: 2,
            lexicalDiversity: 0.9,
          },
        },
      ],
      pairwiseDivergence: [],
      createdAt: 1700000001000,
      committed: false,
    });

    // Case 1: Only targetRelativePath passed (no explicit targetChapterId) — must resolve ch-adult, NOT novelChapters[0] (ch-public)
    const { unmount } = renderWithProvider(
      <DrawVariantsModal
        open
        onClose={vi.fn()}
        projectPath="/book"
        targetRelativePath="chapters/002-adult.md"
      />,
    );

    fireEvent.change(screen.getByTestId('draw-base-prompt-input'), {
      target: { value: 'Dual track adult scene' },
    });
    fireEvent.click(screen.getByTestId('draw-run-btn'));

    await waitFor(() => {
      expect(screen.getByTestId('draw-adopt-var-adult')).toBeTruthy();
    });
    expect(mocks.agent.runDrawVariants).toHaveBeenCalledWith(
      expect.objectContaining({
        projectPath: '/book',
        targetChapterId: 'ch-adult',
      }),
    );

    fireEvent.click(screen.getByTestId('draw-adopt-var-adult'));
    const confirmDialog = await screen.findByRole('alertdialog');
    fireEvent.click(within(confirmDialog).getByRole('button', { name: 'Adopt & Write' }));

    await waitFor(() => {
      expect(mocks.agent.selectDrawVariant).toHaveBeenCalledWith(
        expect.objectContaining({
          projectPath: '/book',
          drawSessionId: 'draw-adult-1',
          winnerVariantId: 'var-adult',
          targetChapterId: 'ch-adult',
          targetRelativePath: 'chapters/002-adult.md',
          requireAdultTrack: true,
          expectedBaselineHash: 'hash-adult-1',
        }),
      );
    });
    unmount();

    // Case 2: Unregistered targetRelativePath — must NOT send novelChapters[0].id ('ch-public'),
    // and omits requireAdultTrack for public track
    mocks.agent.runDrawVariants.mockClear();
    mocks.agent.selectDrawVariant.mockClear();
    mocks.agent.runDrawVariants.mockResolvedValueOnce({
      drawSessionId: 'draw-unlisted-1',
      projectPath: '/book',
      effectiveRatingTrack: 'dual_track_public',
      baselineHash: 'hash-unlisted-1',
      variants: [
        {
          variantId: 'var-u',
          index: 0,
          label: 'Clean',
          stylePrompt: 'Crisp',
          status: 'ok',
          text: 'Unlisted path text.',
          contentSha256: 'sha-u',
          latencyMs: 200,
          metrics: {
            charCount: 19,
            paragraphCount: 1,
            dialogueRatio: 0.0,
            avgSentenceLength: 10,
            sentenceLengthStdDev: 1,
            lexicalDiversity: 0.85,
          },
        },
      ],
      pairwiseDivergence: [],
      createdAt: 1700000002000,
      committed: false,
    });

    renderWithProvider(
      <DrawVariantsModal
        open
        onClose={vi.fn()}
        projectPath="/book"
        targetRelativePath="chapters/999-unlisted.md"
      />,
    );
    fireEvent.change(screen.getByTestId('draw-base-prompt-input'), {
      target: { value: 'Unlisted chapter draft' },
    });
    fireEvent.click(screen.getByTestId('draw-run-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('draw-adopt-var-u')).toBeTruthy();
    });
    const runArg = mocks.agent.runDrawVariants.mock.calls[0]?.[0] as Record<string, unknown>;
    expect('targetChapterId' in runArg).toBe(false);

    fireEvent.click(screen.getByTestId('draw-adopt-var-u'));
    const confirmDialog2 = await screen.findByRole('alertdialog');
    fireEvent.click(within(confirmDialog2).getByRole('button', { name: 'Adopt & Write' }));
    await waitFor(() => {
      expect(mocks.agent.selectDrawVariant).toHaveBeenCalledTimes(1);
    });
    const selectArg = mocks.agent.selectDrawVariant.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(selectArg.targetRelativePath).toBe('chapters/999-unlisted.md');
    expect('targetChapterId' in selectArg).toBe(false);
    expect('requireAdultTrack' in selectArg).toBe(false);
  });
});
