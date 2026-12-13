import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createRef, useRef, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Editor } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import {
  MotionProvider,
  GlidingTextareaOverlay,
  TYPING_OVERLAY_MAX_TEXT_LENGTH,
} from '../src/shared/components/motion';
import { Textarea } from '../src/shared/components/fluent';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import { VisualEffectsSection } from '../src/shared/components/settings/VisualEffectsSection';
import { useAppStore } from '../src/shared/store/appStore';
import { AgentMessageItem } from '../src/features/agent-panel/AgentMessageItem';
import { ComposerAttachmentChips } from '../src/features/agent-panel/composer/ComposerAttachmentChips';
import { extractPureTrailingTextAppend } from '../src/features/agent-panel/markdown';
import { __resetStreamChunkCounter } from '../src/features/agent-panel/useStreamChunks';
import { TiptapEditor } from '../src/features/editor/TiptapEditor';
import {
  createTiptapTypingRevealExtension,
  extractShortTypingInsertStep,
  TIPTAP_TYPING_REVEAL_LIFETIME_MS,
} from '../src/features/editor/TiptapTypingRevealExtension';
import type { AgentMessage } from '../src/shared/store/agentSlice';
import type { SessionAttachment } from '@closure/shared-contracts';

function mockTextareaGeometry(ta: HTMLTextAreaElement, width = 320, height = 80): void {
  Object.defineProperty(ta, 'clientWidth', { configurable: true, value: width });
  Object.defineProperty(ta, 'clientHeight', { configurable: true, value: height });
  Object.defineProperty(ta, 'offsetLeft', { configurable: true, value: 0 });
  Object.defineProperty(ta, 'offsetTop', { configurable: true, value: 0 });
  Object.defineProperty(ta, 'clientLeft', { configurable: true, value: 1 });
  Object.defineProperty(ta, 'clientTop', { configurable: true, value: 1 });
  ta.getBoundingClientRect = () =>
    ({
      left: 0,
      top: 0,
      right: width,
      bottom: height,
      width,
      height,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    }) as DOMRect;
}

function ControlledOverlayHarness({ initial = '' }: { initial?: string }) {
  const [val, setVal] = useState(initial);
  const taRef = useRef<HTMLTextAreaElement>(null);
  return (
    <MotionProvider>
      <div style={{ position: 'relative' }}>
        <textarea
          ref={taRef}
          aria-label="typing-harness"
          value={val}
          onChange={(e) => setVal(e.target.value)}
        />
        <GlidingTextareaOverlay textareaRef={taRef} value={val} />
      </div>
    </MotionProvider>
  );
}

beforeEach(() => {
  delete document.documentElement.dataset.motion;
  delete document.documentElement.dataset.typingReveal;
  delete document.documentElement.dataset.streamCaret;
  localStorage.removeItem('closure.typingRevealEffect');
  useAppStore.setState({
    resolvedLocale: 'zh-CN',
    animationEffects: true,
    typingRevealEffect: true,
    streamTextEffect: 'glow',
    streamCursorBlink: true,
  } as never);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  __resetStreamChunkCounter();
  delete document.documentElement.dataset.motion;
  delete document.documentElement.dataset.typingReveal;
  delete document.documentElement.dataset.streamCaret;
});

