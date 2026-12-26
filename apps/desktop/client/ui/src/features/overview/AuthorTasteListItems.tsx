import {
  OBSESSION_CADENCES,
  type AuthorObsessionItem,
  type AuthorTabooEntry,
  type ObsessionCadence,
} from '@closure/shared-contracts';
import { Badge, Button, FluentIcon, Input, Select } from '../../shared/components/fluent';
import { SpringCollapse } from '../../shared/components/motion';
import {
  ObsessionFineTunePanel,
  TabooFineTunePanel,
  type TasteEntityOption,
} from './AuthorTasteFineTunePanels';

type Translate = (key: string, vars?: Record<string, string | number>) => string;

const rowStackStyle = {
  display: 'flex',
  flexDirection: 'column' as const,
  width: '100%',
  minWidth: 0,
};

const rowHeaderStyle = {
  display: 'flex',
  alignItems: 'flex-start',
  justifyContent: 'space-between',
  gap: 'var(--space-sm)',
  width: '100%',
  minWidth: 0,
};

const entityChipRowStyle = {
  display: 'flex',
  flexWrap: 'wrap' as const,
  gap: 'var(--space-2xs)',
  marginTop: 'var(--space-2xs)',
};

export interface AuthorTasteObsessionsBlockProps {
  localId: string;
  items: readonly AuthorObsessionItem[];
  expandedId: string | null;
  onToggleExpand: (id: string) => void;
  entityOptions: readonly TasteEntityOption[];
  entityNameById: ReadonlyMap<string, string>;
  allowAdult: boolean;
  isSandboxShowcase: boolean;
  newTitle: string;
  newMotive: string;
  newCadence: ObsessionCadence;
  onNewTitleChange: (val: string) => void;
  onNewMotiveChange: (val: string) => void;
  onNewCadenceChange: (val: ObsessionCadence) => void;
  onAdd: () => void;
  onConfirm: (id: string) => void;
  onRemove: (id: string) => void;
  onPatch: (id: string, patch: Partial<AuthorObsessionItem>) => void;
  t: Translate;
}

