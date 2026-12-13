/**
 * Round 12 UI & Stream Buffer fixes regression suite:
 * - Micro P2-1: `agentStreamBuffer.ts` cross-session isolation for `child-start:<childSid>`
 *   placeholders during `purgeSessionStreams` / `forgetSessionStreams` / `discardChildStartedPlaceholder`.
 * - Micro P1-1 (UI): `ManagedToolsSection.tsx` Whisper probe states on Windows
 *   (`canDownload: false` hides doomed button and guides manual install; existing `whisper-cli.exe`
 *   missing only `ggml-base.bin` shows model-only download CTA and warning badge for both
 *   system/managed and custom paths).
 */
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { create } from 'zustand';
import type { ResearchManagedToolsSnapshot } from '@closure/shared-contracts';
import type { AgentMessage } from '../src/shared/api/agent';
import {
  __clearAgentStreamBuffers,
  bufferChildStreamDelta,
  bufferStreamDelta,
  discardChildStartedPlaceholder,
  ensureChildStartedPlaceholder,
  forgetSessionStreams,
  purgeSessionStreams,
  readAgentStreamSummarySnapshot,
  setStreamFlushIntervalMs,
  type ChildStreamScope,
  type StreamBufferState,
} from '../src/shared/store/agentStreamBuffer';
import { ManagedToolsSection } from '../src/features/research-settings/ManagedToolsSection';
import { translate } from '../src/shared/i18n/useI18n';

function createStreamStore(initialSessionId: string | null = 'sess-a') {
  return create<StreamBufferState>()(() => ({
    agentSessionId: initialSessionId,
    agentMessages: [] as AgentMessage[],
  }));
}

function makeSnapshot(
  whisperOverrides: Partial<ResearchManagedToolsSnapshot['tools']['whisper']>,
  overrides?: Partial<Omit<ResearchManagedToolsSnapshot, 'tools'>>,
): ResearchManagedToolsSnapshot {
  return {
    asrMode: 'local',
    whisperModelReady: false,
    tools: {
      browser: {
        id: 'browser',
        state: 'ready',
        source: 'system',
        canDownload: false,
        executablePath: 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
      },
      ffmpeg: {
        id: 'ffmpeg',
        state: 'ready',
        source: 'managed',
        canDownload: true,
        executablePath: 'C:\\Closure\\managed-tools\\ffmpeg\\ffmpeg.exe',
      },
      ytDlp: {
        id: 'ytDlp',
        state: 'ready',
        source: 'managed',
        canDownload: true,
        executablePath: 'C:\\Closure\\managed-tools\\yt-dlp\\yt-dlp.exe',
      },
      whisper: {
        id: 'whisper',
        state: 'missing',
        source: 'none',
        canDownload: false,
        installCommand: 'winget install GeorgiGerganov.Whisper.cpp',
        installGuideUrl: 'https://github.com/ggml-org/whisper.cpp',
        ...whisperOverrides,
      },
    },
    ...overrides,
  };
}