describe('Wave 17 · AI 流式真正 L→R 渐显与零每帧 DOM 重建', () => {
  it('extractPureTrailingTextAppend 精准识别段落/粗体/代码块纯文本追加并拒绝结构变化', () => {
    expect(extractPureTrailingTextAppend('<p>你好</p>\n', '<p>你好世界</p>\n')).toBe('世界');
    expect(extractPureTrailingTextAppend('<p>foo</p>\n', '<p>fooo</p>\n')).toBe('o');
    expect(
      extractPureTrailingTextAppend(
        '<p><strong>Clo</strong></p>\n',
        '<p><strong>Closure</strong></p>\n',
      ),
    ).toBe('sure');
    expect(
      extractPureTrailingTextAppend(
        '<pre><code>const a\n</code></pre>\n',
        '<pre><code>const ab\n</code></pre>\n',
      ),
    ).toBe('b');
    // Tag boundary, HTML tag insertion, entity, or newline must fall back to structural rebuild.
    expect(
      extractPureTrailingTextAppend(
        '<p><strong>Clo</strong></p>\n',
        '<p><strong>Clo</strong> 续</p>\n',
      ),
    ).toBeNull();
    expect(extractPureTrailingTextAppend('<p>foo *</p>\n', '<p>foo <em>bar</em></p>\n')).toBeNull();
    expect(extractPureTrailingTextAppend('<p>a</p>\n', '<p>a &amp; b</p>\n')).toBeNull();
  });

  it('活跃块普通文本流式增长原位 append .closure-stream-reveal，不销毁重建 <p> 与已有片段', () => {
    let queue: FrameRequestCallback[] = [];
    const origRaf = window.requestAnimationFrame;
    const origCancel = window.cancelAnimationFrame;
    window.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      queue.push(cb);
      return queue.length;
    }) as typeof window.requestAnimationFrame;
    window.cancelAnimationFrame = (() => {}) as typeof window.cancelAnimationFrame;

    const fireFrames = (time: number) => {
      const frames = queue;
      queue = [];
      for (const cb of frames) cb(time);
    };

    try {
      const mk = (content: string): AgentMessage =>
        ({
          id: 'stream-1',
          role: 'assistant',
          content,
          streaming: true,
          createdAt: 1700000000,
        }) as AgentMessage;

      const { container, rerender } = render(
        <MotionProvider>
          <AgentMessageItem message={mk('开头已到达。')} isLatest />
        </MotionProvider>,
      );

      const active = container.querySelector('.agent-msg-md-active') as HTMLElement;
      expect(active).not.toBeNull();
      const originalP = active.querySelector('p');
      expect(originalP).not.toBeNull();

      rerender(
        <MotionProvider>
          <AgentMessageItem message={mk('开头已到达。第一波渐显文字')} isLatest />
        </MotionProvider>,
      );
      act(() => fireFrames(100));
      act(() => fireFrames(140));

      expect(active.querySelector('p')).toBe(originalP);
      const firstFresh = active.querySelector('.stream-chunk.closure-stream-reveal.is-fresh');
      expect(firstFresh).not.toBeNull();

      rerender(
        <MotionProvider>
          <AgentMessageItem message={mk('开头已到达。第一波渐显文字第二波继续生长')} isLatest />
        </MotionProvider>,
      );
      act(() => fireFrames(200));
      act(() => fireFrames(260));

      // Exact same <p> and exact same first fresh span node — zero innerHTML destruction!
      expect(active.querySelector('p')).toBe(originalP);
      expect(active.querySelector('.stream-chunk.closure-stream-reveal.is-fresh')).toBe(firstFresh);
      expect(
        active.querySelectorAll('.stream-chunk.closure-stream-reveal.is-fresh').length,
      ).toBeGreaterThanOrEqual(2);
    } finally {
      window.requestAnimationFrame = origRaf;
      window.cancelAnimationFrame = origCancel;
    }
  });

  it('stardust 特效下渲染独立未裁切 .closure-stream-spark 且不污染 textContent', () => {
    useAppStore.setState({ streamTextEffect: 'stardust' } as never);
    let queue: FrameRequestCallback[] = [];
    const origRaf = window.requestAnimationFrame;
    const origCancel = window.cancelAnimationFrame;
    window.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      queue.push(cb);
      return queue.length;
    }) as typeof window.requestAnimationFrame;
    window.cancelAnimationFrame = (() => {}) as typeof window.cancelAnimationFrame;

    try {
      const mk = (content: string): AgentMessage =>
        ({
          id: 'star-1',
          role: 'assistant',
          content,
          streaming: true,
          createdAt: 1700000000,
        }) as AgentMessage;
      const { container, rerender } = render(
        <MotionProvider>
          <AgentMessageItem message={mk('星尘起点')} isLatest />
        </MotionProvider>,
      );
      rerender(
        <MotionProvider>
          <AgentMessageItem message={mk('星尘起点与闪烁文字')} isLatest />
        </MotionProvider>,
      );
      act(() => {
        const fs = queue;
        queue = [];
        fs.forEach((cb) => cb(100));
      });
      act(() => {
        const fs = queue;
        queue = [];
        fs.forEach((cb) => cb(160));
      });

      const active = container.querySelector('.agent-msg-md-active') as HTMLElement;
      expect(active.getAttribute('data-effect')).toBe('stardust');
      expect(active.querySelector('.closure-stream-spark')).not.toBeNull();
      expect('星尘起点与闪烁文字'.startsWith((active.textContent ?? '').trim())).toBe(true);
    } finally {
      window.requestAnimationFrame = origRaf;
      window.cancelAnimationFrame = origCancel;
    }
  });

  it('修复 shouldAnimate 500ms 硬截断缺陷：非流式最新助手消息超过 500ms 不中途突断', () => {
    let fakeNow = 10_000;
    const dateNowSpy = vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);
    try {
      const msg: AgentMessage = {
        id: 'tw-1',
        role: 'assistant',
        content:
          '这是一段超过三十个字符的非流式回复文本，应当持续稳定播完而不会在五百毫秒处突然硬截断。',
        createdAt: 1700000000,
      } as AgentMessage;

      const { container, rerender } = render(
        <MotionProvider>
          <AgentMessageItem message={msg} isLatest />
        </MotionProvider>,
      );
      expect(container.querySelector('.agent-typewriter-skip')).not.toBeNull();

      // Advance wall clock beyond the old 500ms cliff and trigger a re-render.
      fakeNow += 1200;
      rerender(
        <MotionProvider>
          <AgentMessageItem message={{ ...msg }} isLatest />
        </MotionProvider>,
      );
      // Still animating cleanly — NOT abruptly hard-cut at 500ms!
      expect(container.querySelector('.agent-typewriter-skip')).not.toBeNull();
    } finally {
      dateNowSpy.mockRestore();
    }
  });
});