export function AuthorTasteObsessionsBlock({
  localId,
  items,
  expandedId,
  onToggleExpand,
  entityOptions,
  entityNameById,
  allowAdult,
  isSandboxShowcase,
  newTitle,
  newMotive,
  newCadence,
  onNewTitleChange,
  onNewMotiveChange,
  onNewCadenceChange,
  onAdd,
  onConfirm,
  onRemove,
  onPatch,
  t,
}: AuthorTasteObsessionsBlockProps) {
  return (
    <div className="overview-philosophy__block" data-testid="author-taste-obsessions">
      <span className="overview-contract-label">
        {t('overview.philosophy.taste.obsessionsLabel')}
      </span>
      {items.map((item) => {
        const isInferred = item.confidence === 'inferred_low';
        const isOpen = expandedId === item.id;
        const detailsId = `${localId}-obs-details-${item.id}`;
        const boundEntities = Array.isArray(item.targetEntityIds) ? item.targetEntityIds : [];
        return (
          <div
            key={item.id}
            className="overview-contract-rule"
            data-testid={`author-obsession-${item.id}`}
          >
            <div style={rowStackStyle}>
              <div style={rowHeaderStyle}>
                <div className="overview-contract-rule__copy">
                  <div className="overview-contract-group__head">
                    <span className="overview-contract-rule__title">{item.title}</span>
                    <div className="overview-setup-deck__title-row">
                      <Badge size="small" appearance="outline" color="subtle">
                        {t(`overview.philosophy.taste.cadence_${item.cadence}`)}
                      </Badge>
                      {allowAdult && item.ratingScope === 'adult_only' && (
                        <Badge size="small" appearance="tint" color="warning">
                          {t('overview.philosophy.taste.ratingScope_adult_only')}
                        </Badge>
                      )}
                      {isInferred && (
                        <Badge
                          size="small"
                          appearance="tint"
                          color="warning"
                          data-testid={`author-obsession-inferred-${item.id}`}
                        >
                          {t('overview.philosophy.taste.inferredBadge')}
                        </Badge>
                      )}
                    </div>
                  </div>
                  {item.motive && <p className="overview-contract-rule-text">{item.motive}</p>}
                  {boundEntities.length > 0 && (
                    <div style={entityChipRowStyle}>
                      {boundEntities.map((entityId) => (
                        <Badge key={entityId} size="small" appearance="tint" color="brand">
                          {entityNameById.get(entityId) ?? entityId}
                        </Badge>
                      ))}
                    </div>
                  )}
                </div>
                <div className="overview-contract-card-actions">
                  {!isSandboxShowcase && isInferred && (
                    <Button
                      size="small"
                      appearance="secondary"
                      icon={<FluentIcon name="check" />}
                      data-testid={`author-obsession-confirm-${item.id}`}
                      onClick={() => onConfirm(item.id)}
                    >
                      {t('overview.philosophy.taste.confirmBtn')}
                    </Button>
                  )}
                  <Button
                    size="small"
                    appearance="subtle"
                    aria-expanded={isOpen}
                    aria-controls={isOpen ? detailsId : undefined}
                    data-testid={`author-obsession-details-toggle-${item.id}`}
                    icon={
                      <FluentIcon
                        name="chevronDown"
                        className={`overview-chevron${isOpen ? ' is-open' : ''}`}
                      />
                    }
                    iconPosition="after"
                    onClick={() => onToggleExpand(item.id)}
                  >
                    {isOpen
                      ? t('overview.philosophy.taste.collapseDetails')
                      : t('overview.philosophy.taste.expandDetails')}
                  </Button>
                  {!isSandboxShowcase && (
                    <Button
                      size="small"
                      appearance="subtle"
                      icon={<FluentIcon name="close" />}
                      aria-label={t('overview.philosophy.taste.dismissAria', {
                        title: item.title,
                      })}
                      data-testid={`author-obsession-dismiss-${item.id}`}
                      onClick={() => onRemove(item.id)}
                    />
                  )}
                </div>
              </div>
              <SpringCollapse open={isOpen} id={detailsId} className="overview-collapse-host">
                <ObsessionFineTunePanel
                  item={item}
                  entityOptions={entityOptions}
                  entityNameById={entityNameById}
                  allowAdult={allowAdult}
                  isSandboxShowcase={isSandboxShowcase}
                  onPatch={(patch) => onPatch(item.id, patch)}
                  t={t}
                />
              </SpringCollapse>
            </div>
          </div>
        );
      })}
      {!isSandboxShowcase && (
        <div className="overview-philosophy__triage-grid">
          <Input
            size="small"
            maxLength={120}
            data-testid="author-obsession-title-input"
            placeholder={t('overview.philosophy.taste.obsessionTitlePlaceholder')}
            value={newTitle}
            onChange={(_, d) => onNewTitleChange(d.value)}
          />
          <Input
            size="small"
            maxLength={300}
            data-testid="author-obsession-motive-input"
            placeholder={t('overview.philosophy.taste.obsessionMotivePlaceholder')}
            value={newMotive}
            onChange={(_, d) => onNewMotiveChange(d.value)}
          />
          <Select
            size="small"
            data-testid="author-obsession-cadence-select"
            value={newCadence}
            onChange={(_, d) => onNewCadenceChange(d.value as ObsessionCadence)}
          >
            {OBSESSION_CADENCES.map((c) => (
              <option key={c} value={c}>
                {t(`overview.philosophy.taste.cadence_${c}`)}
              </option>
            ))}
          </Select>
          <Button
            size="small"
            appearance="secondary"
            icon={<FluentIcon name="add" />}
            disabled={!newTitle.trim()}
            data-testid="author-obsession-add-btn"
            onClick={onAdd}
          >
            {t('overview.philosophy.taste.addObsessionBtn')}
          </Button>
        </div>
      )}
    </div>
  );
}

export interface AuthorTasteTaboosBlockProps {
  localId: string;
  entries: readonly AuthorTabooEntry[];
  expandedId: string | null;
  onToggleExpand: (id: string) => void;
  allowAdult: boolean;
  isSandboxShowcase: boolean;
  newTitle: string;
  newDesc: string;
  onNewTitleChange: (val: string) => void;
  onNewDescChange: (val: string) => void;
  onAdd: () => void;
  onRemove: (id: string) => void;
  onPatch: (id: string, patch: Partial<AuthorTabooEntry>) => void;
  t: Translate;
}

