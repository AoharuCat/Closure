import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PreWriteFailedCheck } from '@closure/shared-contracts';
import {
  extractPreWriteGateMetadata,
  PreWriteReadinessToolCard,
} from '../src/features/agent-panel/PreWriteReadinessToolCard';
import { AgentToolCard } from '../src/features/agent-panel/AgentToolCard';
import { PreWriteSkipConfirmSection } from '../src/features/outline/PreWriteSkipConfirmSection';
import { PreWriteReadinessModal } from '../src/features/outline/PreWriteReadinessModal';
import { formatPreWriteCheckSummary } from '../src/features/outline/preWriteReadinessI18n';
import { dispatchWorkbenchPromptWithDraftFallback } from '../src/features/outline/episodeWritingBridge';
import {
  buildLeaderAutoRemediatePrompt,
  resolveValveCheckJumpTarget,
  usePreWriteReadinessStore,
} from '../src/features/outline/preWriteReadinessStore';
import { _seedI18nMessagesForTest } from '../src/shared/i18n/useI18n';
import zhOutlineRaw from '../src/shared/i18n/zh-CN/outline.yaml?raw';
import { loadYamlDocument } from '../src/shared/utils/yaml';
import { useToastStore } from '../src/shared/store/toastStore';
import {
  DeliveryReceiptExemplarSummary,
  extractExemplarReceiptSummary,
} from '../src/features/cocreation/DeliveryReceiptExemplarSummary';
import { useAppStore } from '../src/shared/store/appStore';
import { useConfirmStore } from '../src/shared/store/confirmStore';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import type { FinalContextSnapshotDto } from '../src/shared/api/cocreationKernel';

const t = (key: string, vars?: Record<string, string | number>) =>
  vars ? `${key}:${Object.values(vars).join(',')}` : key;

afterEach(() => {
  cleanup();
  useConfirmStore.getState().resolveConfirm(false);
});

