import { useMemo, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type { CustomWorldTableDef, CustomWorldTableSummary } from '@closure/shared-contracts';
import { Button, FluentIcon, Input } from '../../../shared/components/fluent';
import { CopyIconButton } from '../../../shared/components/motion';
import { useToastStore } from '../../../shared/store/toastStore';
import { useWorldStateStore } from '../../../shared/store/worldStateStore';
import { notifySandboxReadonly } from '../../tour/sandboxGuard';
import { WorldSystemTablesView } from '../WorldSystemTablesView';
import type { Translate } from '../worldLabels';
import { QuickShorthandTableDialog } from './QuickShorthandTableDialog';
import { formatTableShorthandLine } from './shorthandPreview';

export interface TablesWorkbenchTabProps {
  panelId: string;
  labelledBy: string;
  isSandboxShowcase: boolean;
  resolvedLocale: string;
  t: Translate;
}

type GroupKey = 'rule_tracker' | 'attribute_sheet' | 'faction_economy' | 'other';

function classifyTableGroup(tb: CustomWorldTableSummary): GroupKey {
  const cat = tb.def.category;
  if (cat === 'rule_tracker') return 'rule_tracker';
  if (cat === 'attribute_sheet' || cat === 'system_panel') return 'attribute_sheet';
  if (cat === 'faction_economy' || cat === 'inventory_ledger') return 'faction_economy';
  return 'other';
}

export function TablesWorkbenchTab({
  panelId,
  labelledBy,
  isSandboxShowcase,
  resolvedLocale,
  t,
}: TablesWorkbenchTabProps) {
  const [search, setSearch] = useState('');
  const [shorthandOpen, setShorthandOpen] = useState(false);
  const [createTrigger, setCreateTrigger] = useState(0);
  const showToast = useToastStore((s) => s.showToast);

  const {
    tables,
    selectedTableId,
    detail,
    mutating,
    selectCustomWorldTable,
    upsertWorldCustomTable,
  } = useWorldStateStore(
    useShallow((s) => ({
      tables: s.worldCustomTables,
      selectedTableId: s.selectedCustomTableId,
      detail: s.worldCustomTableDetail,
      mutating: s.worldCustomTableMutating,
      selectCustomWorldTable: s.selectCustomWorldTable,
      upsertWorldCustomTable: s.upsertWorldCustomTable,
    })),
  );

  const groups = useMemo(() => {
    const q = search.trim().toLowerCase();
    const map: Record<GroupKey, CustomWorldTableSummary[]> = {
      rule_tracker: [],
      attribute_sheet: [],
      faction_economy: [],
      other: [],
    };
    for (const tb of tables) {
      if (q && !tb.def.name.toLowerCase().includes(q) && !tb.tableId.toLowerCase().includes(q))
        continue;
      map[classifyTableGroup(tb)].push(tb);
    }
    return [
      {
        key: 'rule_tracker',
        label: t('worldSandbox.tables.groupRuleTracker'),
        items: map.rule_tracker,
      },
      {
        key: 'attribute_sheet',
        label: t('worldSandbox.tables.groupAttributeSheet'),
        items: map.attribute_sheet,
      },
      {
        key: 'faction_economy',
        label: t('worldSandbox.tables.groupFaction'),
        items: map.faction_economy,
      },
      { key: 'other', label: t('worldSandbox.tables.groupOther'), items: map.other },
    ] as const;
  }, [tables, search, t]);

  const activeShorthandLine = useMemo(() => {
    if (!detail?.def) return '';
    return formatTableShorthandLine(detail.def);
  }, [detail?.def]);

  const handleQuickCreate = async (schema: CustomWorldTableDef) => {
    if (isSandboxShowcase) {
      notifySandboxReadonly(resolvedLocale);
      return;
    }
    try {
      await upsertWorldCustomTable(schema);
      selectCustomWorldTable(schema.tableId);
      showToast(t('worldState.systemTables.tableSaved', { name: schema.name }), 'success');
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      showToast(message, 'error');
      throw err;
    }
  };

  return (
    <div className="ws-tables-split" data-testid="world-sandbox-tables">
      <aside className="ws-tables-nav">
        <div className="ws-tables-nav__actions">
          <Button
            size="small"
            appearance={isSandboxShowcase ? 'secondary' : 'primary'}
            icon={<FluentIcon name="sparkle" />}
            data-testid="world-tables-quick-shorthand-btn"
            onClick={() => setShorthandOpen(true)}
          >
            {t('worldSandbox.tables.quickShorthandBtn')}
          </Button>
          <Button
            size="small"
            appearance="secondary"
            icon={<FluentIcon name="add" />}
            onClick={() => {
              if (isSandboxShowcase) {
                notifySandboxReadonly(resolvedLocale);
                return;
              }
              setCreateTrigger((n) => n + 1);
            }}
          >
            {t('worldSandbox.tables.detailDesignerBtn')}
          </Button>
        </div>

        <Input
          size="small"
          contentBefore={<FluentIcon name="search" />}
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder={t('worldSandbox.tables.listSearchPlaceholder')}
        />

        {groups.map((grp) => (
          <div key={grp.key} style={{ display: 'flex', flexDirection: 'column', gap: '2px' }}>
            <div className="ws-tables-group-title">
              {grp.label} ({grp.items.length})
            </div>
            {grp.items.map((tb) => {
              const active = tb.tableId === selectedTableId;
              return (
                <Button
                  key={tb.tableId}
                  size="small"
                  appearance="subtle"
                  className={`ws-tables-item${active ? ' ws-tables-item--active' : ''}`}
                  onClick={() => selectCustomWorldTable(tb.tableId)}
                >
                  <div
                    style={{
                      display: 'flex',
                      flexDirection: 'column',
                      alignItems: 'flex-start',
                      minWidth: 0,
                      width: '100%',
                    }}
                  >
                    <span
                      style={{
                        fontWeight: active ? 600 : 500,
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                        maxWidth: '100%',
                      }}
                    >
                      {tb.def.name}
                    </span>
                    <span
                      className="ws-card__muted ws-tabular"
                      style={{ fontSize: 'var(--fontSizeBase100, 11px)' }}
                    >
                      {t('worldState.systemTables.locationView.rowsCount', {
                        count: tb.rowCount,
                      })}
                      {tb.def.spatialBinding ? ` · ${t('worldSandbox.tables.spatialLinked')}` : ''}
                    </span>
                  </div>
                </Button>
              );
            })}
          </div>
        ))}
      </aside>

      <div className="ws-tables-main">
        <div className="ws-tables-embed">
          <WorldSystemTablesView
            t={t}
            panelId={panelId}
            labelledBy={labelledBy}
            externalCreateTrigger={createTrigger}
            isSandboxShowcase={isSandboxShowcase}
            hideSandboxBanner
            embeddedInWorkbench
            locale={resolvedLocale}
            headerExtra={
              activeShorthandLine ? (
                <CopyIconButton
                  text={activeShorthandLine}
                  label={t('worldSandbox.tables.shorthandSectionCopy')}
                  copiedLabel={t('worldSandbox.tables.shorthandCopied')}
                />
              ) : undefined
            }
          />
        </div>
      </div>

      <QuickShorthandTableDialog
        open={shorthandOpen}
        onClose={() => setShorthandOpen(false)}
        busy={mutating}
        isSandboxShowcase={isSandboxShowcase}
        onCreate={handleQuickCreate}
        t={t}
      />
    </div>
  );
}
