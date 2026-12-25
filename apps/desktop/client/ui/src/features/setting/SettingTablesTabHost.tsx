import { lazy, Suspense, useEffect, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { Button, FluentIcon } from '../../shared/components/fluent';
import { useAppStore } from '../../shared/store/appStore';
import { useWorldStateStore } from '../../shared/store/worldStateStore';
import { notifySandboxReadonly } from '../tour/sandboxGuard';

const LazyWorldSystemTablesView = lazy(() =>
  Promise.all([
    import('../world-state/WorldSystemTablesView'),
    import('../world-state/world-state.css'),
  ]).then(([mod]) => ({
    default: mod.WorldSystemTablesView,
  })),
);

export interface SettingTablesTabHostProps {
  panelId: string;
  labelledBy: string;
  isSandboxShowcase: boolean;
  resolvedLocale: string;
  t: (key: string, vars?: Record<string, string | number>) => string;
}

/** Wide-screen host for custom world system tables inside SettingPage (`tables` tab). */
export function SettingTablesTabHost({
  panelId,
  labelledBy,
  isSandboxShowcase,
  resolvedLocale,
  t,
}: SettingTablesTabHostProps) {
  const [createTableTrigger, setCreateTableTrigger] = useState(0);
  const projectPath = useAppStore((s) => s.currentProject?.path);
  const { loading, selectedTableId, asOfT, loadWorldCustomTables, loadWorldCustomTableDetail } =
    useWorldStateStore(
      useShallow((s) => ({
        loading: s.worldCustomTablesLoading,
        selectedTableId: s.selectedCustomTableId,
        asOfT: s.worldCustomTableAsOfT,
        loadWorldCustomTables: s.loadWorldCustomTables,
        loadWorldCustomTableDetail: s.loadWorldCustomTableDetail,
      })),
    );

  useEffect(() => {
    if (projectPath) void loadWorldCustomTables();
  }, [projectPath, loadWorldCustomTables]);

  return (
    <div className="setting-tables-host" data-testid="setting-tables-workspace">
      <div className="setting-tables-toolbar">
        <Button
          size="small"
          appearance={isSandboxShowcase ? 'secondary' : 'primary'}
          disabledFocusable={isSandboxShowcase || undefined}
          icon={<FluentIcon name="add" />}
          data-testid="setting-tables-create-btn"
          aria-disabled={isSandboxShowcase || undefined}
          onClick={() => {
            if (isSandboxShowcase) {
              notifySandboxReadonly(resolvedLocale);
              return;
            }
            setCreateTableTrigger((n) => n + 1);
          }}
        >
          {t('worldState.systemTables.createTable')}
        </Button>
        <Button
          size="small"
          appearance="subtle"
          icon={<FluentIcon name="refresh" />}
          data-testid="setting-tables-refresh-btn"
          disabled={loading}
          onClick={() => {
            void loadWorldCustomTables(true);
            if (selectedTableId) void loadWorldCustomTableDetail(selectedTableId, asOfT, true);
          }}
        >
          {t('worldState.refresh')}
        </Button>
      </div>
      <div className="setting-tables-body">
        <Suspense fallback={null}>
          <LazyWorldSystemTablesView
            t={t}
            panelId={panelId}
            labelledBy={labelledBy}
            externalCreateTrigger={createTableTrigger}
            isSandboxShowcase={isSandboxShowcase}
            locale={resolvedLocale}
          />
        </Suspense>
      </div>
    </div>
  );
}