export function AuthorTasteTaboosBlock({
  localId,
  entries,
  expandedId,
  onToggleExpand,
  allowAdult,
  isSandboxShowcase,
  newTitle,
  newDesc,
  onNewTitleChange,
  onNewDescChange,
  onAdd,
  onRemove,
  onPatch,
  t,
}: AuthorTasteTaboosBlockProps) {
  return (
    <div className="overview-philosophy__block" data-testid="author-taste-taboos">
      <span className="overview-contract-label">{t('overview.philosophy.taste.taboosLabel')}</span>
      {entries.map((entry) => {
        const isOpen = expandedId === entry.id;
        const detailsId = `${localId}-taboo-details-${entry.id}`;
        return (
          <div
            key={entry.id}
            className="overview-contract-rule"
            data-testid={`author-taboo-${entry.id}`}
          >
            <div style={rowStackStyle}>
              <div style={rowHeaderStyle}>
                <div className="overview-contract-rule__copy">
                  <div className="overview-contract-group__head">
                    <span className="overview-contract-rule__title">{entry.title}</span>
                    {allowAdult && entry.ratingScope === 'adult_only' && (
                      <Badge size="small" appearance="tint" color="warning">
                        {t('overview.philosophy.taste.ratingScope_adult_only')}
                      </Badge>
                    )}
                  </div>
                  {entry.description && (
                    <p className="overview-contract-rule-text">{entry.description}</p>
                  )}
                </div>
                <div className="overview-contract-card-actions">
                  <Button
                    size="small"
                    appearance="subtle"
                    aria-expanded={isOpen}
                    aria-controls={isOpen ? detailsId : undefined}
                    data-testid={`author-taboo-details-toggle-${entry.id}`}
                    icon={
                      <FluentIcon
                        name="chevronDown"
                        className={`overview-chevron${isOpen ? ' is-open' : ''}`}
                      />
                    }
                    iconPosition="after"
                    onClick={() => onToggleExpand(entry.id)}
                  >
                    {isOpen
                      ? t('overview.philosophy.taste.collapseDetails')
                      : t('overview.philosophy.taste.expandDetails')}
                  </Button>
                  {!isSandboxShowcase && (
                    <Button
                      size="small"
                      appearance="subtle"
                      icon={<FluentIcon name="close" />}
                      aria-label={t('overview.philosophy.taste.removeTabooAria', {
                        title: entry.title,
                      })}
                      data-testid={`author-taboo-remove-${entry.id}`}
                      onClick={() => onRemove(entry.id)}
                    />
                  )}
                </div>
              </div>
              <SpringCollapse open={isOpen} id={detailsId} className="overview-collapse-host">
                <TabooFineTunePanel
                  entry={entry}
                  allowAdult={allowAdult}
                  isSandboxShowcase={isSandboxShowcase}
                  onPatch={(patch) => onPatch(entry.id, patch)}
                  t={t}
                />
              </SpringCollapse>
            </div>
          </div>
        );
      })}
      {!isSandboxShowcase && (
        <div className="overview-philosophy__triage-grid">
          <Input
            size="small"
            maxLength={120}
            data-testid="author-taboo-title-input"
            placeholder={t('overview.philosophy.taste.tabooTitlePlaceholder')}
            value={newTitle}
            onChange={(_, d) => onNewTitleChange(d.value)}
          />
          <Input
            size="small"
            maxLength={400}
            data-testid="author-taboo-desc-input"
            placeholder={t('overview.philosophy.taste.tabooDescPlaceholder')}
            value={newDesc}
            onChange={(_, d) => onNewDescChange(d.value)}
          />
          <Button
            size="small"
            appearance="secondary"
            icon={<FluentIcon name="add" />}
            disabled={!newTitle.trim()}
            data-testid="author-taboo-add-btn"
            onClick={onAdd}
          >
            {t('overview.philosophy.taste.addTabooBtn')}
          </Button>
        </div>
      )}
    </div>
  );
}
