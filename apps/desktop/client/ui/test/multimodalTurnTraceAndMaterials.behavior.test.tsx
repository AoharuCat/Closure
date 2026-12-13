/**
 * Multimodal Research TurnTrace, Auxiliary Tool Cards, Materials 512MB/Global Scope,
 * and Craft Stale/Hash Honesty behavior suite (spec-multimodal-research S3/S4/S5).
 *
 * Covers:
 * 1. toolMeta registration & explicit Fluent icon mapping for all 8 multimodal tool IDs
 *    (browser_start, browser_action, browser_observe, browser_list, browser_close,
 *    media_observe, media_subtitles, research_media_candidate).
 * 2. Real main-chat groupTurns + AssistantTurnTrace:
 *    - active waiting_user browser_observe auto-opens TurnTrace & TraceRow, shows
 *      [需要你处理] pill on .agent-trace-summary-header, and updates live on resume;
 *    - historical waiting_user superseded by a newer running step for the same sessionId
 *      stays collapsed and does NOT surface a stale waiting_user alert;
 *    - media_subtitles renders both selectionRequired:true (multi-track no-concatenation
 *      notice) and selectionRequired:false (unselectedTracks disclosure + cue list);
 *    - research_media_candidate renders pending_review staging honesty (zero extra model
 *      calls, exact teachingId idempotency) and jumps to Craft queue via setActivePage('craft').
 * 3. MaterialsPage scope-aware local video vs text/subtitle import limits (512MB project
 *    local video vs 50MB docs/subtitles, global project-only notice, and video-aware
 *    rejected reason copy).
 * 4. CraftMediaTeachingView stale recheck badge ("来源待重新核验" / "Pending source recheck")
 *    and SHA-256 anchor image verification (renders <img> on hash match, falls back to
 *    mediaPreviewUnavailable on hash mismatch).
 */
import { createHash } from 'node:crypto';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  LOCAL_VIDEO_FORMATS,
  LOCAL_VIDEO_MAX_FILE_BYTES,
  type CraftMediaTeaching,
} from '@closure/shared-contracts';
import type {
  BrowserSessionView,
  WebSnapshotRevision,
} from '@closure/shared-contracts/contracts/browser-research';
import type { AgentMessage } from '../src/shared/store/agentSlice';
import { translate } from '../src/shared/i18n/useI18n';
import { useAppStore } from '../src/shared/store/appStore';
import { hasExplicitIconMapping } from '../src/features/agent-panel/fluentAgentIcons';
import { groupTurns, type AssistantTurnBlock } from '../src/features/agent-panel/messageGrouping';
import { toolIconNames, toolLabel, toolPresentation } from '../src/features/agent-panel/toolMeta';
import { AssistantTurnTrace } from '../src/features/agent-panel/TurnTrace';
import { MaterialsPage } from '../src/features/materials/MaterialsPage';
import { MaterialMediaEvidenceSection } from '../src/features/materials/MaterialMediaEvidenceSection';
import { CraftMediaTeachingView } from '../src/features/craft/CraftMediaTeachingView';

const SHA_A = `sha256:${'a'.repeat(64)}`;
const SHA_B = `sha256:${'b'.repeat(64)}`;
const SHA_C = `sha256:${'c'.repeat(64)}`;
const PNG_1X1_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const PNG_HASH = `sha256:${createHash('sha256').update(Buffer.from(PNG_1X1_BASE64, 'base64')).digest('hex')}`;

const MULTIMODAL_TOOL_IDS = [
  'browser_start',
  'browser_action',
  'browser_observe',
  'browser_list',
  'browser_close',
  'media_observe',
  'media_subtitles',
  'research_media_candidate',
] as const;

function makeBrowserSession(overrides: Partial<BrowserSessionView> = {}): BrowserSessionView {
  return {
    sessionId: '550e8400-e29b-41d4-a716-446655440000',
    backend: 'chrome',
    state: 'waiting_user',
    activePageId: 'page-1',
    activeFrameId: 'main',
    pages: [{ pageId: 'page-1', url: 'https://wiki.example.com/lore/secret' }],
    handoffReason: '检测到站点登录确认横幅，请在同一受控窗口完成登录后归还给 AI',
    memoryState: 'live',
    limitations: ['折叠区未进入视口。'],
    ...overrides,
  };
}

