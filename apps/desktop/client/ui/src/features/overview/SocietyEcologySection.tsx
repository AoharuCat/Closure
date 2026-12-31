import { useEffect, useRef, useState } from 'react';
import { AddRegular } from '@fluentui/react-icons';
import type { WorldSocietyAndEcology } from '@closure/shared-contracts/renderer';
import { Badge, Button, FluentIcon, Input, Tag, TagGroup } from '../../shared/components/fluent';
import { SpringCollapse } from '../../shared/components/motion';
import { useI18n } from '../../shared/i18n/useI18n';
import './societyEcology.css';

export interface SocietyEcologySectionProps {
  societyEcology: WorldSocietyAndEcology | null | undefined;
  projectPath?: string;
  isReadOnly: boolean;
  resolvedLocale: string;
  onUpdateSocietyEcology: (next: WorldSocietyAndEcology) => void;
}

type ListFieldKey = 'social_hierarchy' | 'functional_professions' | 'resource_currencies';

function normalizeStringList(value: string | readonly string[] | undefined): string[] {
  if (!value) return [];
  if (Array.isArray(value)) return value.map((item) => item.trim()).filter(Boolean);
  return typeof value === 'string'
    ? value
        .split(/\r?\n+/)
        .map((line) => line.trim())
        .filter(Boolean)
    : [];
}

function EcologyListEditor({
  testIdPrefix,
  label,
  hint,
  placeholder,
  addLabel,
  removeLabel,
  emptyLabel,
  items,
  isReadOnly,
  onChange,
}: {
  testIdPrefix: string;
  label: string;
  hint: string;
  placeholder: string;
  addLabel: string;
  removeLabel: string;
  emptyLabel: string;
  items: readonly string[];
  isReadOnly: boolean;
  onChange: (next: string[]) => void;
}) {
  const [draft, setDraft] = useState('');
  const handleAdd = () => {
    const trimmed = draft.trim();
    if (isReadOnly || !trimmed || items.includes(trimmed)) return;
    onChange([...items, trimmed]);
    setDraft('');
  };

  return (
    <div className="overview-society-ecology__field" data-testid={`${testIdPrefix}-field`}>
      <span className="overview-society-ecology__label">{label}</span>
      <p className="overview-society-ecology__hint">{hint}</p>
      {items.length > 0 ? (
        <TagGroup
          className="overview-society-ecology__tags"
          aria-label={label}
          onDismiss={(_, data) => {
            if (!isReadOnly) onChange(items.filter((item) => item !== String(data.value)));
          }}
        >
          {items.map((item) => (
            <Tag
              key={item}
              value={item}
              size="small"
              appearance="outline"
              dismissible={!isReadOnly}
              aria-label={`${removeLabel} ${item}`}
            >
              {item}
            </Tag>
          ))}
        </TagGroup>
      ) : (
        <p className="overview-empty-hint">{emptyLabel}</p>
      )}
      {!isReadOnly && (
        <div className="overview-society-ecology__add-row">
          <Input
            size="small"
            className="overview-society-ecology__add-input"
            data-testid={`${testIdPrefix}-input`}
            aria-label={addLabel}
            placeholder={placeholder}
            value={draft}
            onChange={(_, data) => setDraft(data.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                e.preventDefault();
                handleAdd();
              }
            }}
          />
          <Button
            size="small"
            appearance="secondary"
            icon={<AddRegular />}
            data-testid={`${testIdPrefix}-add-btn`}
            disabled={!draft.trim()}
            onClick={handleAdd}
          >
            {addLabel}
          </Button>
        </div>
      )}
    </div>
  );
}

const LIST_FIELD_DEFS = [
  [
    'social_hierarchy',
    'overview-society-hierarchy',
    'hierarchy',
    '社会阶层',
    '按上下秩序逐项添加主要阶层或身份梯队',
    '例如：宗门核心长老、内门弟子、外门杂役',
  ],
  [
    'functional_professions',
    'overview-society-professions',
    'professions',
    '职业与行当体系',
    '列出支撑世界运转的常见职业、副业或特殊行当',
    '例如：炼丹师、符文匠、黑市掮客',
  ],
  [
    'resource_currencies',
    'overview-society-currencies',
    'currencies',
    '货币与硬通货资源',
    '填写日常交易货币、稀缺硬通货或战略资源',
    '例如：下品灵石、银票、贡献点',
  ],
] as const;