describe('Round 12 Micro P2-1: agentStreamBuffer cross-session child-start isolation', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    __clearAgentStreamBuffers();
    setStreamFlushIntervalMs(250);
  });

  afterEach(() => {
    __clearAgentStreamBuffers();
    vi.useRealTimers();
  });

  it('preserves session A child-start tracking and activeChildCount when session B purges or forgets streams, then cleanly replaces placeholder on first delta', () => {
    const store = createStreamStore('sess-a');
    const scopeA: ChildStreamScope = {
      childSessionId: 'child-a1',
      source: 'subagent',
      role: 'researcher',
      depth: 1,
    };
    const scopeB: ChildStreamScope = {
      childSessionId: 'child-b1',
      source: 'subagent',
      role: 'reviewer',
      depth: 1,
    };

    // Session A dispatches a child and creates its synthetic `child-start:child-a1` placeholder.
    ensureChildStartedPlaceholder(store, 'sess-a', scopeA);
    expect(store.getState().agentMessages.map((m) => m.id)).toEqual(['child-start:child-a1']);
    expect(readAgentStreamSummarySnapshot('sess-a')).toMatchObject({
      isStreaming: true,
      activeChildCount: 1,
    });

    // Session B also starts its own child & leader stream while active, then view returns to A.
    store.setState({ agentSessionId: 'sess-b' });
    ensureChildStartedPlaceholder(store, 'sess-b', scopeB);
    bufferStreamDelta(store, 'sess-b', 'leader-b1', 'text', 'B output');
    expect(readAgentStreamSummarySnapshot('sess-b')).toMatchObject({
      isStreaming: true,
      activeChildCount: 1,
    });

    // Switch active view back to Session A (holding A's pending child-start placeholder).
    store.setState({
      agentSessionId: 'sess-a',
      agentMessages: [
        {
          id: 'child-start:child-a1',
          role: 'assistant',
          content: '[subagent:researcher]',
          streaming: true,
          createdAt: Date.now(),
        },
      ],
    });

    // Session B finishes (purge) and is deleted (forget) BEFORE child-a1 receives its first delta.
    purgeSessionStreams(store, 'sess-b');
    expect(readAgentStreamSummarySnapshot('sess-b')).toMatchObject({
      isStreaming: false,
      activeChildCount: 0,
    });
    expect(readAgentStreamSummarySnapshot('sess-a')).toMatchObject({
      isStreaming: true,
      activeChildCount: 1,
    });

    forgetSessionStreams('sess-b');
    expect(readAgentStreamSummarySnapshot('sess-a')).toMatchObject({
      isStreaming: true,
      activeChildCount: 1,
    });
    expect(store.getState().agentMessages.map((m) => m.id)).toEqual(['child-start:child-a1']);

    // First real delta for child-a1 must replace `child-start:child-a1` instead of leaving an empty bubble.
    bufferChildStreamDelta(store, 'sess-a', scopeA, 'cm-a1', 'text', '首段结论');
    expect(store.getState().agentMessages.map((m) => m.id)).toEqual(['cm-a1']);
    expect(store.getState().agentMessages[0].streaming).toBe(true);

    vi.advanceTimersByTime(250);
    expect(store.getState().agentMessages).toHaveLength(1);
    expect(store.getState().agentMessages[0].content).toBe('[subagent:researcher] 首段结论');
    expect(readAgentStreamSummarySnapshot('sess-a')).toMatchObject({
      isStreaming: true,
      activeChildCount: 1,
    });
  });

  it('ignores cross-session discardChildStartedPlaceholder and still cleans session A on its own purge/forget', () => {
    const store = createStreamStore('sess-a');
    const scopeA: ChildStreamScope = {
      childSessionId: 'child-a2',
      source: 'subagent',
      role: 'writer',
      depth: 1,
    };

    ensureChildStartedPlaceholder(store, 'sess-a', scopeA);
    discardChildStartedPlaceholder(store, 'sess-b', 'child-a2');
    expect(readAgentStreamSummarySnapshot('sess-a')).toMatchObject({
      isStreaming: true,
      activeChildCount: 1,
    });
    expect(store.getState().agentMessages.map((m) => m.id)).toEqual(['child-start:child-a2']);

    // Session A's own purge clears its synthetic placeholder and child tracking.
    purgeSessionStreams(store, 'sess-a');
    expect(readAgentStreamSummarySnapshot('sess-a')).toMatchObject({
      isStreaming: false,
      activeChildCount: 0,
    });
    expect(store.getState().agentMessages).toHaveLength(0);

    // Session A's own forget clears its child-start tracking as well.
    ensureChildStartedPlaceholder(store, 'sess-a', scopeA);
    expect(readAgentStreamSummarySnapshot('sess-a').activeChildCount).toBe(1);
    forgetSessionStreams('sess-a');
    expect(readAgentStreamSummarySnapshot('sess-a')).toMatchObject({
      isStreaming: false,
      activeChildCount: 0,
    });
  });

  it('does not drop session A active child delta buffer when session B purges or forgets', () => {
    const store = createStreamStore('sess-a');
    const scopeA: ChildStreamScope = {
      childSessionId: 'child-a3',
      source: 'subagent',
      role: 'analyst',
      depth: 1,
    };

    bufferChildStreamDelta(store, 'sess-a', scopeA, 'cm-a3', 'text', '分析中');
    purgeSessionStreams(store, 'sess-b');
    forgetSessionStreams('sess-b');

    expect(readAgentStreamSummarySnapshot('sess-a')).toMatchObject({
      isStreaming: true,
      activeChildCount: 1,
    });

    // Next turn message id for child-a3 still discards cm-a3 cleanly.
    bufferChildStreamDelta(store, 'sess-a', scopeA, 'cm-a4', 'text', '复核中');
    expect(store.getState().agentMessages.map((m) => m.id)).toEqual(['cm-a4']);
  });
});

