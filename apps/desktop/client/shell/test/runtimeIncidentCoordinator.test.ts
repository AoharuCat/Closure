import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  RuntimeIncidentCardPayload,
  RuntimeIncidentInput,
  RuntimeIncidentSubsystem,
} from '@closure/shared-contracts';
import {
  classifyProviderFailureCategory,
  clearRuntimeIncidentListenersForTests,
  emitChapterChainFailureIncident,
  emitClassifiedTaskFailureIncident,
  registerRuntimeIncidentListener,
} from '@closure/shell-core/observability/incidentSink';
import {
  createRuntimeIncidentCoordinator,
  inferIncidentActions,
} from '../main/observability/runtimeIncidentCoordinator';
import { createRuntimeIncidentInbox } from '../main/observability/runtimeIncidentInbox';

const PROJECT_PATH = 'C:\\projects\\proxy-recovery-test';

beforeEach(() => {
  clearRuntimeIncidentListenersForTests();
});

afterEach(() => {
  clearRuntimeIncidentListenersForTests();
});

describe('Location/proxy failure classification & recovery action routing across all 5 chains', () => {
  it('classifies location-unsupported and FAILED_PRECONDITION regional errors as network (even with HTTP 403)', () => {
    expect(classifyProviderFailureCategory(undefined, 'cli-acp-location-unsupported')).toBe(
      'network',
    );
    expect(classifyProviderFailureCategory('location-unsupported', 'region blocked')).toBe(
      'network',
    );
    expect(
      classifyProviderFailureCategory(
        undefined,
        'FAILED_PRECONDITION (code 400): User location is not supported for the API use.',
      ),
    ).toBe('network');
    expect(
      classifyProviderFailureCategory(
        undefined,
        'HTTP 403 FAILED_PRECONDITION: User location is not supported',
      ),
    ).toBe('network');
  });

  it('selects subsystem primary recovery action first and appends open_network_settings for network errors', () => {
    const cases: Array<[RuntimeIncidentSubsystem, string[]]> = [
      ['deep-inquiry', ['resume_deep_inquiry', 'open_network_settings', 'dismiss']],
      ['deep-inquiry-branch', ['resume_deep_inquiry', 'open_network_settings', 'dismiss']],
      ['chapter-chain', ['resume_chapter_chain', 'open_network_settings', 'dismiss']],
      ['chapter-chain-resume', ['resume_chapter_chain', 'open_network_settings', 'dismiss']],
      ['decon', ['resume_decon', 'open_network_settings', 'dismiss']],
      ['bg-agent', ['resume_bg_task', 'open_network_settings', 'dismiss']],
      ['dialogue', ['retry_manual', 'open_network_settings', 'dismiss']],
      ['provider', ['retry_manual', 'open_network_settings', 'dismiss']],
    ];
    for (const [subsystem, expected] of cases) {
      expect(inferIncidentActions({ subsystem, category: 'network' })).toEqual(expected);
    }

    expect(inferIncidentActions({ subsystem: 'deep-inquiry', category: 'auth' })).toEqual([
      'resume_deep_inquiry',
      'open_model_settings',
      'dismiss',
    ]);
    expect(inferIncidentActions({ subsystem: 'dialogue', category: 'credits-exhausted' })).toEqual([
      'retry_manual',
      'open_model_settings',
      'dismiss',
    ]);
    expect(inferIncidentActions({ subsystem: 'sandbox', category: 'sandbox' })).toEqual([
      'dismiss',
    ]);
  });

  it('routes location-unsupported incidents straight to Tier-D local card without waking Leader or auto-resuming', async () => {
    const locationErr =
      'FAILED_PRECONDITION (code 400): User location is not supported for the API use.';
    const category = classifyProviderFailureCategory(undefined, locationErr);
    expect(category).toBe('network');

    const chains: Array<{
      subsystem: RuntimeIncidentSubsystem;
      expectedPrimary: string;
      runId?: string;
      taskId?: string;
    }> = [
      { subsystem: 'chapter-chain', expectedPrimary: 'resume_chapter_chain', runId: 'run-ch-1' },
      { subsystem: 'deep-inquiry', expectedPrimary: 'resume_deep_inquiry', runId: 'inq-1' },
      { subsystem: 'bg-agent', expectedPrimary: 'resume_bg_task', taskId: 'bg-1' },
      { subsystem: 'decon', expectedPrimary: 'resume_decon', runId: 'decon-1' },
      { subsystem: 'dialogue', expectedPrimary: 'retry_manual' },
    ];

    for (const item of chains) {
      const inbox = createRuntimeIncidentInbox();
      const autoResume = vi.fn().mockResolvedValue({ ok: true });
      const wakeLeader = vi.fn().mockResolvedValue({ delivered: true });
      const cards: RuntimeIncidentCardPayload[] = [];
      const coordinator = createRuntimeIncidentCoordinator({
        inbox,
        isShowcaseSandbox: () => false,
        resolveAllowAdult: () => false,
        resolveSessionPermissionMode: () => 'execution',
        wakeLeader,
        emitLocalIncidentCard: (c) => cards.push(c),
        autoResumeHandlers: { [item.subsystem]: autoResume },
      });

      const res = await coordinator.handleIncident({
        projectPath: PROJECT_PATH,
        sessionId: 'sess-proxy',
        subsystem: item.subsystem,
        category: category!,
        title: `${item.subsystem} 地区受限`,
        summary: locationErr,
        errorMessage: locationErr,
        ...(item.runId ? { runId: item.runId } : {}),
        ...(item.taskId ? { taskId: item.taskId } : {}),
        recoverable: true,
      });

      expect(res.effectiveTier).toBe('D');
      expect(res.actionTaken).toBe('surfaced-local-card');
      expect(autoResume).not.toHaveBeenCalled();
      expect(wakeLeader).not.toHaveBeenCalled();
      expect(cards).toHaveLength(1);
      expect(cards[0]?.actions).toEqual([item.expectedPrimary, 'open_network_settings', 'dismiss']);
    }
  });

  it('emitChapterChainFailureIncident and emitClassifiedTaskFailureIncident emit Tier-D network cards with runId & recovery actions', () => {
    const emitted: RuntimeIncidentInput[] = [];
    const off = registerRuntimeIncidentListener((inc) => emitted.push(inc));
    try {
      emitChapterChainFailureIncident(
        PROJECT_PATH,
        'sess-ch',
        'cli-acp-location-unsupported: User location is not supported',
        'run-chain-42',
      );
      emitChapterChainFailureIncident(
        PROJECT_PATH,
        'sess-ch',
        'FAILED_PRECONDITION (code 400): User location is not supported for the API use.',
        'run-chain-43',
        { resume: true, persisted: true },
      );
      emitClassifiedTaskFailureIncident({
        projectPath: PROJECT_PATH,
        subsystem: 'decon',
        primaryAction: 'resume_decon',
        fallbackTier: 'B',
        recoverable: false,
        runId: 'decon-job-99',
        title: '拆书流水线失败（p1b）',
        summary: 'cli-acp-location-unsupported',
      });
      emitClassifiedTaskFailureIncident({
        projectPath: PROJECT_PATH,
        subsystem: 'decon',
        primaryAction: 'resume_decon',
        fallbackTier: 'B',
        recoverable: false,
        runId: 'decon-job-100',
        title: '拆书流水线失败（p2）',
        summary: 'p2 parse error',
      });

      expect(emitted).toHaveLength(4);
      expect(emitted[0]).toMatchObject({
        subsystem: 'chapter-chain',
        category: 'network',
        tier: 'D',
        runId: 'run-chain-42',
        actions: ['resume_chapter_chain', 'open_network_settings', 'dismiss'],
      });
      expect(emitted[1]).toMatchObject({
        subsystem: 'chapter-chain-resume',
        category: 'network',
        tier: 'D',
        runId: 'run-chain-43',
        persistedOutput: true,
        actions: ['resume_chapter_chain', 'open_network_settings', 'dismiss'],
      });
      expect(emitted[2]).toMatchObject({
        subsystem: 'decon',
        category: 'network',
        tier: 'D',
        runId: 'decon-job-99',
        actions: ['resume_decon', 'open_network_settings', 'dismiss'],
      });
      expect(emitted[3]).toMatchObject({
        subsystem: 'decon',
        category: 'task_failed',
        tier: 'B',
        runId: 'decon-job-100',
        actions: ['resume_decon', 'dismiss'],
      });
    } finally {
      off();
    }
  });
});