function makeWebSnapshot(overrides: Partial<WebSnapshotRevision> = {}): WebSnapshotRevision {
  return {
    kind: 'web-snapshot',
    schemaVersion: 1,
    projectId: 'proj-01',
    parentId: 'sess-main',
    materialId: 'mat-0123456789ab',
    sourceId: 'web-src-01',
    revisionId: SHA_A,
    sessionId: '550e8400-e29b-41d4-a716-446655440000',
    observationId: 'obs-019',
    pageId: 'page-1',
    frameId: 'main',
    url: 'https://wiki.example.com/lore/secret',
    pageUrl: 'https://wiki.example.com/lore/secret',
    capturedAt: '2026-11-13T12:00:00.000Z',
    viewport: { width: 1280, height: 800, deviceScaleFactor: 1 },
    scroll: { x: 0, y: 180 },
    screenshots: [
      {
        path: '.closure/browser/obs-019/viewport.png',
        sha256: PNG_HASH.slice(7),
        bytes: 4096,
        mimeType: 'image/png',
        width: 1280,
        height: 800,
      },
    ],
    renderedText: {
      path: '.closure/browser/obs-019/rendered.md',
      sha256: SHA_B.slice(7),
      bytes: 512,
    },
    structure: {
      path: '.closure/browser/obs-019/structure.json',
      sha256: SHA_B.slice(7),
      bytes: 1024,
    },
    evidence: {
      path: '.closure/browser/obs-019/evidence.json',
      sha256: SHA_A.slice(7),
      bytes: 2048,
    },
    manifest: {
      path: '.closure/browser/obs-019/manifest.json',
      sha256: SHA_C.slice(7),
      bytes: 768,
    },
    originalEvidenceHash: SHA_A,
    derivedTextHash: SHA_B,
    recipe: { id: 'closure-browser-visible-text', version: 1 },
    elements: [
      {
        ref: 'e1',
        tag: 'button',
        role: 'button',
        name: '站点登录确认',
        bounds: { x: 240, y: 360, width: 140, height: 36 },
      },
    ],
    frames: [{ frameId: 'main', url: 'https://wiki.example.com/lore/secret', name: 'main' }],
    limitations: ['DOM 节点树不证明画面可见。'],
    networkIssues: [],
    ...overrides,
  };
}

describe('toolMeta registration & icon coverage for all 8 multimodal tools', () => {
  it('translates every multimodal tool ID in zh-CN and en-US and maps every icon explicitly', () => {
    for (const toolId of MULTIMODAL_TOOL_IDS) {
      const pres = toolPresentation(toolId);
      expect(pres.i18nKey).toBe(`agent.tool.${toolId}`);
      expect(hasExplicitIconMapping(pres.icon)).toBe(true);

      const zhLabel = toolLabel(toolId, (k) => translate('zh-CN', k));
      const enLabel = toolLabel(toolId, (k) => translate('en-US', k));
      expect(zhLabel).not.toBe(toolId);
      expect(zhLabel).not.toBe(pres.i18nKey);
      expect(enLabel).not.toBe(toolId);
      expect(enLabel).not.toBe(pres.i18nKey);
    }

    for (const iconName of toolIconNames()) {
      expect(hasExplicitIconMapping(iconName)).toBe(true);
    }
  });
});

