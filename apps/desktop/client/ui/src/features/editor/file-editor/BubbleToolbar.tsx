import { useEffect, useRef, useState } from 'react';
import { BubbleMenu } from '@tiptap/react/menus';
import type { Editor } from '@tiptap/react';
import { FluentIcon, type FluentIconName } from '../../../shared/components/fluent';
import { SpringCollapse } from '../../../shared/components/motion';
import { useAppStore } from '../../../shared/store/appStore';
import { useI18n } from '../../../shared/i18n/useI18n';
import type { SelectionInfo } from '../../../shared/types/editorSelection';
import type { InlineAiMode } from '../inlineAiEdit';
import '../inlineAiPreview.css';

interface FormatToolbarItem {
  id: 'bold' | 'italic' | 'strike' | 'code';
  icon: FluentIconName;
  active: string;
  labelKey: string;
  run: (editor: Editor) => void;
}

const FORMAT_ITEMS: readonly FormatToolbarItem[] = [
  {
    id: 'bold',
    icon: 'bold',
    active: 'bold',
    labelKey: 'editor.bold',
    run: (editor) => {
      editor.chain().focus().toggleBold().run();
    },
  },
  {
    id: 'italic',
    icon: 'italic',
    active: 'italic',
    labelKey: 'editor.italic',
    run: (editor) => {
      editor.chain().focus().toggleItalic().run();
    },
  },
  {
    id: 'strike',
    icon: 'strike',
    active: 'strike',
    labelKey: 'editor.strikethrough',
    run: (editor) => {
      editor.chain().focus().toggleStrike().run();
    },
  },
  {
    id: 'code',
    icon: 'code',
    active: 'code',
    labelKey: 'editor.codeBlock',
    run: (editor) => {
      editor.chain().focus().toggleCode().run();
    },
  },
];

export interface BubbleToolbarProps {
  editor: Editor;
  onInlineAi?: (action: InlineAiMode, selection: SelectionInfo, customInstruction?: string) => void;
  aiBusy?: boolean;
}

function captureEditorSelection(editor: Editor): SelectionInfo | null {
  const { from, to, empty } = editor.state.selection;
  if (empty || from >= to) return null;
  const text = editor.state.doc.textBetween(from, to, '\n\n');
  if (!text.trim()) return null;
  return { text, from, to };
}

export function BubbleToolbar({ editor, onInlineAi, aiBusy = false }: BubbleToolbarProps) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const { t } = useI18n(resolvedLocale);
  const [customOpen, setCustomOpen] = useState(false);
  const [customInstruction, setCustomInstruction] = useState('');
  const customOpenRef = useRef(false);
  const capturedSelectionRef = useRef<SelectionInfo | null>(null);
  const customInputRef = useRef<HTMLInputElement>(null);

  customOpenRef.current = customOpen;

  useEffect(() => {
    if (!customOpen) return;
    customInputRef.current?.focus();
  }, [customOpen]);

  const triggerAi = (mode: InlineAiMode, instruction?: string) => {
    if (!onInlineAi || aiBusy) return;
    const selection = captureEditorSelection(editor) ?? capturedSelectionRef.current;
    if (!selection) return;
    onInlineAi(mode, selection, instruction);
    if (mode === 'custom') {
      setCustomOpen(false);
      setCustomInstruction('');
    }
  };

  const handleOpenCustom = () => {
    const selection = captureEditorSelection(editor);
    if (selection) {
      capturedSelectionRef.current = selection;
    }
    setCustomOpen((prev) => !prev);
  };

  const handleSubmitCustom = () => {
    const trimmed = customInstruction.trim();
    if (!trimmed) return;
    triggerAi('custom', trimmed);
  };

  return (
    <BubbleMenu
      editor={editor}
      shouldShow={({ editor: currentEditor, state }) => {
        if (!currentEditor.isEditable) return false;
        if (customOpenRef.current && capturedSelectionRef.current !== null) return true;
        if (!state.selection.empty) {
          const sel = captureEditorSelection(currentEditor);
          if (sel) capturedSelectionRef.current = sel;
          return true;
        }
        return false;
      }}
    >
      <div className="bubble-toolbar-shell closure-bubble-toolbar" data-testid="bubble-toolbar">
        <div className="bubble-toolbar-row">
          {FORMAT_ITEMS.map((item) => (
            <button
              key={item.id}
              type="button"
              className={`bubble-toolbar-btn${editor.isActive(item.active) ? ' is-active' : ''}`}
              title={t(item.labelKey)}
              aria-label={t(item.labelKey)}
              onMouseDown={(e) => {
                e.preventDefault();
                item.run(editor);
              }}
            >
              <FluentIcon name={item.icon} />
            </button>
          ))}

          {onInlineAi && (
            <>
              <span className="bubble-toolbar-divider" aria-hidden="true" />
              <button
                type="button"
                className="bubble-toolbar-ai-btn"
                data-testid="bubble-ai-rewrite"
                disabled={aiBusy}
                onMouseDown={(e) => {
                  e.preventDefault();
                  triggerAi('rewrite');
                }}
              >
                {t('editor.aiRewrite')}
              </button>
              <button
                type="button"
                className="bubble-toolbar-ai-btn"
                data-testid="bubble-ai-expand"
                disabled={aiBusy}
                onMouseDown={(e) => {
                  e.preventDefault();
                  triggerAi('expand');
                }}
              >
                {t('editor.aiExpand')}
              </button>
              <button
                type="button"
                className="bubble-toolbar-ai-btn"
                data-testid="bubble-ai-polish"
                disabled={aiBusy}
                onMouseDown={(e) => {
                  e.preventDefault();
                  triggerAi('polish');
                }}
              >
                {t('editor.aiPolish')}
              </button>
              <button
                type="button"
                className={`bubble-toolbar-ai-btn${customOpen ? ' is-active' : ''}`}
                data-testid="bubble-ai-custom-toggle"
                aria-expanded={customOpen}
                disabled={aiBusy}
                onMouseDown={(e) => {
                  e.preventDefault();
                  handleOpenCustom();
                }}
              >
                {t('editor.aiCustom')}
              </button>
            </>
          )}
        </div>

        {onInlineAi && (
          <SpringCollapse open={customOpen}>
            <div className="bubble-toolbar-custom-row">
              <input
                ref={customInputRef}
                type="text"
                className="bubble-toolbar-custom-input"
                data-testid="bubble-ai-custom-input"
                placeholder={t('editor.aiCustomPlaceholder')}
                aria-label={t('editor.aiCustomPlaceholder')}
                value={customInstruction}
                onChange={(e) => setCustomInstruction(e.target.value)}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    handleSubmitCustom();
                  } else if (e.key === 'Escape') {
                    e.preventDefault();
                    setCustomOpen(false);
                    editor.commands.focus();
                  }
                }}
              />
              <button
                type="button"
                className="bubble-toolbar-ai-btn is-active"
                data-testid="bubble-ai-custom-submit"
                disabled={aiBusy || customInstruction.trim().length === 0}
                onMouseDown={(e) => {
                  e.preventDefault();
                  handleSubmitCustom();
                }}
              >
                {t('editor.aiCustomApply')}
              </button>
            </div>
          </SpringCollapse>
        )}
      </div>
    </BubbleMenu>
  );
}