describe('Wave 17 · SessionAttachment 芯片展示（输入框 + 用户气泡）', () => {
  it('ComposerAttachmentChips 与 AgentMessageItem 均正确渲染 session 引用芯片与移除回调', () => {
    const sessionAtt: SessionAttachment = {
      type: 'session',
      id: 'sess-prev-42',
      label: '第三章冲突讨论',
      messageCount: 12,
      updatedAt: 1700000100000,
    };
    const onRemove = vi.fn();

    const { container } = render(
      <ComposerAttachmentChips
        pendingAttachments={[sessionAtt]}
        attachmentUploadStates={{}}
        onRemoveAttachment={onRemove}
        onRemoveUpload={vi.fn()}
        t={(k) => k}
      />,
    );
    const chip = container.querySelector('[data-attachment-type="session"]') as HTMLElement;
    expect(chip).not.toBeNull();
    expect(chip.textContent).toContain('第三章冲突讨论');
    fireEvent.click(chip.querySelector('.agent-attachment-remove') as HTMLElement);
    expect(onRemove).toHaveBeenCalledWith('sess-prev-42');

    const userMsg: AgentMessage = {
      id: 'u-sess-1',
      role: 'user',
      content: '请接续上次讨论',
      references: [sessionAtt],
      createdAt: 1700000200,
    } as AgentMessage;
    const bubble = render(
      <MotionProvider>
        <AgentMessageItem message={userMsg} />
      </MotionProvider>,
    );
    const refChip = bubble.container.querySelector(
      '.agent-msg-references [data-attachment-type="session"]',
    );
    expect(refChip).not.toBeNull();
    expect(refChip?.textContent).toContain('第三章冲突讨论');
  });
});