describe('AssistantTurnTrace multimodal browser handoff & auxiliary tool cards', () => {
  let browserResearchControlMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    browserResearchControlMock = vi.fn().mockImplementation(async ({ sessionId, command }) => ({
      session: makeBrowserSession({
        sessionId,
        state: command === 'takeover' ? 'paused' : command === 'resume' ? 'running' : 'closed',
        handoffReason: undefined,
      }),
    }));
    (window as unknown as { closureDesktop: Record<string, unknown> }).closureDesktop = {
      fs: {
        readFileBinary: vi.fn().mockResolvedValue({
          base64: PNG_1X1_BASE64,
          mimeType: 'image/png',
        }),
      },
      research: { browserResearchControl: browserResearchControlMock },
    };
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      activePage: 'workbench',
      currentProject: { path: 'C:/Projects/TestNovel', name: 'TestNovel', projectId: 'proj-01' },
    } as never);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('auto-opens TurnTrace & active waiting_user step in main chat, and clears the waiting pill on resume', async () => {
    const session = makeBrowserSession();
    const snapshot = makeWebSnapshot();
    const messages: AgentMessage[] = [
      { id: 'u-1', role: 'user', content: '帮我查看加密设定页', timestamp: 1 },
      {
        id: 't-1',
        role: 'tool',
        content: '',
        timestamp: 2,
        toolResults: [
          {
            toolCallId: 'call-obs-1',
            toolName: 'browser_observe',
            output: JSON.stringify({ session, snapshot }),
            metadata: {
              browser: session,
              webSnapshot: snapshot,
              visualAnalysis: '首屏可见设定总表与底部登录确认横幅。',
            },
          },
        ],
      },
    ];

    const blocks = groupTurns(messages);
    const turn = blocks.find((b): b is AssistantTurnBlock => b.type === 'turn')!;
    expect(turn).toBeTruthy();

    const { container } = render(
      <AssistantTurnTrace
        steps={turn.steps}
        allMessages={messages}
        lastMessage={messages.at(-1)}
        agentLoading={false}
      />,
    );

    // Outer TurnTrace is auto-expanded and displays the waiting_user pill on the summary header.
    const traceRoot = container.querySelector('.agent-trace') as HTMLElement;
    expect(traceRoot).toHaveClass('is-open');
    expect(screen.getByTestId('agent-trace-waiting-pill')).toHaveTextContent('需要你处理');

    // Inner step is also auto-expanded with takeover/resume/close controls immediately visible.
    expect(screen.getByTestId('browser-session-controls')).toBeInTheDocument();
    expect(screen.getAllByText(session.handoffReason!).length).toBeGreaterThan(0);

    // Clicking [归还给 AI] dispatches resume and live-clears the summary waiting_user pill.
    fireEvent.click(screen.getByRole('button', { name: '归还给 AI' }));
    await waitFor(() => {
      expect(browserResearchControlMock).toHaveBeenCalledWith({
        projectPath: 'C:/Projects/TestNovel',
        sessionId: session.sessionId,
        command: 'resume',
      });
    });
    await waitFor(() => {
      expect(screen.queryByTestId('agent-trace-waiting-pill')).toBeNull();
    });
    expect(screen.getByTestId('browser-session-controls')).toHaveTextContent('运行中');
  });

  it('does not auto-open or show waiting_user alert when a later step for the same session is already running', () => {
    const waitingSession = makeBrowserSession({ state: 'waiting_user' });
    const runningSession = makeBrowserSession({ state: 'running', handoffReason: undefined });
    const snapshot = makeWebSnapshot();
    const messages: AgentMessage[] = [
      { id: 'u-1', role: 'user', content: '继续浏览', timestamp: 1 },
      {
        id: 't-old',
        role: 'tool',
        content: '',
        timestamp: 2,
        toolResults: [
          {
            toolCallId: 'call-1',
            toolName: 'browser_observe',
            output: JSON.stringify({ session: waitingSession, snapshot }),
          },
        ],
      },
      {
        id: 't-new',
        role: 'tool',
        content: '',
        timestamp: 3,
        toolResults: [
          {
            toolCallId: 'call-2',
            toolName: 'browser_action',
            output: JSON.stringify({ session: runningSession, snapshot }),
          },
        ],
      },
    ];

    const turn = groupTurns(messages).find((b): b is AssistantTurnBlock => b.type === 'turn')!;
    const { container } = render(
      <AssistantTurnTrace
        steps={turn.steps}
        allMessages={messages}
        lastMessage={messages.at(-1)}
        agentLoading={false}
      />,
    );

    const traceRoot = container.querySelector('.agent-trace') as HTMLElement;
    expect(traceRoot).not.toHaveClass('is-open');
    expect(screen.queryByTestId('agent-trace-waiting-pill')).toBeNull();
    expect(screen.queryByTestId('browser-session-controls')).toBeNull();
  });

  it('renders media_subtitles multi-track selectionRequired & unselectedTracks disclosure and research_media_candidate staging honesty in TurnTrace', () => {
    const subtitlesSelectionRequired = {
      materialId: 'mat-000000000001',
      requested: { startMs: 134_000, endMs: 146_000 },
      selectionRequired: true,
      reason: 'multiple-transcript-revisions',
      availableTracks: [
        { transcriptRevisionId: SHA_A, sourceByteHash: SHA_B, transcriptHash: SHA_A },
        { transcriptRevisionId: SHA_C, sourceByteHash: SHA_B, transcriptHash: SHA_C },
      ],
      tracks: [],
      limitations: ['未分析原始音轨波形。'],
    };

    const subtitlesSelected = {
      materialId: 'mat-000000000001',
      requested: { startMs: 134_000, endMs: 146_000 },
      selectionRequired: false,
      selectedTranscriptRevisionId: SHA_A,
      availableTracks: [
        { transcriptRevisionId: SHA_A, sourceByteHash: SHA_B, transcriptHash: SHA_A },
        { transcriptRevisionId: SHA_C, sourceByteHash: SHA_B, transcriptHash: SHA_C },
      ],
      unselectedTracks: [
        { transcriptRevisionId: SHA_C, sourceByteHash: SHA_B, transcriptHash: SHA_C },
      ],
      tracks: [
        {
          revision: {
            format: 'srt',
            sourceKind: 'embedded',
            trackId: 'sub-zh',
            language: 'zh-CN',
            offsetMs: 250,
            calibrated: false,
            notes: ['内封简中字幕轨'],
          },
          cues: [
            {
              cueId: 'cue-14',
              startMs: 136_200,
              endMs: 138_900,
              text: '别往霓虹灯下面走，门框后面有人。',
            },
            { cueId: 'cue-15', startMs: 139_100, endMs: 141_500, text: '把呼吸压低。' },
          ],
          truncated: false,
        },
      ],
      truncated: false,
      limitations: ['字幕时间轴未经逐帧人工精校。'],
    };

    const stagedCandidate = {
      status: 'pending_review',
      ok: true,
      createdCardIds: ['card-1234567890ab'],
      skippedTeachingIds: ['tea-999999999999'],
      artifactPath: '.closure/craft/cand-media-01.json',
      artifactHash: SHA_B,
    };

    const setActivePage = vi.fn();
    useAppStore.setState({ setActivePage } as never);

    const messages: AgentMessage[] = [
      { id: 'u-2', role: 'user', content: '对齐字幕并暂存手艺候选', timestamp: 1 },
      {
        id: 't-sub-1',
        role: 'tool',
        content: '',
        timestamp: 2,
        toolResults: [
          {
            toolCallId: 'c-sub-1',
            toolName: 'media_subtitles',
            output: JSON.stringify(subtitlesSelectionRequired),
          },
          {
            toolCallId: 'c-sub-2',
            toolName: 'media_subtitles',
            output: JSON.stringify(subtitlesSelected),
          },
          {
            toolCallId: 'c-cand-1',
            toolName: 'research_media_candidate',
            output: JSON.stringify(stagedCandidate),
          },
        ],
      },
    ];

    const turn = groupTurns(messages).find((b): b is AssistantTurnBlock => b.type === 'turn')!;
    const { container } = render(
      <AssistantTurnTrace
        steps={turn.steps}
        allMessages={messages}
        lastMessage={messages.at(-1)}
        agentLoading={false}
      />,
    );

    // Open TurnTrace summary header.
    fireEvent.click(container.querySelector('.agent-trace-summary-header') as HTMLButtonElement);

    // Row header badges are rendered without bare tool IDs.
    expect(container).toHaveTextContent('读取本地字幕证据');
    expect(container).toHaveTextContent('暂存媒体手艺候选');
    expect(container).toHaveTextContent('需选择字幕轨');
    expect(container).toHaveTextContent('候选 2 轨');
    expect(container).toHaveTextContent('2 条字幕');
    expect(container).toHaveTextContent('未合并另 1 轨');
    expect(container).toHaveTextContent('待作者审定');

    // Expand all three tool rows and verify their structured honesty views.
    const rowToggles = container.querySelectorAll<HTMLButtonElement>('.agent-trace-toggle');
    expect(rowToggles).toHaveLength(3);
    rowToggles.forEach((btn) => fireEvent.click(btn));

    const selectionDetail = screen.getByTestId('agent-mm-subtitles-selection');
    expect(selectionDetail).toHaveTextContent(
      '当前材料存在多条字幕轨，请先选定其中一条再对齐时间轴',
    );
    expect(selectionDetail).toHaveTextContent('系统不会自动把多条字幕轨拼接成单份文本');

    const selectedDetail = screen.getByTestId('agent-mm-subtitles-detail');
    expect(selectedDetail).toHaveTextContent('别往霓虹灯下面走，门框后面有人。');
    expect(selectedDetail).toHaveTextContent('近似时间（偏移 250 毫秒）');
    expect(screen.getByTestId('agent-mm-subtitles-unselected')).toHaveTextContent(
      '另 1 条字幕轨保持独立未合并',
    );

    const stagedDetail = screen.getByTestId('agent-mm-candidate-staged');
    expect(stagedDetail).toHaveTextContent('本次暂存不额外调用模型');
    expect(stagedDetail).toHaveTextContent('仅按精确讲法标识（teachingId）幂等去重');
    expect(stagedDetail).toHaveTextContent('card-1234567890ab');

    fireEvent.click(screen.getByTestId('agent-mm-open-craft'));
    expect(setActivePage).toHaveBeenCalledWith('craft');
  });
});