export function SocietyEcologySection({
  societyEcology,
  projectPath,
  isReadOnly,
  resolvedLocale,
  onUpdateSocietyEcology,
}: SocietyEcologySectionProps) {
  const { tOr } = useI18n(resolvedLocale);
  const [expanded, setExpanded] = useState(false);
  const [prevProjectPath, setPrevProjectPath] = useState(projectPath);
  const [regimeDraft, setRegimeDraft] = useState<string | null>(null);
  const regimeDraftRef = useRef<string | null>(null);
  const lastPropEcologyRef = useRef(societyEcology);
  const current: WorldSocietyAndEcology = societyEcology ?? {};
  const latestEcologyRef = useRef<WorldSocietyAndEcology>(current);

  if (societyEcology !== lastPropEcologyRef.current) {
    lastPropEcologyRef.current = societyEcology;
    latestEcologyRef.current = current;
  }

  if (prevProjectPath !== projectPath) {
    setPrevProjectPath(projectPath);
    setExpanded(false);
    setRegimeDraft(null);
  }

  useEffect(() => {
    regimeDraftRef.current = null;
    lastPropEcologyRef.current = societyEcology;
    latestEcologyRef.current = societyEcology ?? {};
    // Reset local draft refs strictly on project switch.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectPath]);

  const setRegimeDraftSynced = (next: string | null) => {
    regimeDraftRef.current = next;
    setRegimeDraft(next);
  };

  const powerRegime = current.power_regime ?? '';
  const lists: Record<ListFieldKey, string[]> = {
    social_hierarchy: normalizeStringList(current.social_hierarchy),
    functional_professions: normalizeStringList(current.functional_professions),
    resource_currencies: normalizeStringList(current.resource_currencies),
  };

  const hasAnyContent = Boolean(
    powerRegime.trim() || Object.values(lists).some((arr) => arr.length > 0),
  );

  const commitPatch = (patch: Partial<WorldSocietyAndEcology>) => {
    if (isReadOnly) return;
    const base = latestEcologyRef.current;
    const pendingRegime = regimeDraftRef.current;
    const mergedPatch: Partial<WorldSocietyAndEcology> =
      pendingRegime !== null && !('power_regime' in patch)
        ? { power_regime: pendingRegime.trim() || undefined, ...patch }
        : patch;
    if (pendingRegime !== null && !('power_regime' in patch)) {
      setRegimeDraftSynced(null);
    }
    const next: WorldSocietyAndEcology = { ...base, ...mergedPatch };
    if (next.power_regime !== undefined && !next.power_regime.trim()) delete next.power_regime;
    latestEcologyRef.current = next;
    onUpdateSocietyEcology(next);
  };

  const commitRegime = () => {
    const draft = regimeDraftRef.current;
    if (draft === null || isReadOnly) {
      setRegimeDraftSynced(null);
      return;
    }
    const trimmed = draft.trim();
    setRegimeDraftSynced(null);
    const baseRegime = (latestEcologyRef.current.power_regime ?? '').trim();
    if (trimmed !== baseRegime) commitPatch({ power_regime: trimmed || undefined });
  };

  const addLabel = tOr('overview.societyEcology.addBtn', '添加');
  const removeLabel = tOr('overview.societyEcology.removeBtn', '移除');
  const emptyLabel = tOr('overview.societyEcology.empty', '暂未填写');

  return (
    <section className="overview-contract closure-card" data-testid="overview-society-ecology">
      <div className="overview-setup-deck__header">
        <div className="overview-setup-deck__title-wrap">
          <div className="overview-setup-deck__title-row">
            <h3 className="overview-section-title">
              {tOr('overview.societyEcology.title', '社会结构与生态')}
            </h3>
            <SpringCollapse
              open={!expanded && hasAnyContent}
              className="overview-header-badges-collapse"
            >
              <div className="overview-setup-deck__summary-pills">
                {powerRegime.trim() && (
                  <Badge
                    shape="rounded"
                    appearance="tint"
                    color="brand"
                    data-testid="overview-society-regime-badge"
                  >
                    {powerRegime.trim()}
                  </Badge>
                )}
                {lists.social_hierarchy.length > 0 && (
                  <Badge shape="rounded" appearance="tint" color="informative">
                    {tOr('overview.societyEcology.hierarchyBadge', '阶层 {count}', {
                      count: lists.social_hierarchy.length,
                    })}
                  </Badge>
                )}
                {lists.functional_professions.length > 0 && (
                  <Badge shape="rounded" appearance="tint" color="subtle">
                    {tOr('overview.societyEcology.professionsBadge', '职业 {count}', {
                      count: lists.functional_professions.length,
                    })}
                  </Badge>
                )}
                {lists.resource_currencies.length > 0 && (
                  <Badge shape="rounded" appearance="tint" color="warning">
                    {tOr('overview.societyEcology.currenciesBadge', '货币 {count}', {
                      count: lists.resource_currencies.length,
                    })}
                  </Badge>
                )}
              </div>
            </SpringCollapse>
          </div>
          <SpringCollapse open={!expanded}>
            <p className="overview-setup-deck__subtitle">
              {tOr(
                'overview.societyEcology.subtitle',
                '设定世界的政体秩序、社会阶层、常见职业与流通货币资源',
              )}
            </p>
          </SpringCollapse>
        </div>
        <Button
          size="small"
          appearance="secondary"
          className="overview-deck-toggle-btn"
          data-testid="overview-society-ecology-toggle-btn"
          aria-expanded={expanded}
          aria-controls={expanded ? 'overview-society-ecology-body' : undefined}
          icon={
            <FluentIcon
              name="chevronDown"
              className={`overview-chevron${expanded ? ' is-open' : ''}`}
            />
          }
          iconPosition="after"
          onClick={() => {
            if (expanded) commitRegime();
            setExpanded((prev) => !prev);
          }}
        >
          {expanded
            ? tOr('overview.societyEcology.collapse', '收起')
            : tOr('overview.societyEcology.expand', '展开')}
        </Button>
      </div>

      <SpringCollapse
        key={projectPath ?? '__default__'}
        open={expanded}
        mountStrategy="after-open"
        id="overview-society-ecology-body"
        className="overview-collapse-host"
      >
        <div className="overview-society-ecology__body">
          <div className="overview-society-ecology__field">
            <label
              htmlFor="overview-society-power-regime"
              className="overview-society-ecology__label"
            >
              {tOr('overview.societyEcology.powerRegimeLabel', '政体与权力秩序')}
            </label>
            <p className="overview-society-ecology__hint">
              {tOr(
                'overview.societyEcology.powerRegimeHint',
                '说明核心统治方式，例如宗门割据、中央集权帝国、城邦议会或财阀自治',
              )}
            </p>
            {isReadOnly ? (
              <p className="overview-society-ecology__readonly-value">
                {powerRegime.trim() || emptyLabel}
              </p>
            ) : (
              <Input
                id="overview-society-power-regime"
                size="small"
                data-testid="overview-society-power-regime-input"
                placeholder={tOr(
                  'overview.societyEcology.powerRegimePlaceholder',
                  '例如：皇权郡县制 · 地方世家共治',
                )}
                value={regimeDraft !== null ? regimeDraft : powerRegime}
                onChange={(_, data) => setRegimeDraftSynced(data.value)}
                onBlur={commitRegime}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    commitRegime();
                  }
                }}
              />
            )}
          </div>

          {LIST_FIELD_DEFS.map(
            ([key, testIdPrefix, i18nPrefix, labelFb, hintFb, placeholderFb]) => (
              <EcologyListEditor
                key={key}
                testIdPrefix={testIdPrefix}
                label={tOr(`overview.societyEcology.${i18nPrefix}Label`, labelFb)}
                hint={tOr(`overview.societyEcology.${i18nPrefix}Hint`, hintFb)}
                placeholder={tOr(`overview.societyEcology.${i18nPrefix}Placeholder`, placeholderFb)}
                addLabel={addLabel}
                removeLabel={removeLabel}
                emptyLabel={emptyLabel}
                items={lists[key]}
                isReadOnly={isReadOnly}
                onChange={(next) => commitPatch({ [key]: next.length > 0 ? next : undefined })}
              />
            ),
          )}
        </div>
      </SpringCollapse>
    </section>
  );
}
