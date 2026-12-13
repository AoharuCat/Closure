import {
  useCallback,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
} from 'react';
import { formatPromptInline, formatTag, parsePrompt } from '@closure/novelai-core/prompt';
import { tagKey } from '@closure/novelai-core/duplicateTags';
import { Button, FluentIcon, Textarea, Tooltip } from '../../../../shared/components/fluent';
import type { ComposerPromptMode } from './visualStudioDraftStore';

export interface ParsedPromptTagBlock {
  readonly id: string;
  readonly tag: string;
  readonly weight: number;
  readonly brace_depth: number;
  readonly raw_segment: string;
  readonly syntax_issue: string;
  readonly segment_type: string;
  readonly category: string;
  readonly translation: string;
  readonly occurrenceKey: string;
}

function stableCreateIdFactory() {
  let seq = 0;
  return () => `tag-${++seq}`;
}

/** Parses a prompt string into structured blocks with stable per-occurrence keys for enable/disable tracking. */
export function parsePromptTagBlocks(value: string): ParsedPromptTagBlock[] {
  const raw = parsePrompt(value, stableCreateIdFactory()) as Array<{
    id: string;
    tag: string;
    weight?: number;
    brace_depth?: number;
    raw_segment?: string;
    syntax_issue?: string;
    segment_type?: string;
    category?: string;
    translation?: string;
  }>;
  const counts = new Map<string, number>();
  return raw.map((item) => {
    const keyBase = tagKey(item.tag) || item.tag.trim().toLowerCase();
    const occ = counts.get(keyBase) ?? 0;
    counts.set(keyBase, occ + 1);
    return {
      id: item.id,
      tag: item.tag,
      weight: typeof item.weight === 'number' && Number.isFinite(item.weight) ? item.weight : 1,
      brace_depth: typeof item.brace_depth === 'number' ? Math.trunc(item.brace_depth) : 0,
      raw_segment: item.raw_segment ?? '',
      syntax_issue: item.syntax_issue ?? '',
      segment_type: item.segment_type ?? 'tag',
      category: item.category ?? 'Unsorted',
      translation: item.translation ?? '',
      occurrenceKey: `${keyBase}#${occ}`,
    };
  });
}

/** Returns the effective prompt string with any disabled tag blocks omitted (for compilation & generation). */
export function buildActivePromptText(
  value: string,
  disabledTagKeys: readonly string[] = [],
): string {
  if (!disabledTagKeys.length || !value.trim()) return value;
  const disabledSet = new Set(disabledTagKeys);
  const blocks = parsePromptTagBlocks(value);
  const active = blocks.filter((b) => !disabledSet.has(b.occurrenceKey));
  if (active.length === blocks.length) return value;
  return formatPromptInline(active);
}

function formatWeightBadge(block: ParsedPromptTagBlock): string | null {
  if (Math.abs(block.weight - 1) >= 0.001) {
    return `${Number(block.weight.toFixed(2))}×`;
  }
  if (block.brace_depth > 0) {
    return `{+${block.brace_depth}}`;
  }
  if (block.brace_depth < 0) {
    return `[${block.brace_depth}]`;
  }
  return null;
}

export interface ImageStudioTagBlockEditorProps {
  value: string;
  onChange: (next: string) => void;
  mode: ComposerPromptMode;
  onModeChange: (mode: ComposerPromptMode) => void;
  disabledTagKeys: readonly string[];
  onDisabledTagKeysChange: (next: string[]) => void;
  placeholder?: string;
  disabled?: boolean;
  t: (key: string, vars?: Record<string, string | number>) => string;
}

/**
 * Fluent v9 dual-mode prompt editor (`[按块 | 按文本]`):
 * - Block mode parses comma/weight syntax via `@closure/novelai-core/prompt` (preserving whole natural-language sentences)
 * - Supports HTML5 drag-and-drop reordering, `Alt+←/→` keyboard reordering, weight `+`/`-`,
 *   double-click inline edit, disable/enable toggle, delete, and comma/Enter/paste tokenization.
 * - Text mode provides a spacious multi-line `<Textarea>` bidirectionally synced with Block mode.
 */