describe('Wave 17 · GlidingTextareaOverlay 与 Fluent Textarea 底座（5 条红线）', () => {
  it('聚焦打字生成 .closure-stream-reveal，中文 IME 组合切回原生、上屏播渐显，框选与 >1500 字降级原生', () => {
    const { container } = render(<ControlledOverlayHarness />);
    const ta = screen.getByLabelText('typing-harness') as HTMLTextAreaElement;
    mockTextareaGeometry(ta);

    // Unfocused: zero mirror overhead.
    expect(container.querySelector('[data-typing-overlay-mirror="active"]')).toBeNull();

    // Focus -> overlay active (empty mode preserves placeholder).
    fireEvent.focus(ta);
    expect(container.querySelector('[data-typing-overlay-mirror="active"]')).not.toBeNull();
    expect(ta.getAttribute('data-typing-overlay')).toBe('empty');

    // Type short text -> L->R reveal chunk created.
    ta.setSelectionRange(0, 0);
    fireEvent.change(ta, { target: { value: '你', selectionStart: 1, selectionEnd: 1 } });
    expect(ta.getAttribute('data-typing-overlay')).toBe('active');
    const freshChunks = container.querySelectorAll(
      '.closure-typing-mirror__fresh.closure-stream-reveal',
    );
    expect(freshChunks.length).toBeGreaterThanOrEqual(1);
    expect(freshChunks[freshChunks.length - 1]?.textContent).toBe('你');

    // Red line 1: Chinese IME compositionstart immediately restores native textarea & hides mirror.
    fireEvent.compositionStart(ta);
    expect(container.querySelector('[data-typing-overlay-mirror="active"]')).toBeNull();
    expect(ta.getAttribute('data-typing-overlay')).toBeNull();

    // IME compositionend commits "星辰" -> mirror restores and reveals committed phrase.
    fireEvent.change(ta, { target: { value: '你星辰', selectionStart: 3, selectionEnd: 3 } });
    fireEvent.compositionEnd(ta, { data: '星辰' });
    expect(container.querySelector('[data-typing-overlay-mirror="active"]')).not.toBeNull();
    const afterImeChunks = container.querySelectorAll(
      '.closure-typing-mirror__fresh.closure-stream-reveal',
    );
    expect(afterImeChunks[afterImeChunks.length - 1]?.textContent).toBe('星辰');

    // Red line 2: Non-collapsed selection hides mirror & restores native ::selection.
    ta.setSelectionRange(0, 2);
    fireEvent.select(ta);
    expect(container.querySelector('[data-typing-overlay-mirror="active"]')).toBeNull();
    expect(ta.getAttribute('data-typing-overlay')).toBeNull();

    // Collapse selection -> overlay resumes.
    ta.setSelectionRange(3, 3);
    fireEvent.mouseUp(ta);
    expect(container.querySelector('[data-typing-overlay-mirror="active"]')).not.toBeNull();

    // Red line 3: Large text (> 1500 chars) degrades completely to native textarea.
    const huge = '长'.repeat(TYPING_OVERLAY_MAX_TEXT_LENGTH + 10);
    fireEvent.change(ta, {
      target: { value: huge, selectionStart: huge.length, selectionEnd: huge.length },
    });
    expect(container.querySelector('[data-typing-overlay-mirror="active"]')).toBeNull();
    expect(ta.getAttribute('data-typing-overlay')).toBeNull();
  });

  it('Fluent Textarea 底座零外包 <div>、透传 ref，且支持 disableTypingReveal', () => {
    const ref = createRef<HTMLTextAreaElement>();
    const { container } = render(
      <MotionProvider>
        <div data-testid="direct-parent">
          <Textarea ref={ref} aria-label="fluent-ta" defaultValue="hello" />
        </div>
      </MotionProvider>,
    );
    const parent = screen.getByTestId('direct-parent');
    // Direct child MUST remain span.fui-Textarea (never wrapped in an extra <div>).
    expect(parent.firstElementChild?.classList.contains('fui-Textarea')).toBe(true);
    expect(ref.current).toBeInstanceOf(HTMLTextAreaElement);

    // Explicitly disabled Textarea never activates overlay even when focused with layout geometry.
    const disabledRef = createRef<HTMLTextAreaElement>();
    const res = render(
      <MotionProvider>
        <Textarea ref={disabledRef} aria-label="fluent-ta-off" disableTypingReveal />
      </MotionProvider>,
    );
    const taOff = disabledRef.current!;
    mockTextareaGeometry(taOff);
    fireEvent.focus(taOff);
    expect(res.container.querySelector('[data-typing-overlay-mirror="active"]')).toBeNull();
  });
});

