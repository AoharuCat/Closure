import { useCallback, useRef } from 'react';
import type {
  TavernDerivedLeaderExcerpt,
  TavernMatrixCell,
  TavernMatrixUserOverride,
  TavernPresetPromptEntry,
  TavernPromptContentOverride,
  TavernRoleArchetype,
  TavernRoleRoutingMatrix,
} from '@closure/shared-contracts';
import { Badge, Button, FluentIcon, ProgressBar, Tooltip } from '../../shared/components/fluent';
import { InlineNotice, StatusIndicator } from '../../shared/components/feedback';
import { AnimatedMetric } from '../../shared/components/motion';
import { VirtualList } from '../../shared/components/VirtualList';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import type { TavernCompileProgress } from '../../shared/store/tavernCompatStore';
import {
  formatTavernSlotShortCode,
  TAVERN_ROLE_ALLOWS_REPLACE,
  TAVERN_ROLE_ORDER,
} from './tavernCompatConstants';
import {
  getTavernBlockActionLabel,
  getTavernConflictLevelLabel,
  getTavernRoleLabel,
  getTavernRoleTooltip,
  getTavernSlotLabel,
  type TavernTranslateFn,
} from './tavernCompatI18n';
import { TavernMatrixCellPopover } from './TavernMatrixCellPopover';
import {
  getTavernPromptOverrideBadgeLabel,
  isHighPriorityNovelizeRow,
} from './tavernNovelizerHelpers';

export interface MatrixRowData {
  promptId: string;
  promptName: string;
  isMonolith: boolean;
  cellsByRole: Partial<Record<TavernRoleArchetype, TavernMatrixCell>>;
}

export function buildMatrixOverrideMap(
  overrides: readonly TavernMatrixUserOverride[],
): Map<string, TavernMatrixUserOverride> {
  const map = new Map<string, TavernMatrixUserOverride>();
  for (const ov of overrides) map.set(`${ov.role}::${ov.promptId}`, ov);
  return map;
}

export function buildDerivedLeaderExcerpt(
  activePresetId: string,
  promptId: string,
  prompt: TavernPresetPromptEntry | undefined,
  title: string,
): TavernDerivedLeaderExcerpt {
  const promptName = prompt?.name || promptId;
  return {
    id: `excerpt_${promptId}_${Date.now()}`,
    sourcePresetId: activePresetId,
    sourcePromptId: promptId,
    title,
    excerpt: (prompt?.content ?? '').trim().slice(0, 600) || promptName,
    enabled: true,
    createdAt: new Date().toISOString(),
  };
}

export function resolvePromptEntryById(
  prompts: readonly TavernPresetPromptEntry[] | undefined,
  promptId: string | null,
): TavernPresetPromptEntry | null {
  if (!promptId) return null;
  return (
    prompts?.find((p) => p.identifier === promptId) ?? {
      identifier: promptId,
      name: promptId,
      role: 'system',
      content: '',
    }
  );
}

export function buildTavernMatrixRows(
  matrix: TavernRoleRoutingMatrix | null,
  activePresetId: string | null,
  prompts: readonly TavernPresetPromptEntry[] | undefined,
  overrideMap: ReadonlyMap<string, TavernMatrixUserOverride>,
): MatrixRowData[] {
  if (!matrix || matrix.presetId !== activePresetId) return [];
  const promptNameById = new Map(
    (prompts ?? []).map((p) => [p.identifier, p.name || p.identifier]),
  );
  const monolithSet = new Set(matrix.monolithPromptIds);
  const rowMap = new Map<string, MatrixRowData>();
  const promptIds: string[] = [];

  for (const cell of matrix.cells) {
    let row = rowMap.get(cell.promptId);
    if (!row) {
      row = {
        promptId: cell.promptId,
        promptName: promptNameById.get(cell.promptId) ?? cell.promptId,
        isMonolith: monolithSet.has(cell.promptId),
        cellsByRole: {},
      };
      rowMap.set(cell.promptId, row);
      promptIds.push(cell.promptId);
    }
    const ov = overrideMap.get(`${cell.role}::${cell.promptId}`);
    if (ov) {
      const effectiveAction =
        ov.action === 'replace' && !TAVERN_ROLE_ALLOWS_REPLACE[cell.role] ? 'skip' : ov.action;
      row.cellsByRole[cell.role] = {
        ...cell,
        action: effectiveAction,
        replacesSlots: effectiveAction === 'replace' ? (ov.replacesSlots ?? []) : [],
        conditionTags: effectiveAction === 'add_conditional' ? (ov.conditionTags ?? []) : [],
        source: 'user_override',
      };
    } else {
      row.cellsByRole[cell.role] = cell;
    }
  }
  return promptIds.map((id) => rowMap.get(id)!);
}

