import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { Badge, Button, FluentIcon, Input } from '../../shared/components/fluent';
import { SpringCollapse } from '../../shared/components/motion';
import { useI18n } from '../../shared/i18n/useI18n';
import { useToastStore } from '../../shared/store/toastStore';
import { AutoGrowTextarea } from '../outline/AutoGrowTextarea';
import {
  COMMITMENT_TYPE_PRESETS,
  formatRuleIndex,
  getContractEditorIds,
  humanizeCommitmentType,
  parseWorldRuleText,
  type ContractKind,
} from './genreContractHelpers';

export interface CommitmentItem {
  type: string;
  content: string;
}

export interface GenreContractSectionProps {
  worldConstitution: string[];
  commitments: CommitmentItem[];
  projectPath?: string;
  isReadOnly: boolean;
  resolvedLocale: string;
  onUpdateWorldConstitution: (next: string[]) => void;
  onUpdateCommitments: (next: CommitmentItem[]) => void;
}

type EditorState = {
  kind: ContractKind;
  mode: 'add' | 'edit';
  index?: number;
  type: string;
  content: string;
} | null;

const UNDO_TOAST_MS = 5000;

export function GenreContractSection({
  worldConstitution,
  commitments,
  projectPath,
  isReadOnly,
  resolvedLocale,
  onUpdateWorldConstitution,
  onUpdateCommitments,
}: GenreContractSectionProps) {
  const { t } = useI18n(resolvedLocale);
  const showToast = useToastStore((s) => s.showToast);
  const [expanded, setExpanded] = useState(false);
  const [editor, setEditor] = useState<EditorState>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const latestRef = useRef({ projectPath, worldConstitution, commitments });
  latestRef.current = { projectPath, worldConstitution, commitments };
  const [prevProjectPath, setPrevProjectPath] = useState(projectPath);
  if (prevProjectPath !== projectPath) {
    setPrevProjectPath(projectPath);
    setExpanded(false);
    setEditor(null);
  }
  const isEditing = (kind: ContractKind, mode: 'add' | 'edit', index?: number) =>
    !isReadOnly && editor?.kind === kind && editor.mode === mode && editor.index === index;
  const patchEditor = (patch: Partial<{ type: string; content: string }>) =>
    setEditor((cur) => (cur ? { ...cur, ...patch } : cur));
  const saveEditor = () => {
    if (isReadOnly || !editor) return;
    const content = editor.content.trim();
    if (!content) return;
    if (editor.kind === 'rule') {
      onUpdateWorldConstitution(
        editor.mode === 'add'
          ? [...worldConstitution, content]
          : worldConstitution.map((item, i) => (i === editor.index ? content : item)),
      );
    } else {
      const type = editor.type.trim();
      if (!type) return;
      onUpdateCommitments(
        editor.mode === 'add'
          ? [...commitments, { type, content }]
          : commitments.map((item, i) => (i === editor.index ? { type, content } : item)),
      );
    }
    setEditor(null);
  };
  function removeItem<T>(
    kind: ContractKind,
    idx: number,
    list: T[],
    onUpdate: (next: T[]) => void,
  ) {
    const removed = list[idx];
    if (isReadOnly || removed === undefined) return;
    setEditor((cur) => {
      if (cur?.kind !== kind || cur.mode !== 'edit' || cur.index === undefined) return cur;
      if (cur.index === idx) return null;
      return cur.index > idx ? { ...cur, index: cur.index - 1 } : cur;
    });
    const originPath = projectPath;
    onUpdate(list.filter((_, i) => i !== idx));
    let restored = false;
    const toastKey =
      kind === 'rule'
        ? 'overview.contractRuleDeletedToast'
        : 'overview.contractCommitmentDeletedToast';
    showToast(t(toastKey), 'info', UNDO_TOAST_MS, {
      label: t('overview.contractUndo'),
      onClick: () => {
        if (!mountedRef.current || restored || latestRef.current.projectPath !== originPath) return;
        restored = true;
        const cur =
          kind === 'rule' ? latestRef.current.worldConstitution : latestRef.current.commitments;
        const at = Math.min(idx, cur.length);
        onUpdate([...cur.slice(0, at), removed, ...cur.slice(at)] as T[]);
      },
    });
  }
  const handleKey = (e: KeyboardEvent<HTMLTextAreaElement | HTMLInputElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      setEditor(null);
    } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      saveEditor();
    }
  };
  const editProps = (testId: string, open: () => void) => ({
    role: !isReadOnly ? 'button' : undefined,
    tabIndex: !isReadOnly ? 0 : undefined,
    'data-testid': testId,
    onClick: () => !isReadOnly && open(),
    onKeyDown: (e: KeyboardEvent<HTMLDivElement>) => {
      if (!isReadOnly && (e.key === 'Enter' || e.key === ' ')) {
        e.preventDefault();
        open();
      }
    },
  });
  const toggleAdd = (kind: ContractKind) =>
    setEditor((c) =>
      c?.kind === kind && c.mode === 'add' ? null : { kind, mode: 'add', type: '', content: '' },
    );
  const renderGroupHead = (kind: ContractKind, titleKey: string, addKey: string) => (
    <div className="overview-contract-group__head">
      <span className="overview-contract-label">{t(titleKey)}</span>
      {!isReadOnly && (
        <Button
          size="small"
          appearance="subtle"
          icon={<FluentIcon name="add" />}
          data-testid={`overview-${kind}-add-open-btn`}
          onClick={() => toggleAdd(kind)}
        >
          {t(addKey)}
        </Button>
      )}
    </div>
  );

  const renderActions = (
    kind: ContractKind,
    idx: number,
    label: string,
    rmKey: string,
    onEdit: () => void,
    onRemove: () => void,
  ) =>
    !isReadOnly && (
      <div className="overview-contract-card-actions">
        <Button
          appearance="subtle"
          size="small"
          icon={<FluentIcon name="edit" />}
          className="overview-contract-icon-btn"
          data-testid={`overview-${kind}-edit-${idx}`}
          title={t('overview.contractEdit')}
          aria-label={`${t('overview.contractEdit')} ${label}`}
          onClick={onEdit}
        />
        <Button
          appearance="subtle"
          size="small"
          icon={<FluentIcon name="delete" />}
          className="overview-contract-icon-btn"
          data-testid={`overview-${kind}-remove-${idx}`}
          title={t(rmKey)}
          aria-label={`${t(rmKey)} ${label}`}
          onClick={onRemove}
        />
      </div>
    );

  const renderForm = (kind: ContractKind, mode: 'add' | 'edit', index?: number) => {
    const isAdd = mode === 'add';
    const isRule = kind === 'rule';
    const ids = getContractEditorIds(kind, mode, index);
    const typeVal = editor?.type ?? '';
    const contentVal = editor?.content ?? '';
    const disabled = !contentVal.trim() || (!isRule && !typeVal.trim());
    const submitLabel = isAdd
      ? t(isRule ? 'overview.contractWorldConstitutionAdd' : 'overview.contractCommitmentAdd')
      : t('overview.contractSave');
    const aria = isRule
      ? t(isAdd ? 'overview.contractWorldConstitutionAdd' : 'overview.contractWorldConstitution')
      : t('overview.contractCommitmentContentPlaceholder');
    const placeholder = isRule
      ? isAdd
        ? t('overview.contractWorldConstitutionHint')
        : undefined
      : t('overview.contractCommitmentContentPlaceholder');
    return (
      <div className={isAdd ? 'overview-contract-editor-card' : 'overview-contract-editor-inline'}>
        {!isRule && (
          <>
            <Input
              size="small"
              className="overview-contract-editor__type-input"
              data-testid={ids.typeId}
              aria-label={t('overview.contractCommitmentTypePlaceholder')}
              placeholder={t('overview.contractCommitmentTypePlaceholder')}
              value={typeVal}
              onChange={(_, d) => patchEditor({ type: d.value })}
              onKeyDown={handleKey}
            />
            <div
              className="overview-contract-presets"
              role="group"
              aria-label={t('overview.contractTypePresetsLabel')}
            >
              <span className="overview-contract-presets__label">
                {t('overview.contractTypePresetsLabel')}
              </span>
              {COMMITMENT_TYPE_PRESETS.map((p) => {
                const label = t(p.labelKey);
                const active = typeVal.trim() === label;
                return (
                  <Button
                    key={p.id}
                    size="small"
                    appearance={active ? 'secondary' : 'subtle'}
                    className={`overview-contract-preset-btn${active ? ' is-active' : ''}`}
                    data-testid={`overview-commitment-preset-${p.id}`}
                    onClick={() => patchEditor({ type: label })}
                  >
                    {label}
                  </Button>
                );
              })}
            </div>
          </>
        )}
        <AutoGrowTextarea
          size="small"
          rows={2}
          autoFocus={isRule || !isAdd}
          className="overview-contract-editor__textarea"
          textareaTestId={ids.textId}
          aria-label={aria}
          placeholder={placeholder}
          value={contentVal}
          onChange={(_, d) => patchEditor({ content: d.value })}
          onKeyDown={handleKey}
        />
        <div className="overview-contract-editor__actions">
          <span className="overview-contract-editor__hint">
            {t('overview.contractEditShortcutHint')}
          </span>
          <div className="overview-contract-editor__btns">
            <Button
              size="small"
              appearance="subtle"
              data-testid={ids.cancelId}
              onClick={() => setEditor(null)}
            >
              {t('overview.contractCancel')}
            </Button>
            <Button
              size="small"
              appearance="primary"
              data-testid={ids.submitId}
              disabled={disabled}
              onClick={saveEditor}
            >
              {submitLabel}
            </Button>
          </div>
        </div>
      </div>
    );
  };

  return (
    <section className="overview-contract closure-card" data-testid="overview-genre-contract">
      <div className="overview-setup-deck__header">
        <div className="overview-setup-deck__title-wrap">
          <div className="overview-setup-deck__title-row">
            <h3 className="overview-section-title">{t('overview.contractSection')}</h3>
            <SpringCollapse
              open={!expanded && (worldConstitution.length > 0 || commitments.length > 0)}
              className="overview-header-badges-collapse"
            >
              <div className="overview-setup-deck__summary-pills">
                {worldConstitution.length > 0 && (
                  <Badge
                    shape="rounded"
                    appearance="tint"
                    color="informative"
                    data-testid="overview-contract-rules-badge"
                  >
                    {t('overview.contractRulesCount', { count: worldConstitution.length })}
                  </Badge>
                )}
                {commitments.length > 0 && (
                  <Badge
                    shape="rounded"
                    appearance="tint"
                    color="brand"
                    data-testid="overview-contract-commitments-badge"
                  >
                    {t('overview.contractCommitmentsCount', { count: commitments.length })}
                  </Badge>
                )}
              </div>
            </SpringCollapse>
          </div>
          <SpringCollapse open={!expanded}>
            <p className="overview-setup-deck__subtitle">{t('overview.contractSubtitle')}</p>
          </SpringCollapse>
        </div>
        <Button
          size="small"
          appearance="secondary"
          className="overview-deck-toggle-btn"
          data-testid="overview-contract-toggle-btn"
          aria-expanded={expanded}
          aria-controls={expanded ? 'overview-contract-body' : undefined}
          icon={
            <FluentIcon
              name="chevronDown"
              className={`overview-chevron${expanded ? ' is-open' : ''}`}
            />
          }
          iconPosition="after"
          onClick={() => setExpanded((prev) => !prev)}
        >
          {expanded ? t('overview.philosophy.collapse') : t('overview.philosophy.expand')}
        </Button>
      </div>

      <SpringCollapse
        key={projectPath ?? '__default__'}
        open={expanded}
        mountStrategy="after-open"
        id="overview-contract-body"
        className="overview-collapse-host"
      >
        <div className="overview-contract__body">
          <div className="overview-contract-group" data-testid="overview-rules-section">
            {renderGroupHead(
              'rule',
              'overview.contractWorldConstitution',
              'overview.contractWorldConstitutionAdd',
            )}
            <SpringCollapse open={isEditing('rule', 'add')} className="overview-collapse-host">
              {renderForm('rule', 'add')}
            </SpringCollapse>
            {worldConstitution.length > 0 ? (
              <ul className="overview-contract-rules">
                {worldConstitution.map((rule, i) => {
                  const parsed = parseWorldRuleText(rule);
                  const open = () =>
                    setEditor({ kind: 'rule', mode: 'edit', index: i, type: '', content: rule });
                  return (
                    <li
                      key={`${i}-${rule.slice(0, 24)}`}
                      className={`overview-contract-rule${isEditing('rule', 'edit', i) ? ' is-editing' : ''}`}
                    >
                      {isEditing('rule', 'edit', i) ? (
                        renderForm('rule', 'edit', i)
                      ) : (
                        <>
                          <div
                            className={`overview-contract-rule__body${!isReadOnly ? ' is-editable' : ''}`}
                            {...editProps(`overview-rule-body-${i}`, open)}
                          >
                            <span className="overview-contract-rule__index">
                              {formatRuleIndex(i)}
                            </span>
                            <div className="overview-contract-rule__copy">
                              {parsed.title && (
                                <strong className="overview-contract-rule__title">
                                  {parsed.title}
                                </strong>
                              )}
                              <p className="overview-contract-rule-text">{parsed.body}</p>
                            </div>
                          </div>
                          {renderActions(
                            'rule',
                            i,
                            rule,
                            'overview.contractWorldConstitutionRemove',
                            open,
                            () =>
                              removeItem('rule', i, worldConstitution, onUpdateWorldConstitution),
                          )}
                        </>
                      )}
                    </li>
                  );
                })}
              </ul>
            ) : (
              <p className="overview-empty-hint">{t('overview.contractRulesEmpty')}</p>
            )}
          </div>

          <div className="overview-contract-group" data-testid="overview-commitments-section">
            {renderGroupHead(
              'commitment',
              'overview.contractCommitments',
              'overview.contractCommitmentAdd',
            )}
            <SpringCollapse
              open={isEditing('commitment', 'add')}
              className="overview-collapse-host"
            >
              {renderForm('commitment', 'add')}
            </SpringCollapse>
            {commitments.length > 0 ? (
              <ul className="overview-contract-commitments">
                {commitments.map((c, i) => {
                  const label = humanizeCommitmentType(c.type, t);
                  const open = () =>
                    setEditor({
                      kind: 'commitment',
                      mode: 'edit',
                      index: i,
                      type: c.type,
                      content: c.content,
                    });
                  return (
                    <li
                      key={`${i}-${c.type}`}
                      className={`overview-contract-commitment${isEditing('commitment', 'edit', i) ? ' is-editing' : ''}`}
                    >
                      {isEditing('commitment', 'edit', i) ? (
                        renderForm('commitment', 'edit', i)
                      ) : (
                        <>
                          <div className="overview-contract-commitment__head">
                            <Badge
                              shape="rounded"
                              appearance="tint"
                              color="brand"
                              size="small"
                              data-testid={`overview-commitment-type-badge-${i}`}
                            >
                              {label}
                            </Badge>
                            {renderActions(
                              'commitment',
                              i,
                              label,
                              'overview.contractCommitmentRemove',
                              open,
                              () => removeItem('commitment', i, commitments, onUpdateCommitments),
                            )}
                          </div>
                          <div
                            className={`overview-contract-commitment-content${!isReadOnly ? ' is-editable' : ''}`}
                            {...editProps(`overview-commitment-body-${i}`, open)}
                          >
                            {c.content}
                          </div>
                        </>
                      )}
                    </li>
                  );
                })}
              </ul>
            ) : (
              <p className="overview-empty-hint">{t('overview.contractCommitmentsEmpty')}</p>
            )}
          </div>
        </div>
      </SpringCollapse>
    </section>
  );
}