describe('preWriteReadiness UI', () => {
  it('maps foundation.text_model_configured to settings/model jump and localized summary', () => {
    const check: PreWriteFailedCheck = {
      checkId: 'foundation.text_model_configured',
      domain: 'book_foundation',
      remediationTrack: 'requires_author_input',
      summaryZh: '未配置模型',
      suggestedTools: [],
    };
    expect(resolveValveCheckJumpTarget(check)).toEqual({
      kind: 'settings',
      section: 'model',
      labelKey: 'outlinePage.readinessValve.jumpModels',
    });
    const translated = (key: string, vars?: Record<string, string | number>) =>
      `tr:${key}${vars ? `:${Object.values(vars).join(',')}` : ''}`;
    expect(
      formatPreWriteCheckSummary(
        check,
        { chapterNumber: 1, humanizeFallback: (s) => s },
        translated,
      ),
    ).toBe('tr:outlinePage.readinessValve.check_foundation_text_model_configured');
  });

  it('prefers characterName over characterId in incomplete character summary and falls back cleanly', () => {
    const check: PreWriteFailedCheck = {
      checkId: 'entity.sa_character_completeness',
      domain: 'entity_character_atlas',
      remediationTrack: 'auto_remediable_by_leader',
      summaryZh: 'fallback',
      suggestedTools: [],
      details: {
        incompleteCharacters: [
          {
            characterId: 'char-beata',
            characterName: '贝娅塔·诺瓦克',
            missingAnchors: ['readerHook', 'humanNoise'],
          },
          { characterId: 'char-fallback', characterName: '   ', missingAnchors: ['arcType'] },
        ],
      },
    };
    const out = formatPreWriteCheckSummary(
      check,
      { chapterNumber: 1, humanizeFallback: (s) => s },
      t,
    );
    expect(out).toContain('贝娅塔·诺瓦克,2');
    expect(out).not.toContain('char-beata');
    expect(out).toContain('char-fallback,1');
  });

  it('disables skip button when foundation.text_model_configured is missing', () => {
    render(
      <PreWriteSkipConfirmSection
        checks={[
          {
            checkId: 'foundation.text_model_configured',
            domain: 'book_foundation',
            remediationTrack: 'requires_author_input',
            summaryZh: '未配置模型',
            suggestedTools: [],
          },
        ]}
        onConfirmSkip={vi.fn()}
        t={t}
      />,
    );
    expect(screen.getByTestId('prewrite-skip-disabled-reason')).toBeTruthy();
    expect((screen.getByTestId('prewrite-skip-with-risk-btn') as HTMLButtonElement).disabled).toBe(
      true,
    );
  });

  it('auto-opens AgentToolCard for prewrite-readiness-blocked and sends explicit author confirmation on skip', async () => {
    const sendSpy = vi.fn(async () => true);
    useAppStore.setState({ sendAgentMessage: sendSpy });

    render(
      <AgentToolCard
        result={{
          toolName: 'write_chapter',
          output: 'blocked',
          metadata: {
            type: 'prewrite-skip-confirmation-required',
            episodeId: 'ep-1',
            chapterNumber: 1,
            confirmToken: 'tok-abc123',
            missingChecks: [
              {
                checkId: 'foundation.writing_style_established',
                domain: 'book_foundation',
                remediationTrack: 'requires_author_input',
                summaryZh: 'raw zh must not appear',
                suggestedTools: [],
              },
            ],
          },
        }}
      />,
    );

    expect(screen.getByTestId('prewrite-readiness-tool-card')).toBeTruthy();
    expect(screen.queryByText('raw zh must not appear')).toBeNull();
    expect(screen.getByTestId('prewrite-gate-open-decon-btn')).toBeTruthy();

    fireEvent.click(screen.getByTestId('prewrite-gate-skip-btn'));
    await waitFor(() => {
      expect(useConfirmStore.getState().confirmOptions).not.toBeNull();
    });
    useConfirmStore.getState().resolveConfirm(true);
    await waitFor(() => {
      expect(sendSpy).toHaveBeenCalledTimes(1);
    });
  });

  it('hides skip button in PreWriteReadinessToolCard on unskippable or sandbox block', () => {
    render(
      <PreWriteReadinessToolCard
        metadata={{
          type: 'prewrite-readiness-blocked',
          failureCode: 'unskippable-check-present',
          unskippableCheckIds: ['foundation.text_model_configured'],
          episodeId: 'ep-1',
          chapterNumber: 1,
          missingChecks: [
            {
              checkId: 'foundation.text_model_configured',
              domain: 'book_foundation',
              remediationTrack: 'requires_author_input',
              summaryZh: 'missing model',
              suggestedTools: [],
            },
          ],
        }}
      />,
    );
    expect(screen.queryByTestId('prewrite-gate-skip-btn')).toBeNull();
  });

  it('opens workbench and saves prompt into composer draft when sendAgentMessage returns false', async () => {
    const setOpenSpy = vi.fn();
    const returnSpy = vi.fn(() => {
      useAppStore.setState({ agentViewReadonly: false });
    });
    const sendSpy = vi.fn(async () => false);
    const presetSpy = vi.fn();
    useToastStore.setState({ toasts: [] });
    useAppStore.setState({
      currentProject: { projectId: '00001', path: '/proj', name: 'Test', type: 'novel' },
    });
    useAppStore.setState({
      agentViewReadonly: true,
      setAgentPanelOpen: setOpenSpy,
      returnToParentSession: returnSpy,
      sendAgentMessage: sendSpy,
      presetDraft: presetSpy,
    });

    const sent = await dispatchWorkbenchPromptWithDraftFallback('fix checks', t);
    expect(sent).toBe(false);
    expect(setOpenSpy).toHaveBeenCalledWith(true);
    expect(returnSpy).toHaveBeenCalledTimes(1);
    expect(sendSpy).toHaveBeenCalledWith('fix checks');
    expect(presetSpy).toHaveBeenCalledWith('fix checks');
    expect(useToastStore.getState().toasts.some((toast) => toast.level === 'warning')).toBe(true);
  });

  it('omits raw episodeId, checkId, and tool IDs from buildLeaderAutoRemediatePrompt', () => {
    _seedI18nMessagesForTest('zh-CN', loadYamlDocument(zhOutlineRaw) as Record<string, unknown>);
    const prompt = buildLeaderAutoRemediatePrompt({
      episode: { id: 'ep-2', index: 1, title: '十四天零六小时' },
      checks: [
        {
          checkId: 'plot.outline_mirror_fresh',
          domain: 'plot_hierarchy',
          remediationTrack: 'auto_remediable_by_leader',
          summaryZh: 'raw',
          suggestedTools: ['materialize_chapter_summary', 'write_world_events'],
        },
        {
          checkId: 'world.prior_chapters_derived_fresh',
          domain: 'world_and_system_engine',
          remediationTrack: 'auto_remediable_by_leader',
          summaryZh: 'raw',
          suggestedTools: ['materialize_chapter_summary'],
        },
      ],
      locale: 'zh-CN',
    });
    expect(prompt).toContain('第 2 章');
    expect(prompt).toContain('十四天零六小时');
    expect(prompt).not.toContain('episodeId');
    expect(prompt).not.toContain('ep-2');
    expect(prompt).not.toContain('plot.outline_mirror_fresh');
    expect(prompt).not.toContain('world.prior_chapters_derived_fresh');
    expect(prompt).not.toContain('materialize_chapter_summary');
    expect(prompt).not.toContain('write_world_events');
  });
});