export function filterTavernMatrixRows(
  rows: readonly MatrixRowData[],
  search: string,
  actionFilter: string,
  conflictFilter: string,
): MatrixRowData[] {
  const query = search.trim().toLowerCase();
  return rows.filter((row) => {
    if (query && !`${row.promptName} ${row.promptId}`.toLowerCase().includes(query)) return false;
    const cells = TAVERN_ROLE_ORDER.map((r) => row.cellsByRole[r]).filter(
      (c): c is TavernMatrixCell => Boolean(c),
    );
    if (actionFilter !== 'all' && !cells.some((c) => c.action === actionFilter)) return false;
    if (conflictFilter !== 'all' && !cells.some((c) => c.conflictLevel === conflictFilter)) {
      return false;
    }
    return true;
  });
}

export interface TavernMatrixTableProps {
  rows: readonly MatrixRowData[];
  overrideMap: ReadonlyMap<string, TavernMatrixUserOverride>;
  promptOverrides?: Readonly<Record<string, TavernPromptContentOverride>>;
  disabled: boolean;
  onDeriveExcerpt: (promptId: string) => Promise<void> | void;
  onSaveOverride: (override: TavernMatrixUserOverride) => Promise<void> | void;
  onResetDefault: (role: TavernRoleArchetype, promptId: string) => Promise<void> | void;
  onOpenNovelizer: (promptId: string) => void;
  onRevertPromptOverride: (promptId: string) => Promise<boolean | void> | void;
}

function buildFallbackCell(role: TavernRoleArchetype, promptId: string): TavernMatrixCell {
  return {
    role,
    promptId,
    category: 'doc_or_slot_meta',
    action: 'skip',
    conflictLevel: 'none',
    replacesSlots: [],
    conditionTags: [],
    source: 'heuristic',
    reason: '',
  };
}

export function TavernMatrixStatusNotices({
  t,
  compileProgress,
  decisionModelAvailable,
  hasValidMatrix,
  activeMatrix,
  styleSovereignty,
  onJumpToLocalModel,
  onRecompileWithDecisionModel,
}: {
  t: TavernTranslateFn;
  compileProgress: TavernCompileProgress | null;
  decisionModelAvailable: boolean | null;
  hasValidMatrix: boolean;
  activeMatrix: TavernRoleRoutingMatrix | null;
  styleSovereignty: string;
  onJumpToLocalModel: () => void;
  onRecompileWithDecisionModel?: () => void;
}) {
  const progressFraction =
    compileProgress && compileProgress.total > 0
      ? compileProgress.completed / compileProgress.total
      : undefined;

  return (
    <>
      {compileProgress ? (
        <div className="tavern-compile-progress" data-testid="tavern-compile-progress">
          <div className="closure-row--between">
            <span className="closure-section-title">{t('tavernCompat.matrix.progressTitle')}</span>
            <span className="closure-muted closure-mono">
              <AnimatedMetric value={compileProgress.completed} /> / {compileProgress.total} ·{' '}
              {t(
                compileProgress.backend === 'decision_model'
                  ? 'tavernCompat.matrix.backendDecisionModel'
                  : 'tavernCompat.matrix.backendHeuristic',
              )}
            </span>
          </div>
          <ProgressBar thickness="large" value={progressFraction} />
          {compileProgress.currentPromptName ? (
            <span className="closure-muted closure-truncate">
              {t('tavernCompat.matrix.progressCurrentPrompt', {
                prompt: compileProgress.currentPromptName,
              })}
            </span>
          ) : null}
        </div>
      ) : null}

      {decisionModelAvailable !== false &&
      hasValidMatrix &&
      activeMatrix?.compilerBackend === 'heuristic_fallback' ? (
        <InlineNotice
          intent="info"
          compact
          animated={false}
          data-testid="tavern-matrix-heuristic-upgrade-notice"
          action={
            decisionModelAvailable === true && onRecompileWithDecisionModel
              ? {
                  label: t('tavernCompat.matrix.compileWithDecisionModelAction'),
                  onClick: onRecompileWithDecisionModel,
                  'data-testid': 'tavern-matrix-upgrade-decision-btn',
                }
              : {
                  label: t('tavernCompat.matrix.configureDecisionModelAction'),
                  onClick: onJumpToLocalModel,
                }
          }
        >
          {t(
            decisionModelAvailable === true
              ? 'tavernCompat.matrix.heuristicUpgradeAvailableNotice'
              : 'tavernCompat.matrix.heuristicFallbackNotice',
          )}
        </InlineNotice>
      ) : null}

      {hasValidMatrix &&
      activeMatrix &&
      activeMatrix.relaxedAuditDimensions.length > 0 &&
      styleSovereignty === 'tavern_auto_yield' ? (
        <InlineNotice intent="neutral" compact animated={false}>
          {t('tavernCompat.matrix.relaxedAuditNotice', {
            slots: activeMatrix.relaxedAuditDimensions
              .map((s) => getTavernSlotLabel(t, s))
              .join(' / '),
          })}
        </InlineNotice>
      ) : null}
    </>
  );
}