describe('Wave 17 · typingRevealEffect 独立设置开关与动画总闸一票否决', () => {
  it('ClosureFluentProvider 同步 html[data-typing-reveal]，受 animationEffects 一票否决且在 VisualEffectsSection 可切换', async () => {
    const { container } = render(
      <ClosureFluentProvider>
        <VisualEffectsSection t={(k) => k} />
        <ControlledOverlayHarness />
      </ClosureFluentProvider>,
    );
    expect(document.documentElement.dataset.typingReveal).toBe('on');

    const ta = screen.getByLabelText('typing-harness') as HTMLTextAreaElement;
    mockTextareaGeometry(ta);
    fireEvent.focus(ta);
    expect(container.querySelector('[data-typing-overlay-mirror="active"]')).not.toBeNull();

    // Toggle independent typing reveal switch OFF.
    const typingSwitch = screen.getByRole('switch', { name: 'settings.typingRevealTitle' });
    fireEvent.click(typingSwitch);
    await act(async () => {
      await Promise.resolve();
    });
    expect(useAppStore.getState().typingRevealEffect).toBe(false);
    expect(document.documentElement.dataset.typingReveal).toBe('off');
    expect(container.querySelector('[data-typing-overlay-mirror="active"]')).toBeNull();

    // Toggle back ON, then verify global animationEffects=false vetoes typingRevealEffect.
    fireEvent.click(typingSwitch);
    await act(async () => {
      await Promise.resolve();
    });
    expect(document.documentElement.dataset.typingReveal).toBe('on');

    act(() => {
      useAppStore.getState().setAnimationEffects(false);
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(document.documentElement.dataset.motion).toBe('reduced');
    expect(document.documentElement.dataset.typingReveal).toBe('off');
    expect(screen.getByRole('switch', { name: 'settings.typingRevealTitle' })).toBeDisabled();
  });
});

describe('Wave 17 · L2 TiptapTypingRevealExtension 原生渐显生命周期', () => {
  it('extractShortTypingInsertStep 放行 1..12 字纯文本插入，拦截粘贴/撤销/大段/块切分', () => {
    const mkTr = (text: string, overrides: Record<string, unknown> = {}) => ({
      docChanged: true,
      steps: [
        {
          from: 1,
          to: 1,
          slice: {
            openStart: 0,
            openEnd: 0,
            content: { childCount: 1, firstChild: { isText: true, text } },
          },
        },
      ],
      mapping: { map: (p: number) => p },
      getMeta: (key: string) => overrides[key],
    });

    expect(extractShortTypingInsertStep(mkTr('明月'), 20)).toEqual({ from: 1, to: 3 });
    expect(extractShortTypingInsertStep(mkTr('这是一段超过十二个字符的长文本粘贴'), 40)).toBeNull();
    expect(extractShortTypingInsertStep(mkTr('明月', { paste: true }), 20)).toBeNull();
    expect(extractShortTypingInsertStep(mkTr('明月', { history$: {} }), 20)).toBeNull();
    expect(extractShortTypingInsertStep(mkTr('明月', { addToHistory: false }), 20)).toBeNull();
  });

  it('Tiptap 短输入挂临时 Decoration.Inline（.closure-stream-reveal），过期自动清理归零且不进文档，IME/粘贴/关闭开关零装饰', () => {
    vi.useFakeTimers();
    let composing = false;
    const host = document.createElement('div');
    document.body.appendChild(host);
    const editor = new Editor({
      element: host,
      extensions: [StarterKit, createTiptapTypingRevealExtension({ isComposing: () => composing })],
      content: '<p>旧正文</p>',
      editable: true,
    });

    try {
      // At rest: strictly zero decorations (Wave 8B redline).
      expect(host.querySelector('.closure-tiptap-reveal')).toBeNull();

      // Dispatch a 2-char user insert transaction -> temporary inline decoration appears.
      const endPos = editor.state.doc.content.size - 1;
      editor.view.dispatch(editor.state.tr.insertText('星光', endPos, endPos));

      const revealSpan = host.querySelector('.closure-tiptap-reveal.closure-stream-reveal');
      expect(revealSpan).not.toBeNull();
      expect(revealSpan?.textContent).toBe('星光');
      // Never pollutes document HTML / Markdown!
      expect(editor.getHTML()).toBe('<p>旧正文星光</p>');

      // Advance past lifetime -> decoration auto-prunes cleanly to zero!
      vi.advanceTimersByTime(TIPTAP_TYPING_REVEAL_LIFETIME_MS + 60);
      expect(host.querySelector('.closure-tiptap-reveal')).toBeNull();

      // Chinese IME composition -> zero inline decorations while composing.
      composing = true;
      const pos2 = editor.state.doc.content.size - 1;
      editor.view.dispatch(editor.state.tr.insertText('py', pos2, pos2));
      expect(host.querySelector('.closure-tiptap-reveal')).toBeNull();
      composing = false;

      // Paste transaction -> zero inline decorations.
      const pos3 = editor.state.doc.content.size - 1;
      editor.view.dispatch(editor.state.tr.insertText('粘贴', pos3, pos3).setMeta('paste', true));
      expect(host.querySelector('.closure-tiptap-reveal')).toBeNull();

      // Switch off data-typing-reveal -> zero inline decorations.
      document.documentElement.dataset.typingReveal = 'off';
      const pos4 = editor.state.doc.content.size - 1;
      editor.view.dispatch(editor.state.tr.insertText('静默', pos4, pos4));
      expect(host.querySelector('.closure-tiptap-reveal')).toBeNull();
    } finally {
      editor.destroy();
      host.remove();
    }

    // Smoke-verify TiptapEditor mounts cleanly with the extension & prose host.
    const { container } = render(
      <MotionProvider>
        <TiptapEditor content="<p>正文章节</p>" format="html" editable />
      </MotionProvider>,
    );
    expect(container.querySelector('.tiptap-prose-host')).not.toBeNull();
    expect(container.querySelector('.closure-tiptap-reveal')).toBeNull();
  });
});
