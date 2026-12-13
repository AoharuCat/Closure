import { render } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockUseEditor = vi.fn();

vi.mock('@tiptap/react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tiptap/react')>();
  return {
    ...actual,
    useEditor: (...args: unknown[]) => mockUseEditor(...args),
    EditorContent: () => <div data-testid="mock-editor-content" />,
  };
});

import { TiptapEditor } from '../src/features/editor/TiptapEditor';

describe('TiptapEditor null-editor first-frame mount (M-P0-10)', () => {
  beforeEach(() => {
    mockUseEditor.mockReset();
  });

  it('does not throw when useEditor returns null on initial mount and syncs editable once ready', () => {
    mockUseEditor.mockReturnValue(null);

    const onChange = vi.fn();
    const { container, rerender } = render(
      <TiptapEditor content="# Chapter 1" onChange={onChange} editable={false} format="markdown" />,
    );

    expect(container.firstChild).toBeNull();

    const setEditable = vi.fn();
    const setOptions = vi.fn();
    const setContent = vi.fn();
    const fakeEditor = {
      isEditable: true,
      isFocused: false,
      setEditable,
      setOptions,
      isActive: () => false,
      chain: () => ({
        focus: () => ({
          toggleHeading: () => ({ run: () => true }),
          toggleBold: () => ({ run: () => true }),
          toggleItalic: () => ({ run: () => true }),
          toggleStrike: () => ({ run: () => true }),
          toggleCodeBlock: () => ({ run: () => true }),
          toggleBlockquote: () => ({ run: () => true }),
          toggleBulletList: () => ({ run: () => true }),
          toggleOrderedList: () => ({ run: () => true }),
          selectAll: () => ({ run: () => true }),
          run: () => true,
        }),
      }),
      commands: {
        setContent,
        setTextSelection: vi.fn(),
      },
      state: {
        selection: { from: 1, to: 1, empty: true },
        doc: {
          content: { size: 2 },
          textContent: '',
          textBetween: () => '',
        },
        tr: { insertText: vi.fn(), docChanged: false },
      },
      view: { dispatch: vi.fn() },
    };

    mockUseEditor.mockReturnValue(fakeEditor);

    rerender(
      <TiptapEditor content="# Chapter 1" onChange={onChange} editable={false} format="markdown" />,
    );

    expect(setEditable).toHaveBeenCalledTimes(1);
    expect(setEditable).toHaveBeenCalledWith(false);
  });

  it('guards destroyed editor across effects, content sync, reveal, and deferred unmount flush (React 19 Activity reconnect)', () => {
    const onChange = vi.fn();
    const onRevealHandled = vi.fn();

    const destroyedEditor = {
      isDestroyed: true,
      isEditable: true,
      isFocused: false,
      get commands() {
        throw new TypeError("Cannot read properties of null (reading 'commands')");
      },
      chain() {
        throw new TypeError("Cannot read properties of null (reading 'chain')");
      },
      get state() {
        throw new TypeError("Cannot read properties of null (reading 'state')");
      },
      get view() {
        throw new TypeError("Cannot read properties of null (reading 'view')");
      },
      getHTML() {
        throw new TypeError("Cannot read properties of null (reading 'getHTML')");
      },
      setEditable() {
        throw new TypeError('setEditable called on destroyed editor');
      },
      setOptions() {
        throw new TypeError('setOptions called on destroyed editor');
      },
      isActive() {
        throw new TypeError('isActive called on destroyed editor');
      },
    };

    mockUseEditor.mockReturnValue(destroyedEditor);

    const { container, rerender, unmount } = render(
      <TiptapEditor
        content="# Chapter 1"
        onChange={onChange}
        editable={false}
        format="markdown"
        reveal={{ line: 1 }}
        onRevealHandled={onRevealHandled}
      />,
    );

    expect(container.firstChild).toBeNull();
    expect(onRevealHandled).not.toHaveBeenCalled();

    // Trigger content sync + editable effects while editor is still destroyed (both readonly & editable branches)
    expect(() => {
      rerender(
        <TiptapEditor
          content="# Chapter 2"
          onChange={onChange}
          editable={false}
          format="markdown"
          reveal={{ line: 2 }}
          onRevealHandled={onRevealHandled}
        />,
      );
      rerender(
        <TiptapEditor
          content="# Chapter 3"
          onChange={onChange}
          editable={true}
          format="markdown"
          reveal={{ line: 3 }}
          onRevealHandled={onRevealHandled}
        />,
      );
    }).not.toThrow();
    expect(onRevealHandled).not.toHaveBeenCalled();

    // Once TipTap recreates a live editor instance, effects resume cleanly; also verify deferred flush skips if destroyed before unmount
    const setContent = vi.fn();
    const getHTML = vi.fn(() => '<p>live</p>');
    const liveEditor = {
      isDestroyed: false,
      isEditable: true,
      isFocused: false,
      setEditable: vi.fn(),
      setOptions: vi.fn(),
      isActive: () => false,
      getHTML,
      chain: () => ({
        focus: () => ({
          setTextSelection: () => ({
            scrollIntoView: () => ({ run: () => true }),
          }),
          run: () => true,
        }),
      }),
      commands: {
        setContent,
        setTextSelection: vi.fn(),
      },
      state: {
        selection: { from: 1, to: 1, empty: true },
        doc: {
          content: { size: 4 },
          textContent: 'abc',
          textBetween: () => '',
          descendants: () => {},
        },
        tr: { insertText: vi.fn(), docChanged: false },
      },
      view: { dispatch: vi.fn() },
    };

    mockUseEditor.mockReturnValue(liveEditor);

    expect(() => {
      rerender(
        <TiptapEditor
          content="# Chapter 4"
          onChange={onChange}
          editable={true}
          format="markdown"
          reveal={{ line: 1 }}
          onRevealHandled={onRevealHandled}
        />,
      );
    }).not.toThrow();

    expect(setContent).toHaveBeenCalled();
    expect(onRevealHandled).toHaveBeenCalledTimes(1);

    // Queue a debounced serialize via onUpdate, then mark editor destroyed before unmount flush
    const latestOptions = mockUseEditor.mock.calls.at(-1)?.[0] as
      | { onUpdate?: (args: { editor: typeof liveEditor }) => void }
      | undefined;
    latestOptions?.onUpdate?.({ editor: liveEditor });
    liveEditor.isDestroyed = true;

    expect(() => unmount()).not.toThrow();
    expect(getHTML).not.toHaveBeenCalled();
    expect(onChange).not.toHaveBeenCalled();
  });

  it('[#12 D3 #4] forced externalSyncVersion cancels pendingSerialize and compositionend applies deferred external sync', () => {
    vi.useFakeTimers();
    try {
      const onChange = vi.fn();
      const setContent = vi.fn();
      const getHTML = vi.fn(() => '<p>stale unsaved</p>');
      const liveEditor = {
        isDestroyed: false,
        isEditable: true,
        isFocused: true,
        setEditable: vi.fn(),
        setOptions: vi.fn(),
        isActive: () => false,
        getHTML,
        chain: () => ({ focus: () => ({ run: () => true }) }),
        commands: { setContent, setTextSelection: vi.fn() },
        state: {
          selection: { from: 1, to: 1, empty: true },
          doc: {
            content: { size: 4 },
            textContent: 'abc',
            textBetween: () => '',
            descendants: () => {},
          },
          tr: { insertText: vi.fn(), docChanged: false },
        },
        view: { dispatch: vi.fn() },
      };
      mockUseEditor.mockReturnValue(liveEditor);

      const { rerender, unmount } = render(
        <TiptapEditor
          content="initial"
          onChange={onChange}
          editable
          format="markdown"
          externalSyncVersion={0}
        />,
      );
      const opts = mockUseEditor.mock.calls.at(-1)?.[0] as {
        onUpdate?: (args: { editor: typeof liveEditor }) => void;
        editorProps?: {
          handleDOMEvents?: { compositionstart?: () => boolean; compositionend?: () => boolean };
        };
      };
      setContent.mockClear();

      // Queue a pending debounce serialize, then receive a forced external reload
      opts.onUpdate?.({ editor: liveEditor });
      rerender(
        <TiptapEditor
          content="reloaded from disk"
          onChange={onChange}
          editable
          format="markdown"
          externalSyncVersion={1}
        />,
      );
      expect(setContent).toHaveBeenCalledTimes(1);
      expect(String(setContent.mock.calls[0]?.[0])).toContain('reloaded from disk');
      vi.advanceTimersByTime(300);
      expect(onChange).not.toHaveBeenCalled();

      // Now enter IME composition, receive external content update, and finish IME composition
      setContent.mockClear();
      opts.editorProps?.handleDOMEvents?.compositionstart?.();
      rerender(
        <TiptapEditor
          content="after ime reload"
          onChange={onChange}
          editable
          format="markdown"
          externalSyncVersion={2}
        />,
      );
      expect(setContent).not.toHaveBeenCalled();

      opts.editorProps?.handleDOMEvents?.compositionend?.();
      expect(setContent).toHaveBeenCalledTimes(1);
      expect(String(setContent.mock.calls[0]?.[0])).toContain('after ime reload');

      unmount();
      expect(onChange).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});