describe('MaterialsPage scope-aware 512MB local video vs 50MB docs/subtitles', () => {
  beforeEach(() => {
    (window as unknown as { closureDesktop: Record<string, unknown> }).closureDesktop = {
      globalMaterialLibraryStatus: vi.fn().mockResolvedValue({
        state: 'ready',
        rootPath: 'C:/Users/Test/.closure/materials-library',
      }),
    };
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      currentProject: { path: 'C:/Projects/TestNovel', name: 'TestNovel', projectId: 'proj-01' },
      materialsScope: 'project',
      materialsList: [],
      materialsListLoading: false,
      materialsListError: null,
      loadMaterialsList: vi.fn().mockResolvedValue(undefined),
      loadCraftDistillLedgers: vi.fn().mockResolvedValue(undefined),
      materialsImporting: false,
      materialsImportProgress: null,
      materialsImportFeedback: {
        imported: [],
        rejected: [
          { name: 'oversized-raw-cut.mp4', kind: 'too-large' },
          { name: 'oversized-lore.pdf', kind: 'too-large' },
        ],
        failed: [],
      },
      materialDetailId: null,
      materialDetail: null,
      craftDistillLedgers: {},
      craftDistillProgress: {},
    } as never);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('distinguishes 512MB project local video from 50MB text/subtitles and switches accept/copy in global scope', async () => {
    const expectedVideoMaxMb = Math.round(LOCAL_VIDEO_MAX_FILE_BYTES / (1024 * 1024));
    expect(expectedVideoMaxMb).toBe(512);

    const { container, rerender } = render(<MaterialsPage />);
    const dropzone = container.querySelector('[data-materials-dropzone="true"]') as HTMLElement;
    const fileInput = container.querySelector('input.materials-fileinput') as HTMLInputElement;

    expect(dropzone).toHaveTextContent('单份上限 50MB');
    expect(dropzone).toHaveTextContent(`单份上限 ${expectedVideoMaxMb}MB`);
    for (const ext of LOCAL_VIDEO_FORMATS) {
      expect(fileInput.accept).toContain(`.${ext}`);
    }

    const rejectedList = container.querySelector('[data-rejected-list="true"]') as HTMLElement;
    expect(rejectedList).toHaveTextContent(
      `oversized-raw-cut.mp4 — 超过本地视频上限 ${expectedVideoMaxMb}MB`,
    );
    expect(rejectedList).toHaveTextContent('oversized-lore.pdf — 超过 50MB');

    // Switch to global library scope: local video extensions are excluded and project-only reason is shown.
    useAppStore.setState({
      materialsScope: 'global',
      materialsImportFeedback: {
        imported: [],
        rejected: [{ name: 'ep01-cut.mkv', kind: 'unsupported-format' }],
        failed: [],
      },
    } as never);
    rerender(<MaterialsPage />);

    await waitFor(() => {
      expect(dropzone).toHaveTextContent('本地视频仅支持导入「本项目」');
    });
    expect(fileInput.accept).not.toContain('.mp4');
    expect(container.querySelector('[data-rejected-list="true"]')).toHaveTextContent(
      'ep01-cut.mkv — 本地视频仅支持导入「本项目」',
    );
  });
});