describe('DeliveryReceiptExemplarSummary', () => {
  it('stays silent when deliveryReceipt has no style exemplar blocks', () => {
    const slot = {
      slotSeq: 1,
      sessionId: 's',
      turnId: 't',
      recordedAt: 1,
      compactionEpoch: 0,
      contextWindowTokens: 1000,
      totalEstimatedTokens: 100,
      utilizationPercent: 10,
      tiers: [],
      prunedItems: [],
      payloadDigest: '',
      payloadSha256: 'abc',
      redactionCount: 0,
    } as FinalContextSnapshotDto;
    const { container } = render(<DeliveryReceiptExemplarSummary slot={slot} t={t} />);
    expect(container.firstChild).toBeNull();
    expect(extractExemplarReceiptSummary(slot)).toBeNull();
  });

  it('renders pinned/dynamic counts, chars, muted badge, and titles when present', () => {
    const slot = {
      slotSeq: 1,
      sessionId: 's',
      turnId: 't',
      recordedAt: 1,
      compactionEpoch: 0,
      contextWindowTokens: 1000,
      totalEstimatedTokens: 500,
      utilizationPercent: 50,
      tiers: [],
      prunedItems: [],
      payloadDigest: '',
      payloadSha256: 'abc',
      redactionCount: 0,
      deliveryReceipt: {
        schemaVersion: 1,
        blocks: [
          {
            blockId: 'style_exemplars_pinned',
            status: 'selected',
            charLength: 4200,
            reason: 'density=deep;count=3',
            preview: '常驻 3 段（4200 字 · deep）：雨夜开篇、茶摊试探、巷尾对峙',
          },
          {
            blockId: 'style_exemplars_dynamic',
            status: 'selected',
            charLength: 1800,
            reason: 'density=deep;count=1',
            preview: '动态 1 段（1800 字 · deep）：悬念收尾',
          },
          {
            blockId: 'muted_slot:abstract_style_prose',
            status: 'dropped',
            charLength: 0,
            reason: 'muted_by_style_exemplars',
          },
        ],
      },
    } as unknown as FinalContextSnapshotDto;

    render(<DeliveryReceiptExemplarSummary slot={slot} t={t} />);
    expect(screen.getByTestId('delivery-receipt-exemplar-summary')).toBeTruthy();
    expect(screen.getByText('雨夜开篇')).toBeTruthy();
    expect(screen.getByText('悬念收尾')).toBeTruthy();
    expect(screen.getByText('cocreation.inspector.exemplars.abstractMutedBadge')).toBeTruthy();
  });

  it('does not leak raw suggestedTools IDs in title or aria-label inside PreWriteReadinessModal', () => {
    usePreWriteReadinessStore.setState({
      open: true,
      rechecking: false,
      payload: {
        projectPath: '/tmp/demo',
        episode: { id: 'ep-1', index: 0, title: 'Episode 1' },
        action: 'open',
        result: {
          passed: false,
          failedChecks: [
            {
              checkId: 'chapter.summary_stale',
              domain: 'entity_character_atlas',
              remediationTrack: 'auto_remediable_by_leader',
              summaryZh: '摘要待更新',
              suggestedTools: ['materialize_chapter_summary', 'write_world_events'],
            },
          ],
          autoRemediableChecks: [
            {
              checkId: 'chapter.summary_stale',
              domain: 'entity_character_atlas',
              remediationTrack: 'auto_remediable_by_leader',
              summaryZh: '摘要待更新',
              suggestedTools: ['materialize_chapter_summary', 'write_world_events'],
            },
          ],
          authorInputChecks: [],
        },
      },
    });
    try {
      render(
        <ClosureFluentProvider>
          <PreWriteReadinessModal />
        </ClosureFluentProvider>,
      );
      const modal = screen.getByTestId('prewrite-readiness-valve-modal');
      for (const el of modal.querySelectorAll('[title], [aria-label]')) {
        const title = el.getAttribute('title') ?? '';
        const aria = el.getAttribute('aria-label') ?? '';
        expect(title).not.toContain('materialize_chapter_summary');
        expect(title).not.toContain('write_world_events');
        expect(aria).not.toContain('materialize_chapter_summary');
        expect(aria).not.toContain('write_world_events');
      }
      expect(modal.textContent).not.toContain('materialize_chapter_summary');
      expect(modal.textContent).not.toContain('write_world_events');
    } finally {
      usePreWriteReadinessStore.getState().reset();
    }
  });

  it('Fix Wave #16C: resolves chapterNumber from episodeId suffix (ep-6 -> 6) or null instead of hardcoded 1', () => {
    expect(
      extractPreWriteGateMetadata({
        type: 'prewrite-readiness-blocked',
        episodeId: 'ep-6',
        missingChecks: [],
      })?.chapterNumber,
    ).toBe(6);

    expect(
      extractPreWriteGateMetadata({
        type: 'prewrite-readiness-blocked',
        episodeId: 'intro',
        readinessValve: { chapterNumber: 4, failedChecks: [] },
      })?.chapterNumber,
    ).toBe(4);

    expect(
      extractPreWriteGateMetadata({
        type: 'prewrite-readiness-blocked',
        episodeId: 'intro-scene',
        missingChecks: [],
      })?.chapterNumber,
    ).toBeNull();
  });
});
