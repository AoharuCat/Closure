// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useRef } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import {
  SETTING_MD_LOCK_CLOSE_MARKER,
  SETTING_MD_LOCK_OPEN_MARKER,
  parseSettingMdLockedSegments,
} from '@closure/shared-contracts/renderer';
import { useAppStore } from '../src/shared/store/appStore';
import { WorkbenchQuickControls } from '../src/features/agent-panel/WorkbenchQuickControls';
import {
  MdSectionLockToolbar,
  useRichMarkdownMdLock,
} from '../src/features/editor/file-editor/MdSectionLockToolbar';
import {
  countMdLockedSegments,
  findContainingLockSegment,
  getLockedLineNumbers,
  isMarkdownLockableFile,
  toggleMdSectionLock,
} from '../src/features/editor/file-editor/mdSectionLock';
import {
  MaterialTranscribeControl,
  formatTranscribeErrorMessage,
  isTranscribableMediaMaterial,
} from '../src/features/materials/MaterialTranscribeControl';

const mockTranscribeMedia = vi.fn();
vi.mock('../src/shared/api/materials', async () => {
  const actual = await vi.importActual<typeof import('../src/shared/api/materials')>(
    '../src/shared/api/materials',
  );
  return {
    ...actual,
    transcribeMedia: (...args: unknown[]) => mockTranscribeMedia(...args),
  };
});

const tOr = (_key: string, fallback: string, vars?: Record<string, string | number>): string =>
  fallback.replace(/\{(\w+)\}/g, (_, k: string) => String(vars?.[k] ?? ''));