describe('CraftMediaTeachingView stale recheck honesty & SHA-256 anchor image verification', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('renders 来源待重新核验 on stale media teachings and verifies anchor image SHA-256 before rendering <img>', async () => {
    const readFileBinaryMock = vi.fn().mockResolvedValue({
      base64: PNG_1X1_BASE64,
      mimeType: 'image/png',
    });
    (window as unknown as { closureDesktop: Record<string, unknown> }).closureDesktop = {
      fs: { readFileBinary: readFileBinaryMock },
    };
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      currentProject: { path: 'C:/Projects/TestNovel', name: 'TestNovel', projectId: 'proj-01' },
    } as never);

    const makeTeaching = (imageHash: string, stale: boolean): CraftMediaTeaching => ({
      evidenceKind: 'media',
      originKind: 'media_analysis',
      teachingId: 'tea-222222222222',
      materialId: 'mat-000000000001',
      materialContentHash: SHA_B,
      author: '分镜研究记录',
      originTier: 'original',
      observation: '门框黑影遮挡左侧画面形成压迫感。',
      rank: 'normal',
      note: null,
      stale,
      mediaEvidence: {
        source: {
          kind: 'video',
          sourceId: 'mat-000000000001',
          revisionId: SHA_A,
          originalHash: SHA_B,
          derivedHash: SHA_C,
          recipe: { id: 'dsh-video-storyboard', version: '1.0' },
        },
        analysis: {
          artifactPath: '.closure/craft/cand-01.json',
          artifactHash: SHA_C,
          revisionId: 'rev-01',
          recipe: { id: 'craft-media-distill', version: '1.0' },
          claimId: 'claim-01',
          kind: 'craft_candidate',
          actualModalities: ['frames'],
          limitations: [],
        },
        anchors: [
          {
            kind: 'video_frame',
            frameId: 'f-12',
            sourceRevisionId: SHA_A,
            actualMs: 12_400,
            decodedPtsSeconds: 12.4,
            timestampBasis: 'decoded-pts',
            artifactPath: '.closure/media/mat-000000000001/frame-12.png',
            imageHash,
          },
        ],
      },
    });

    const t = (k: string, v?: Record<string, string | number>) => translate('zh-CN', k, v);

    // 1. Stale + mismatched hash: shows 来源待重新核验 and refuses to render unverified <img>.
    const view = render(
      <CraftMediaTeachingView
        teaching={makeTeaching(SHA_A, true)}
        rejected={false}
        onJumpMediaSource={vi.fn()}
        onChangeRank={vi.fn()}
        t={t}
      />,
    );

    expect(view.container.querySelector('[data-craft-stale="true"]')).toHaveTextContent(
      '来源待重新核验',
    );
    await waitFor(() => {
      expect(view.container).toHaveTextContent('暂无法读取锚点图像');
    });
    expect(screen.queryByRole('img')).toBeNull();

    // 2. Rerender with matching SHA-256 hash: renders verified <img>.
    view.rerender(
      <CraftMediaTeachingView
        teaching={makeTeaching(PNG_HASH, false)}
        rejected={false}
        onJumpMediaSource={vi.fn()}
        onChangeRank={vi.fn()}
        t={t}
      />,
    );
    expect(view.container.querySelector('[data-craft-stale="true"]')).toBeNull();
    const img = await screen.findByRole('img');
    expect(img.getAttribute('src')).toBe(`data:image/png;base64,${PNG_1X1_BASE64}`);
  });
});