describe('Round 12 Micro P1-1 UI: ManagedToolsSection Windows Whisper states', () => {
  let openExternal: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    openExternal = vi.fn();
    (window as unknown as { closureDesktop: Record<string, unknown> }).closureDesktop = {
      system: { openExternal },
    };
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('hides doomed download button when canDownload is false and shows 10-locale manual install guidance, pick-path, official guide link, and winget command', async () => {
    const onAction = vi.fn(async () => {});
    const snapshot = makeSnapshot({
      state: 'missing',
      source: 'none',
      executablePath: undefined,
      canDownload: false,
    });

    for (const locale of ['zh-CN', 'en-US'] as const) {
      const t = (key: string, vars?: Record<string, string | number>) =>
        translate(locale, key, vars);
      const { unmount } = render(
        <ManagedToolsSection t={t} snapshot={snapshot} busyKey={null} onAction={onAction} />,
      );

      const whisperRow = screen.getByTestId('managed-tool-row-whisper');
      expect(within(whisperRow).queryByTestId('managed-tool-download-whisper')).toBeNull();
      expect(whisperRow).toHaveTextContent(t('researchSettings.toolBadgeMissing'));
      expect(screen.getByTestId('managed-tool-manual-guide-whisper')).toHaveTextContent(
        t('researchSettings.toolWhisperManualGuide'),
      );
      expect(whisperRow).toHaveTextContent('winget install GeorgiGerganov.Whisper.cpp');

      await userEvent.click(screen.getByTestId('managed-tool-pick-whisper'));
      expect(onAction).toHaveBeenCalledWith({ action: 'pick-path', toolId: 'whisper' });

      await userEvent.click(screen.getByTestId('managed-tool-guide-whisper'));
      expect(openExternal).toHaveBeenCalledWith('https://github.com/ggml-org/whisper.cpp');

      unmount();
    }
  });

  it('shows warning badge and model-only one-click download button when system/managed whisper-cli.exe exists (state: missing) but ggml-base.bin is missing', async () => {
    const onAction = vi.fn(async () => {});
    const t = (key: string, vars?: Record<string, string | number>) =>
      translate('zh-CN', key, vars);
    const snapshot = makeSnapshot(
      {
        state: 'missing',
        source: 'none',
        executablePath: 'C:\\Users\\author\\scoop\\apps\\whisper-cpp\\current\\whisper-cli.exe',
        canDownload: true,
      },
      { whisperModelReady: false },
    );

    render(<ManagedToolsSection t={t} snapshot={snapshot} busyKey={null} onAction={onAction} />);

    const whisperRow = screen.getByTestId('managed-tool-row-whisper');
    expect(whisperRow).toHaveTextContent(t('researchSettings.toolWhisperModelMissing'));
    expect(whisperRow).not.toHaveTextContent(t('researchSettings.toolBadgeMissing'));
    expect(whisperRow).toHaveTextContent('whisper-cli.exe');
    expect(within(whisperRow).queryByTestId('managed-tool-manual-guide-whisper')).toBeNull();
    expect(whisperRow).not.toHaveTextContent('winget install GeorgiGerganov.Whisper.cpp');

    const downloadBtn = screen.getByTestId('managed-tool-download-whisper');
    expect(downloadBtn).toHaveTextContent(t('researchSettings.toolDownloadWhisperModel'));
    expect(downloadBtn).not.toHaveTextContent(t('researchSettings.toolDownloadWhisper'));

    await userEvent.click(downloadBtn);
    expect(onAction).toHaveBeenCalledWith({ action: 'download', toolId: 'whisper' });
  });

  it('shows model-only one-click download button and reset-auto when custom whisper-cli.exe is configured without ggml-base.bin', async () => {
    const onAction = vi.fn(async () => {});
    const t = (key: string, vars?: Record<string, string | number>) =>
      translate('en-US', key, vars);
    const snapshot = makeSnapshot(
      {
        state: 'ready',
        source: 'custom',
        executablePath: 'D:\\Tools\\whisper-cli.exe',
        canDownload: true,
      },
      { whisperModelReady: false },
    );

    render(<ManagedToolsSection t={t} snapshot={snapshot} busyKey={null} onAction={onAction} />);

    const whisperRow = screen.getByTestId('managed-tool-row-whisper');
    expect(whisperRow).toHaveTextContent(t('researchSettings.toolWhisperModelMissing'));
    expect(screen.getByTestId('managed-tool-download-whisper')).toHaveTextContent(
      t('researchSettings.toolDownloadWhisperModel'),
    );
    expect(screen.getByTestId('managed-tool-reset-whisper')).toBeInTheDocument();

    await userEvent.click(screen.getByTestId('managed-tool-download-whisper'));
    expect(onAction).toHaveBeenCalledWith({ action: 'download', toolId: 'whisper' });
  });

  it('keeps error badge and hides download button when custom whisper path is missing on disk (canDownload: false)', () => {
    const onAction = vi.fn(async () => {});
    const t = (key: string, vars?: Record<string, string | number>) =>
      translate('zh-CN', key, vars);
    const snapshot = makeSnapshot(
      {
        state: 'error',
        source: 'custom',
        executablePath: 'D:\\Deleted\\whisper-cli.exe',
        canDownload: false,
        errorMessage: '手动指定的 Whisper 可执行文件不存在，请重新选择或恢复自动识别。',
      },
      { whisperModelReady: false },
    );

    render(<ManagedToolsSection t={t} snapshot={snapshot} busyKey={null} onAction={onAction} />);

    const whisperRow = screen.getByTestId('managed-tool-row-whisper');
    expect(whisperRow).toHaveTextContent(t('researchSettings.toolBadgeError'));
    expect(whisperRow).not.toHaveTextContent(t('researchSettings.toolWhisperModelMissing'));
    expect(within(whisperRow).queryByTestId('managed-tool-download-whisper')).toBeNull();
    expect(screen.getByTestId('managed-tool-manual-guide-whisper')).toBeInTheDocument();
    expect(screen.getByTestId('managed-tool-reset-whisper')).toBeInTheDocument();
  });

  it('hides download button and manual guide once both whisper binary and ggml-base.bin model are ready', () => {
    const onAction = vi.fn(async () => {});
    const t = (key: string, vars?: Record<string, string | number>) =>
      translate('zh-CN', key, vars);
    const snapshot = makeSnapshot(
      {
        state: 'ready',
        source: 'managed',
        executablePath: 'C:\\Closure\\managed-tools\\whisper\\whisper-cli.exe',
        auxExecutablePath: 'C:\\Closure\\managed-tools\\whisper\\models\\ggml-base.bin',
        canDownload: true,
      },
      { whisperModelReady: true },
    );

    render(<ManagedToolsSection t={t} snapshot={snapshot} busyKey={null} onAction={onAction} />);

    const whisperRow = screen.getByTestId('managed-tool-row-whisper');
    expect(whisperRow).toHaveTextContent(t('researchSettings.toolBadgeReadyManaged'));
    expect(within(whisperRow).queryByTestId('managed-tool-download-whisper')).toBeNull();
    expect(within(whisperRow).queryByTestId('managed-tool-manual-guide-whisper')).toBeNull();
  });
});