export function ImageStudioTagBlockEditor({
  value,
  onChange,
  mode,
  onModeChange,
  disabledTagKeys,
  onDisabledTagKeysChange,
  placeholder,
  disabled = false,
  t,
}: ImageStudioTagBlockEditorProps) {
  const [draftToken, setDraftToken] = useState('');
  const [editingIndex, setEditingIndex] = useState<number | null>(null);
  const [editingText, setEditingText] = useState('');
  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const [dropTarget, setDropTarget] = useState<{ index: number; side: 'before' | 'after' } | null>(
    null,
  );
  const inlineInputRef = useRef<HTMLInputElement>(null);

  const blocks = useMemo(() => parsePromptTagBlocks(value), [value]);
  const disabledSet = useMemo(() => new Set(disabledTagKeys), [disabledTagKeys]);

  const commitBlocks = useCallback(
    (nextBlocks: readonly ParsedPromptTagBlock[]) => {
      onChange(formatPromptInline([...nextBlocks]));
    },
    [onChange],
  );

  const appendRawTokens = useCallback(
    (rawText: string) => {
      const cleaned = rawText.trim();
      if (!cleaned) return;
      const incoming = parsePromptTagBlocks(cleaned);
      if (incoming.length === 0) return;
      commitBlocks([...blocks, ...incoming]);
    },
    [blocks, commitBlocks],
  );

  const handleReorder = useCallback(
    (fromIndex: number, toIndex: number) => {
      if (
        fromIndex === toIndex ||
        fromIndex < 0 ||
        toIndex < 0 ||
        fromIndex >= blocks.length ||
        toIndex >= blocks.length
      ) {
        return;
      }
      const next = [...blocks];
      const [moved] = next.splice(fromIndex, 1);
      if (!moved) return;
      next.splice(toIndex, 0, moved);
      commitBlocks(next);
    },
    [blocks, commitBlocks],
  );

  const handleRemove = useCallback(
    (index: number) => {
      const target = blocks[index];
      const next = blocks.filter((_, idx) => idx !== index);
      commitBlocks(next);
      if (target && disabledSet.has(target.occurrenceKey)) {
        onDisabledTagKeysChange(disabledTagKeys.filter((k) => k !== target.occurrenceKey));
      }
      if (editingIndex === index) {
        setEditingIndex(null);
      }
    },
    [blocks, commitBlocks, disabledSet, disabledTagKeys, onDisabledTagKeysChange, editingIndex],
  );

  const handleToggleDisable = useCallback(
    (occurrenceKey: string) => {
      if (disabledSet.has(occurrenceKey)) {
        onDisabledTagKeysChange(disabledTagKeys.filter((k) => k !== occurrenceKey));
      } else {
        onDisabledTagKeysChange([...disabledTagKeys, occurrenceKey]);
      }
    },
    [disabledSet, disabledTagKeys, onDisabledTagKeysChange],
  );

  const handleAdjustWeight = useCallback(
    (index: number, delta: 1 | -1, numericMode = false) => {
      const next = blocks.map((block, idx) => {
        if (idx !== index) return block;
        if (numericMode || Math.abs(block.weight - 1) >= 0.001) {
          const nextWeight = Math.max(
            0.1,
            Math.min(3.0, Number((block.weight + delta * 0.1).toFixed(2))),
          );
          const snapped = Math.abs(nextWeight - 1) < 0.01 ? 1 : nextWeight;
          return { ...block, weight: snapped, raw_segment: '', syntax_issue: '' };
        }
        const nextDepth = Math.max(-5, Math.min(5, block.brace_depth + delta));
        return { ...block, brace_depth: nextDepth, raw_segment: '', syntax_issue: '' };
      });
      commitBlocks(next);
    },
    [blocks, commitBlocks],
  );

  const handleStartEdit = (index: number) => {
    if (disabled) return;
    const target = blocks[index];
    if (!target) return;
    setEditingIndex(index);
    setEditingText(target.tag);
  };

  const handleCommitEdit = () => {
    if (editingIndex === null) return;
    const trimmed = editingText.trim();
    if (!trimmed) {
      handleRemove(editingIndex);
      setEditingIndex(null);
      return;
    }
    const next = blocks.map((block, idx) =>
      idx === editingIndex ? { ...block, tag: trimmed, raw_segment: '', syntax_issue: '' } : block,
    );
    commitBlocks(next);
    setEditingIndex(null);
  };

  const handleInlineInputKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Enter' || event.key === ',' || event.key === '，') {
      if (draftToken.trim()) {
        event.preventDefault();
        appendRawTokens(draftToken);
        setDraftToken('');
      } else if (event.key === ',' || event.key === '，') {
        event.preventDefault();
      }
      return;
    }
    if (event.key === 'Backspace' && draftToken === '' && blocks.length > 0) {
      event.preventDefault();
      handleRemove(blocks.length - 1);
    }
  };

  const handleInlinePaste = (event: ClipboardEvent<HTMLInputElement>) => {
    const pasted = event.clipboardData.getData('text');
    if (pasted && /[,，\n]/.test(pasted)) {
      event.preventDefault();
      appendRawTokens(draftToken ? `${draftToken}, ${pasted}` : pasted);
      setDraftToken('');
    }
  };

  const handleChipKeyDown = (index: number, event: KeyboardEvent<HTMLDivElement>) => {
    if (disabled || editingIndex === index) return;
    if (event.altKey && event.key === 'ArrowLeft') {
      event.preventDefault();
      handleReorder(index, index - 1);
    } else if (event.altKey && event.key === 'ArrowRight') {
      event.preventDefault();
      handleReorder(index, index + 1);
    } else if (event.key === 'Delete') {
      event.preventDefault();
      handleRemove(index);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      handleStartEdit(index);
    }
  };

  const handleDragStart = (index: number, event: DragEvent<HTMLDivElement>) => {
    if (disabled) return;
    setDragIndex(index);
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('text/plain', String(index));
  };

  const handleDragOver = (index: number, event: DragEvent<HTMLDivElement>) => {
    if (disabled || dragIndex === null) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
    const rect = event.currentTarget.getBoundingClientRect();
    const side: 'before' | 'after' =
      event.clientX < rect.left + rect.width / 2 ? 'before' : 'after';
    setDropTarget((prev) =>
      prev && prev.index === index && prev.side === side ? prev : { index, side },
    );
  };

  const handleDrop = (index: number, event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    const source = dragIndex ?? Number(event.dataTransfer.getData('text/plain'));
    const targetSide = dropTarget?.index === index ? dropTarget.side : 'before';
    setDragIndex(null);
    setDropTarget(null);
    if (!Number.isInteger(source) || source < 0 || source >= blocks.length) return;
    let destination = targetSide === 'after' ? index + 1 : index;
    if (source < destination) destination -= 1;
    handleReorder(source, Math.max(0, Math.min(blocks.length - 1, destination)));
  };

  const handleDragEnd = () => {
    setDragIndex(null);
    setDropTarget(null);
  };

  const activeCount = blocks.filter((b) => !disabledSet.has(b.occurrenceKey)).length;

  return (
    <div className="vs-tag-editor" data-testid="vs-tag-block-editor">
      <div className="vs-row-between vs-tag-editor__head">
        <div className="vs-row vs-compact-row">
          <strong className="vs-capsule-label">
            {t('imageStudio.workbench.detail.promptPositive')}
          </strong>
          <span className="vs-muted" data-testid="vs-tag-block-count">
            {t('imageStudio.workbench.tagEditor.tagCount', {
              active: activeCount,
              total: blocks.length,
            })}
          </span>
        </div>

        <div
          className="vs-segmented-control"
          role="group"
          aria-label={t('imageStudio.workbench.tagEditor.modeLabel')}
        >
          <Button
            size="small"
            appearance={mode === 'blocks' ? 'secondary' : 'subtle'}
            aria-pressed={mode === 'blocks'}
            data-testid="vs-prompt-mode-blocks"
            onClick={() => onModeChange('blocks')}
          >
            {t('imageStudio.workbench.tagEditor.modeBlocks')}
          </Button>
          <Button
            size="small"
            appearance={mode === 'text' ? 'secondary' : 'subtle'}
            aria-pressed={mode === 'text'}
            data-testid="vs-prompt-mode-text"
            onClick={() => onModeChange('text')}
          >
            {t('imageStudio.workbench.tagEditor.modeText')}
          </Button>
        </div>
      </div>

      {mode === 'blocks' ? (
        <div
          className="vs-tag-block-surface"
          data-testid="vs-tag-block-list"
          onClick={(event) => {
            if (event.target === event.currentTarget) {
              inlineInputRef.current?.focus();
            }
          }}
        >
          {blocks.map((block, index) => {
            const isDisabled = disabledSet.has(block.occurrenceKey);
            const weightBadge = formatWeightBadge(block);
            const isDropBefore = dropTarget?.index === index && dropTarget.side === 'before';
            const isDropAfter = dropTarget?.index === index && dropTarget.side === 'after';

            if (editingIndex === index) {
              return (
                <input
                  key={`${block.occurrenceKey}-edit`}
                  type="text"
                  autoFocus
                  className="vs-tag-inline-edit"
                  aria-label={t('imageStudio.workbench.tagEditor.editTagLabel')}
                  data-testid={`vs-tag-edit-input-${index}`}
                  value={editingText}
                  onChange={(e) => setEditingText(e.target.value)}
                  onBlur={handleCommitEdit}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      handleCommitEdit();
                    } else if (e.key === 'Escape') {
                      e.preventDefault();
                      setEditingIndex(null);
                    }
                  }}
                />
              );
            }

            return (
              <div
                key={`${block.occurrenceKey}-${index}`}
                role="listitem"
                tabIndex={disabled ? -1 : 0}
                draggable={!disabled}
                className={[
                  'vs-tag-chip',
                  isDisabled ? 'vs-tag-chip--disabled' : '',
                  weightBadge ? 'vs-tag-chip--weighted' : '',
                  dragIndex === index ? 'vs-tag-chip--dragging' : '',
                  isDropBefore ? 'vs-tag-chip--drop-before' : '',
                  isDropAfter ? 'vs-tag-chip--drop-after' : '',
                ]
                  .filter(Boolean)
                  .join(' ')}
                data-testid="vs-tag-block-chip"
                data-tag-index={index}
                data-tag-disabled={isDisabled ? 'true' : 'false'}
                title={formatTag(block)}
                onKeyDown={(e) => handleChipKeyDown(index, e)}
                onDragStart={(e) => handleDragStart(index, e)}
                onDragOver={(e) => handleDragOver(index, e)}
                onDragLeave={() => {
                  if (dropTarget?.index === index) setDropTarget(null);
                }}
                onDrop={(e) => handleDrop(index, e)}
                onDragEnd={handleDragEnd}
              >
                <button
                  type="button"
                  className="vs-tag-chip__text"
                  disabled={disabled}
                  onDoubleClick={() => handleStartEdit(index)}
                  onClick={() => handleToggleDisable(block.occurrenceKey)}
                  data-testid={`vs-tag-toggle-${index}`}
                  aria-pressed={!isDisabled}
                  title={t('imageStudio.workbench.tagEditor.chipHint')}
                >
                  <span>{block.tag}</span>
                  {weightBadge && (
                    <span
                      className="vs-tag-chip__weight"
                      data-testid={`vs-tag-weight-badge-${index}`}
                    >
                      {weightBadge}
                    </span>
                  )}
                </button>

                <span className="vs-tag-chip__actions">
                  <Tooltip label={t('imageStudio.workbench.tagEditor.decreaseWeight')}>
                    <button
                      type="button"
                      className="vs-tag-chip__act"
                      disabled={disabled}
                      aria-label={t('imageStudio.workbench.tagEditor.decreaseWeight')}
                      data-testid={`vs-tag-weight-dec-${index}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        handleAdjustWeight(index, -1, e.shiftKey);
                      }}
                    >
                      −
                    </button>
                  </Tooltip>
                  <Tooltip label={t('imageStudio.workbench.tagEditor.increaseWeight')}>
                    <button
                      type="button"
                      className="vs-tag-chip__act"
                      disabled={disabled}
                      aria-label={t('imageStudio.workbench.tagEditor.increaseWeight')}
                      data-testid={`vs-tag-weight-inc-${index}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        handleAdjustWeight(index, 1, e.shiftKey);
                      }}
                    >
                      +
                    </button>
                  </Tooltip>
                  <Tooltip label={t('imageStudio.workbench.tagEditor.removeTag')}>
                    <button
                      type="button"
                      className="vs-tag-chip__act vs-tag-chip__act--danger"
                      disabled={disabled}
                      aria-label={t('imageStudio.workbench.tagEditor.removeTag')}
                      data-testid={`vs-tag-remove-${index}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        handleRemove(index);
                      }}
                    >
                      <FluentIcon name="close" />
                    </button>
                  </Tooltip>
                </span>
              </div>
            );
          })}

          <input
            ref={inlineInputRef}
            type="text"
            className="vs-tag-inline-input"
            disabled={disabled}
            aria-label={t('imageStudio.workbench.tagEditor.addTagInputLabel')}
            placeholder={
              blocks.length === 0
                ? placeholder || t('imageStudio.workbench.tagEditor.emptyPlaceholder')
                : t('imageStudio.workbench.tagEditor.appendPlaceholder')
            }
            data-testid="vs-tag-block-input"
            value={draftToken}
            onChange={(e) => setDraftToken(e.target.value)}
            onKeyDown={handleInlineInputKeyDown}
            onPaste={handleInlinePaste}
            onBlur={() => {
              if (draftToken.trim()) {
                appendRawTokens(draftToken);
                setDraftToken('');
              }
            }}
          />
        </div>
      ) : (
        <Textarea
          rows={5}
          resize="vertical"
          disabled={disabled}
          className="vs-compose-prompt-textarea"
          aria-label={t('imageStudio.workbench.detail.promptPositive')}
          placeholder={placeholder || t('imageStudio.workbench.compose.intentPlaceholder')}
          data-testid="vs-compose-positive-input"
          value={value}
          onChange={(_, data) => onChange(data.value)}
        />
      )}
    </div>
  );
}