export function TavernMatrixTable({
  rows,
  overrideMap,
  promptOverrides,
  disabled,
  onDeriveExcerpt,
  onSaveOverride,
  onResetDefault,
  onOpenNovelizer,
  onRevertPromptOverride,
}: TavernMatrixTableProps) {
  const locale = useAppStore((s) => s.resolvedLocale ?? 'zh-CN');
  const { t } = useI18n(locale);
  const matrixScrollRef = useRef<HTMLDivElement | null>(null);

  const renderMatrixRow = useCallback(
    (row: MatrixRowData) => (
      <div
        key={row.promptId}
        className="tavern-matrix-row"
        data-testid={`tavern-matrix-row-${row.promptId}`}
      >
        <div className="tavern-matrix-col-prompt">
          <span className="closure-truncate tavern-preset-row__name" title={row.promptName}>
            {row.promptName}
          </span>
          {row.isMonolith ? (
            <div className="closure-row--tight">
              <Badge appearance="outline" color="warning" size="small">
                {t('tavernCompat.matrix.monolithBadge')}
              </Badge>
              <Button
                appearance="subtle"
                size="small"
                disabled={disabled}
                onClick={() => void onDeriveExcerpt(row.promptId)}
                data-testid={`tavern-derive-excerpt-${row.promptId}`}
              >
                {t('tavernCompat.matrix.deriveExcerptBtn')}
              </Button>
            </div>
          ) : null}
        </div>

        {TAVERN_ROLE_ORDER.map((role) => {
          const cell = row.cellsByRole[role] ?? buildFallbackCell(role, row.promptId);
          const hasOverride = overrideMap.has(`${role}::${row.promptId}`);
          const badgeColor =
            cell.action === 'replace'
              ? 'brand'
              : cell.action === 'overlay'
                ? 'success'
                : cell.action === 'add_conditional'
                  ? 'warning'
                  : 'subtle';
          const shortCodes = cell.replacesSlots.map(formatTavernSlotShortCode);
          const badgeText =
            cell.action === 'replace' && shortCodes.length > 0
              ? shortCodes.length <= 2
                ? t('tavernCompat.matrix.replaceCellCompact', { slots: shortCodes.join(', ') })
                : t('tavernCompat.matrix.replaceCellOverflow', {
                    slots: shortCodes.slice(0, 2).join(', '),
                    count: shortCodes.length - 2,
                  })
              : getTavernBlockActionLabel(t, cell.action);
          const tooltipParts = [
            cell.replacesSlots.length > 0
              ? cell.replacesSlots.map((s) => getTavernSlotLabel(t, s)).join(' / ')
              : null,
            cell.conflictLevel === 'medium' ||
            cell.conflictLevel === 'high' ||
            cell.conflictLevel === 'breaks_core'
              ? getTavernConflictLevelLabel(t, cell.conflictLevel)
              : null,
          ].filter(Boolean);
          const showMarkers =
            cell.conflictLevel === 'high' ||
            cell.conflictLevel === 'breaks_core' ||
            cell.source === 'user_override';

          const renderCellTrigger = (triggerProps: Record<string, unknown>) => {
            const cellBtn = (
              <Button
                {...triggerProps}
                appearance="subtle"
                size="small"
                className="tavern-matrix-cell__trigger"
                data-testid={`tavern-matrix-cell-${row.promptId}-${role}`}
                aria-label={`${row.promptName} ${getTavernRoleLabel(t, role)} ${badgeText}`}
              >
                <Badge appearance="tint" color={badgeColor} size="small">
                  {badgeText}
                </Badge>
                {showMarkers ? (
                  <span className="tavern-matrix-cell__markers">
                    {cell.conflictLevel === 'high' || cell.conflictLevel === 'breaks_core' ? (
                      <StatusIndicator
                        status={cell.conflictLevel === 'breaks_core' ? 'error' : 'warning'}
                        visual="icon"
                      />
                    ) : null}
                    {cell.source === 'user_override' ? (
                      <FluentIcon name="pin" style={{ fontSize: 12 }} />
                    ) : null}
                  </span>
                ) : null}
              </Button>
            );
            return tooltipParts.length > 0 ? (
              <Tooltip label={tooltipParts.join(' · ')}>{cellBtn}</Tooltip>
            ) : (
              cellBtn
            );
          };

          return (
            <div key={role} className="tavern-matrix-cell">
              <TavernMatrixCellPopover
                cell={cell}
                promptName={row.promptName}
                hasUserOverride={hasOverride}
                disabled={disabled}
                onSaveOverride={onSaveOverride}
                onResetDefault={onResetDefault}
                renderTrigger={renderCellTrigger}
              />
            </div>
          );
        })}

        <div className="tavern-matrix-col-actions">
          {(() => {
            const promptOverride = promptOverrides?.[row.promptId];
            const emphasized = isHighPriorityNovelizeRow(row);
            return (
              <>
                <Button
                  appearance={emphasized ? 'secondary' : 'subtle'}
                  size="small"
                  icon={<FluentIcon name="sparkle" />}
                  className={emphasized ? 'tavern-novelize-btn--emphasized' : undefined}
                  onClick={() => onOpenNovelizer(row.promptId)}
                  data-testid={`tavern-novelize-prompt-${row.promptId}`}
                >
                  {t('tavernCompat.matrix.novelizeBtn')}
                </Button>
                {promptOverride ? (
                  <div className="tavern-matrix-override-meta">
                    <Badge
                      appearance="tint"
                      color="brand"
                      size="small"
                      data-testid={`tavern-prompt-override-badge-${row.promptId}`}
                    >
                      {getTavernPromptOverrideBadgeLabel(t, promptOverride)}
                    </Badge>
                    <Button
                      appearance="subtle"
                      size="small"
                      icon={<FluentIcon name="undo" />}
                      disabled={disabled}
                      onClick={() => void onRevertPromptOverride(row.promptId)}
                      data-testid={`tavern-revert-override-${row.promptId}`}
                    >
                      {t('tavernCompat.novelizer.revertBtn')}
                    </Button>
                  </div>
                ) : null}
              </>
            );
          })()}
        </div>
      </div>
    ),
    [
      disabled,
      onDeriveExcerpt,
      onOpenNovelizer,
      onResetDefault,
      onRevertPromptOverride,
      onSaveOverride,
      overrideMap,
      promptOverrides,
      t,
    ],
  );

  return (
    <div ref={matrixScrollRef} className="tavern-matrix-scroll" data-testid="tavern-matrix-scroll">
      <div className="tavern-matrix-table">
        <div className="tavern-matrix-header">
          <div className="tavern-matrix-header__corner">
            {t('tavernCompat.matrix.promptColumnHeader')}
          </div>
          {TAVERN_ROLE_ORDER.map((role) => (
            <div key={role} className="tavern-matrix-header__role">
              <Tooltip label={getTavernRoleTooltip(t, role)}>
                <span>{getTavernRoleLabel(t, role)}</span>
              </Tooltip>
            </div>
          ))}
          <div className="tavern-matrix-header__actions">
            {t('tavernCompat.matrix.actionsColumnHeader')}
          </div>
        </div>
        <VirtualList
          items={rows}
          getItemKey={(row) => row.promptId}
          estimateSize={64}
          threshold={30}
          overscan={6}
          scrollElementRef={matrixScrollRef}
          renderItem={(row) => renderMatrixRow(row)}
        />
      </div>
    </div>
  );
}