describe('Wave 5B T2 controls', () => {
  afterEach(() => {
    cleanup();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      agentParticipationGear: 'smart',
      agentCreationMode: false,
      activeSessionRunning: false,
      agentViewReadonly: false,
      draftPreset: null,
      currentProject: {
        path: 'C:/tmp/demo-project',
        name: 'Demo',
        projectId: 'proj-1',
      } as never,
    });
  });

  describe('WorkbenchQuickControls', () => {
    it('switches participation gear and launches PlotCouncil draft template', () => {
      const setGearSpy = vi.fn();
      const setCreationModeSpy = vi.fn();
      const presetDraftSpy = vi.fn();
      useAppStore.setState({
        setAgentParticipationGear: setGearSpy,
        setAgentCreationMode: setCreationModeSpy,
        presetDraft: presetDraftSpy,
      });

      render(<WorkbenchQuickControls />);

      expect(screen.getByTestId('workbench-gear-smart')).toHaveAttribute('aria-pressed', 'true');
      fireEvent.click(screen.getByTestId('workbench-gear-hands_off'));
      expect(setGearSpy).toHaveBeenCalledWith('hands_off');

      fireEvent.click(screen.getByTestId('workbench-gear-balanced'));
      expect(setGearSpy).toHaveBeenCalledWith('balanced');

      fireEvent.click(screen.getByTestId('workbench-gear-steer'));
      expect(setGearSpy).toHaveBeenCalledWith('steer');

      fireEvent.click(screen.getByTestId('workbench-quick-council-btn'));
      expect(setCreationModeSpy).toHaveBeenCalledWith(true);
      expect(presetDraftSpy).toHaveBeenCalledTimes(1);
      expect(String(presetDraftSpy.mock.calls[0]?.[0])).toContain('PlotCouncil');
    });
  });

  describe('mdSectionLock helpers and toolbar', () => {
    it('locks and unlocks markdown sections using canonical markers and computes locked lines', () => {
      expect(isMarkdownLockableFile('settings/world.md')).toBe(true);
      expect(isMarkdownLockableFile('notes.markdown')).toBe(true);
      expect(isMarkdownLockableFile('outline.yaml')).toBe(false);

      const source = '# 世界观\n核心法则不能改。\n后续可自由发挥。\n';
      expect(toggleMdSectionLock(source, 5, 5).action).toBe('noop');

      const start = source.indexOf('核心法则不能改。');
      const end = start + '核心法则不能改。'.length;
      const locked = toggleMdSectionLock(source, start, end);
      expect(locked.action).toBe('locked');
      expect(locked.nextContent).toContain(SETTING_MD_LOCK_OPEN_MARKER);
      expect(locked.nextContent).toContain(SETTING_MD_LOCK_CLOSE_MARKER);

      const parsed = parseSettingMdLockedSegments(locked.nextContent);
      expect(parsed.segments).toHaveLength(1);
      expect(countMdLockedSegments(locked.nextContent)).toBe(1);
      expect(Array.from(getLockedLineNumbers(locked.nextContent))).toEqual([2, 3, 4]);

      const insidePos = locked.nextContent.indexOf('核心法则不能改。') + 2;
      expect(findContainingLockSegment(locked.nextContent, insidePos, insidePos)).not.toBeNull();

      const unlocked = toggleMdSectionLock(locked.nextContent, insidePos, insidePos);
      expect(unlocked.action).toBe('unlocked');
      expect(unlocked.nextContent).toBe(source);
    });

    it('preserves CRLF line endings when locking and unlocking', () => {
      const crlf = '第一行\r\n锁定句\r\n第三行';
      const start = crlf.indexOf('锁定句');
      const end = start + '锁定句'.length;
      const locked = toggleMdSectionLock(crlf, start, end);
      expect(locked.action).toBe('locked');
      expect(locked.nextContent).toContain('\r\n');
      const inner = locked.nextContent.indexOf('锁定句');
      const unlocked = toggleMdSectionLock(locked.nextContent, inner, inner);
      expect(unlocked.action).toBe('unlocked');
      expect(unlocked.nextContent).toBe(crlf);
    });

    it('renders lock/unlock state in MdSectionLockToolbar', () => {
      const onToggle = vi.fn();
      const { rerender } = render(
        <MdSectionLockToolbar
          lockedCount={0}
          selectionInsideLock={false}
          onToggleLock={onToggle}
        />,
      );
      expect(screen.getByTestId('md-section-lock-toggle')).toHaveTextContent('锁定选区');
      fireEvent.click(screen.getByTestId('md-section-lock-toggle'));
      expect(onToggle).toHaveBeenCalledTimes(1);

      rerender(
        <MdSectionLockToolbar lockedCount={2} selectionInsideLock onToggleLock={onToggle} />,
      );
      expect(screen.getByTestId('md-section-lock-count')).toHaveTextContent('已锁定 2 段');
      expect(screen.getByTestId('md-section-lock-toggle')).toHaveTextContent('解除锁定');
    });

    it('tracks selectionchange in rich markdown lock hook and skips frontmatter', () => {
      const source =
        '---\ntitle: 重复词\n---\n\n<p>前段重复词</p>\n<!-- CLOSURE_LOCKED -->\n重复词\n<!-- /CLOSURE_LOCKED -->\n';
      const onApply = vi.fn();

      function Harness() {
        const containerRef = useRef<HTMLDivElement>(null);
        const contentRef = useRef(source);
        const lock = useRichMarkdownMdLock({
          fileName: 'chapter.md',
          isReadOnly: false,
          content: source,
          contentRef,
          containerRef,
          onApplyContent: onApply,
        });
        return (
          <div ref={containerRef}>
            <MdSectionLockToolbar
              lockedCount={lock.lockedSegmentCount}
              selectionInsideLock={lock.selectionInsideLock}
              onToggleLock={lock.handleToggleLock}
            />
            <div className="ProseMirror">
              <p id="p-before">前段重复词</p>
              <p id="p-locked">重复词</p>
            </div>
          </div>
        );
      }

      render(<Harness />);
      expect(screen.getByTestId('md-section-lock-toggle')).toHaveAttribute(
        'data-lock-mode',
        'lock',
      );

      const lockedNode = document.getElementById('p-locked')!.firstChild!;
      const range = document.createRange();
      range.setStart(lockedNode, 0);
      range.setEnd(lockedNode, 3);
      const sel = window.getSelection()!;
      sel.removeAllRanges();
      sel.addRange(range);

      act(() => {
        document.dispatchEvent(new Event('selectionchange'));
      });
      expect(screen.getByTestId('md-section-lock-toggle')).toHaveAttribute(
        'data-lock-mode',
        'unlock',
      );
      sel.removeAllRanges();
    });
  });

  describe('MaterialTranscribeControl', () => {
    it('detects audio/video formats and ignores plain documents', () => {
      for (const name of [
        'voice.mp3',
        'track.wav',
        'clip.m4a',
        'lossless.flac',
        'note.ogg',
        'scene.mp4',
        'demo.webm',
        'raw.mkv',
        'shot.mov',
      ]) {
        expect(isTranscribableMediaMaterial({ name, format: 'txt', medium: 'other' })).toBe(true);
      }
      expect(
        isTranscribableMediaMaterial({ name: 'book.pdf', format: 'pdf', medium: 'novel_text' }),
      ).toBe(false);
      expect(
        isTranscribableMediaMaterial({ name: 'notes.md', format: 'md', medium: 'other' }),
      ).toBe(false);
    });

    it('shows transcript summary after successful transcribeMedia call', async () => {
      mockTranscribeMedia.mockResolvedValueOnce({
        ok: true,
        materialId: 'mat-audio-1',
        modeUsed: 'local',
        providerLabel: 'Whisper Local',
        srtRelativePath: 'materials/transcripts/mat-audio-1.srt',
        cueCount: 3,
        cues: [],
        plainText: '这是一段清晰的语音转文字示例结果。',
        truncated: false,
        rangeTranscribed: { startMs: 0 },
        limitations: [],
      });
      const onTranscribed = vi.fn();
      const onNotify = vi.fn();

      render(
        <MaterialTranscribeControl
          materialId="mat-audio-1"
          projectPath="C:/tmp/demo-project"
          onTranscribed={onTranscribed}
          onNotify={onNotify}
          tOr={tOr}
        />,
      );

      fireEvent.click(screen.getByTestId('materials-transcribe-btn'));
      await waitFor(() =>
        expect(screen.getByTestId('materials-transcribe-result')).toBeInTheDocument(),
      );
      expect(mockTranscribeMedia).toHaveBeenCalledWith({
        projectPath: 'C:/tmp/demo-project',
        materialId: 'mat-audio-1',
        mode: 'auto',
      });
      expect(screen.getByTestId('materials-transcribe-result')).toHaveTextContent('3 条字幕');
      expect(screen.getByTestId('materials-transcribe-result')).toHaveTextContent('Whisper Local');
      expect(onTranscribed).toHaveBeenCalledTimes(1);
      expect(onNotify).toHaveBeenCalledWith(expect.stringContaining('3 条字幕'), 'success');
    });

    it('shows plain-language guidance when Whisper environment is missing', async () => {
      mockTranscribeMedia.mockRejectedValueOnce(new Error('ENOENT: whisper binary not found'));
      render(
        <MaterialTranscribeControl
          materialId="mat-audio-2"
          projectPath="C:/tmp/demo-project"
          tOr={tOr}
        />,
      );

      fireEvent.click(screen.getByTestId('materials-transcribe-btn'));
      await waitFor(() =>
        expect(screen.getByTestId('materials-transcribe-error')).toBeInTheDocument(),
      );
      expect(screen.getByTestId('materials-transcribe-error')).toHaveTextContent(
        '本机尚未配置 Whisper 语音转写环境',
      );
      expect(formatTranscribeErrorMessage(new Error('network timeout'), tOr)).toContain(
        'network timeout',
      );
    });

    it('clears previous result and error when materialId changes', async () => {
      mockTranscribeMedia.mockResolvedValueOnce({
        ok: true,
        materialId: 'mat-1',
        modeUsed: 'local',
        providerLabel: 'Whisper Local',
        srtRelativePath: 'materials/transcripts/mat-1.srt',
        cueCount: 1,
        cues: [],
        plainText: '第一段材料的转写内容。',
        truncated: false,
        rangeTranscribed: { startMs: 0 },
        limitations: [],
      });

      const { rerender } = render(
        <MaterialTranscribeControl
          materialId="mat-1"
          projectPath="C:/tmp/demo-project"
          tOr={tOr}
        />,
      );

      fireEvent.click(screen.getByTestId('materials-transcribe-btn'));
      await waitFor(() =>
        expect(screen.getByTestId('materials-transcribe-result')).toHaveTextContent(
          '第一段材料的转写内容。',
        ),
      );

      rerender(
        <MaterialTranscribeControl
          materialId="mat-2"
          projectPath="C:/tmp/demo-project"
          tOr={tOr}
        />,
      );
      expect(screen.queryByTestId('materials-transcribe-result')).toBeNull();
      expect(screen.queryByTestId('materials-transcribe-error')).toBeNull();
    });
  });
});