describe('MaterialMediaEvidenceSection global & project transcriptMappingData consumption', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  function makeSubtitleMaterial(scope: 'global' | 'project') {
    return {
      materialId: 'mat-abcdef012345',
      scope,
      projectId: scope === 'project' ? 'proj-01' : null,
      kind: 'prose',
      name: 'Episode 01 Subtitles',
      format: 'srt' as const,
      provenance: {
        originKind: 'external' as const,
        sourcePath: 'subs/ep01.srt',
        medium: 'subtitle' as const,
        tier: 'reference' as const,
        importedAt: '2026-11-26T00:00:00.000Z',
      },
      quality: {
        charCount: 120,
        chapterCount: 1,
        parseNotes: [],
        transcriptEvidence: {
          transcriptRevisionId: SHA_A,
          sourceByteHash: SHA_B,
          transcriptHash: SHA_C,
          rawArtifact: '.derived/.media/mat-abcdef012345/transcript.json',
          mappingArtifact: '.derived/.media/mat-abcdef012345/mapping.json',
          derivedHash: SHA_B,
        },
      },
      chapters: [],
      chunkSpans: [],
      contentHash: SHA_B,
      status: 'ready' as const,
    };
  }

  it('consumes main-provided transcriptMappingData for global subtitle materials without disk read or false unanchored downgrade', async () => {
    const readFileMock = vi.fn().mockResolvedValue(null);
    (window as unknown as { closureDesktop: Record<string, unknown> }).closureDesktop = {
      fs: { readFile: readFileMock },
    };
    useAppStore.setState({ resolvedLocale: 'zh-CN', currentProject: null } as never);
    const t = (k: string, v?: Record<string, string | number>) => translate('zh-CN', k, v);

    const exactMappingData = {
      revisionId: SHA_C,
      transcriptRevisionId: SHA_A,
      derivedHash: SHA_B,
      recipe: 'closure-subtitle-mapping-v1',
      calibrated: true,
      cueIds: ['cue-1', 'cue-2'],
      mappings: [
        { charStart: 0, charEnd: 40, status: 'exact', cueIds: ['cue-1'], scope: 'span' },
        { charStart: 40, charEnd: 120, status: 'exact', cueIds: ['cue-2'], scope: 'span' },
      ],
    };

    const { container, rerender } = render(
      <MaterialMediaEvidenceSection
        detail={{
          material: makeSubtitleMaterial('global'),
          derivedAbsPath: 'C:/Users/Test/.closure/materials/.derived/ep01.md',
          sourceAbsPath: 'C:/Users/Test/.closure/materials/ep01.srt',
          transcriptMappingData: exactMappingData,
        }}
        onRevealSource={vi.fn()}
        onOpenDerived={vi.fn()}
        onReingest={vi.fn()}
        t={t}
      />,
    );

    expect(container.querySelector('[data-materials-anchor-status]')).toHaveAttribute(
      'data-materials-anchor-status',
      'exact',
    );
    expect(readFileMock).not.toHaveBeenCalled();

    // Uncalibrated transcript degrades exact -> approximate cleanly
    rerender(
      <MaterialMediaEvidenceSection
        detail={{
          material: makeSubtitleMaterial('global'),
          derivedAbsPath: 'C:/Users/Test/.closure/materials/.derived/ep01.md',
          sourceAbsPath: 'C:/Users/Test/.closure/materials/ep01.srt',
          transcriptMappingData: { ...exactMappingData, calibrated: false },
        }}
        onRevealSource={vi.fn()}
        onOpenDerived={vi.fn()}
        onReingest={vi.fn()}
        t={t}
      />,
    );
    expect(container.querySelector('[data-materials-anchor-status]')).toHaveAttribute(
      'data-materials-anchor-status',
      'approximate',
    );

    // Missing calibrated (with valid cueIds) conservatively downgrades exact -> approximate (never defaults to exact)
    const { calibrated: _omitCalibrated, ...withoutCalibrated } = exactMappingData;
    rerender(
      <MaterialMediaEvidenceSection
        detail={{
          material: makeSubtitleMaterial('global'),
          derivedAbsPath: 'C:/Users/Test/.closure/materials/.derived/ep01.md',
          sourceAbsPath: 'C:/Users/Test/.closure/materials/ep01.srt',
          transcriptMappingData: withoutCalibrated,
        }}
        onRevealSource={vi.fn()}
        onOpenDerived={vi.fn()}
        onReingest={vi.fn()}
        t={t}
      />,
    );
    expect(container.querySelector('[data-materials-anchor-status]')).toHaveAttribute(
      'data-materials-anchor-status',
      'approximate',
    );

    // Missing cueIds (unverified raw transcript) conservatively returns unanchored (never exact)
    const { cueIds: _omitCueIds, ...withoutCueIds } = exactMappingData;
    rerender(
      <MaterialMediaEvidenceSection
        detail={{
          material: makeSubtitleMaterial('global'),
          derivedAbsPath: 'C:/Users/Test/.closure/materials/.derived/ep01.md',
          sourceAbsPath: 'C:/Users/Test/.closure/materials/ep01.srt',
          transcriptMappingData: withoutCueIds,
        }}
        onRevealSource={vi.fn()}
        onOpenDerived={vi.fn()}
        onReingest={vi.fn()}
        t={t}
      />,
    );
    expect(container.querySelector('[data-materials-anchor-status]')).toHaveAttribute(
      'data-materials-anchor-status',
      'unanchored',
    );

    // Missing/corrupt null transcriptMappingData on global material stays unanchored
    rerender(
      <MaterialMediaEvidenceSection
        detail={{
          material: makeSubtitleMaterial('global'),
          derivedAbsPath: 'C:/Users/Test/.closure/materials/.derived/ep01.md',
          sourceAbsPath: 'C:/Users/Test/.closure/materials/ep01.srt',
          transcriptMappingData: null,
        }}
        onRevealSource={vi.fn()}
        onOpenDerived={vi.fn()}
        onReingest={vi.fn()}
        t={t}
      />,
    );
    expect(container.querySelector('[data-materials-anchor-status]')).toHaveAttribute(
      'data-materials-anchor-status',
      'unanchored',
    );
  });

  it('treats explicit transcriptMappingData: null on project scope as authoritative invalid without redundant disk read', async () => {
    const readFileMock = vi.fn().mockResolvedValue('{}');
    (window as unknown as { closureDesktop: Record<string, unknown> }).closureDesktop = {
      fs: { readFile: readFileMock },
    };
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      currentProject: { path: 'C:/Projects/TestNovel', name: 'TestNovel', projectId: 'proj-01' },
    } as never);
    const t = (k: string, v?: Record<string, string | number>) => translate('zh-CN', k, v);

    const { container } = render(
      <MaterialMediaEvidenceSection
        detail={{
          material: makeSubtitleMaterial('project'),
          derivedAbsPath: 'C:/Projects/TestNovel/materials/.derived/ep01.md',
          sourceAbsPath: 'C:/Projects/TestNovel/materials/ep01.srt',
          transcriptMappingData: null,
        }}
        onRevealSource={vi.fn()}
        onOpenDerived={vi.fn()}
        onReingest={vi.fn()}
        t={t}
      />,
    );

    await act(async () => {
      await Promise.resolve();
    });
    expect(container.querySelector('[data-materials-anchor-status]')).toHaveAttribute(
      'data-materials-anchor-status',
      'unanchored',
    );
    expect(readFileMock).not.toHaveBeenCalled();
  });

  it('retains project-scope disk fallback when transcriptMappingData is absent', async () => {
    const mappingJson = JSON.stringify({
      revisionId: SHA_C,
      transcriptRevisionId: SHA_A,
      derivedHash: SHA_B,
      recipe: 'closure-subtitle-mapping-v1',
      mappings: [{ charStart: 0, charEnd: 120, status: 'exact', cueIds: ['cue-1'], scope: 'span' }],
    });
    const transcriptJson = JSON.stringify({
      revisionId: SHA_A,
      sourceByteHash: SHA_B,
      transcriptHash: SHA_C,
      format: 'srt',
      sourceKind: 'explicit',
      trackId: null,
      language: 'zh-CN',
      offsetMs: 0,
      calibrated: true,
      recipe: 'closure-subtitle-cues-v1',
      cues: [{ cueId: 'cue-1', startMs: 0, endMs: 5000, text: 'hello' }],
      notes: [],
    });
    const readFileMock = vi
      .fn()
      .mockImplementation(async (absPath: string) =>
        absPath.endsWith('mapping.json') ? mappingJson : transcriptJson,
      );
    (window as unknown as { closureDesktop: Record<string, unknown> }).closureDesktop = {
      fs: { readFile: readFileMock },
    };
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      currentProject: { path: 'C:/Projects/TestNovel', name: 'TestNovel', projectId: 'proj-01' },
    } as never);
    const t = (k: string, v?: Record<string, string | number>) => translate('zh-CN', k, v);

    const { container } = render(
      <MaterialMediaEvidenceSection
        detail={{
          material: makeSubtitleMaterial('project'),
          derivedAbsPath: 'C:/Projects/TestNovel/materials/.derived/ep01.md',
          sourceAbsPath: 'C:/Projects/TestNovel/materials/ep01.srt',
        }}
        onRevealSource={vi.fn()}
        onOpenDerived={vi.fn()}
        onReingest={vi.fn()}
        t={t}
      />,
    );

    await waitFor(() => {
      expect(container.querySelector('[data-materials-anchor-status]')).toHaveAttribute(
        'data-materials-anchor-status',
        'exact',
      );
    });
    expect(readFileMock).toHaveBeenCalledTimes(2);
  });
});
