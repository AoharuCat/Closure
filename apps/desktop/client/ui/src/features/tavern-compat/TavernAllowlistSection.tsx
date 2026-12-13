import { useCallback } from 'react';
import type { TavernDomainAllowlistEntry } from '@closure/shared-contracts';
import { tavernResolveAllowlist } from '../../shared/api/tavernCompatApi';
import { Badge, Button, FluentIcon } from '../../shared/components/fluent';
import { SettingsExpander } from '../../shared/components/settings/SettingsCard';
import { EmptyState, requestConfirm, showAppToast } from '../../shared/components/shells';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { getTavernErrorMessage } from './tavernCompatI18n';

export interface TavernAllowlistSectionProps {
  projectPath: string | null;
  isSandboxShowcase: boolean;
  allowlistEntries: readonly TavernDomainAllowlistEntry[];
  scriptNameById: ReadonlyMap<string, string>;
  onReloadAllowlist: (projectPath: string | null) => Promise<unknown>;
}

export function TavernAllowlistSection({
  projectPath,
  isSandboxShowcase,
  allowlistEntries,
  scriptNameById,
  onReloadAllowlist,
}: TavernAllowlistSectionProps) {
  const locale = useAppStore((s) => s.resolvedLocale ?? 'zh-CN');
  const { t } = useI18n(locale);

  const handleRevokeAllowlist = useCallback(
    async (entryId: string, scriptId: string, hostname: string) => {
      if (isSandboxShowcase) return;
      const scriptName = scriptNameById.get(scriptId) ?? scriptId;
      const confirmed = await requestConfirm({
        title: t('tavernCompat.allowlist.revokeConfirmTitle'),
        message: t('tavernCompat.allowlist.revokeConfirmDesc', {
          script: scriptName,
          hostname,
        }),
        confirmLabel: t('tavernCompat.allowlist.revokeBtn'),
        cancelLabel: t('tavernCompat.presets.cancel'),
        variant: 'warning',
      });
      if (!confirmed) return;
      const res = await tavernResolveAllowlist({
        action: 'revoke',
        entryId,
        ...(projectPath ? { projectPath } : {}),
      });
      if (!res.ok) {
        showAppToast({ level: 'error', message: getTavernErrorMessage(t, res.code, res.error) });
        return;
      }
      await onReloadAllowlist(projectPath);
    },
    [isSandboxShowcase, onReloadAllowlist, projectPath, scriptNameById, t],
  );

  return (
    <SettingsExpander
      defaultExpanded={false}
      icon={<FluentIcon name="globe" />}
      header={t('tavernCompat.allowlist.sectionTitle')}
      data-testid="tavern-allowlist-expander"
    >
      {allowlistEntries.length === 0 ? (
        <EmptyState
          decorated={false}
          size="compact"
          iconName="globe"
          title={t('tavernCompat.allowlist.emptyTitle')}
          description={t('tavernCompat.allowlist.emptyDesc')}
        />
      ) : (
        <div className="closure-surface">
          {allowlistEntries.map((entry) => {
            const decisionBadge =
              entry.decision === 'allow_permanent'
                ? {
                    color: 'success' as const,
                    key: 'tavernCompat.allowlist.decisionAllowPermanent',
                  }
                : entry.decision === 'deny_permanent'
                  ? {
                      color: 'danger' as const,
                      key: 'tavernCompat.allowlist.decisionDenyPermanent',
                    }
                  : {
                      color: 'informative' as const,
                      key: 'tavernCompat.allowlist.decisionAllowOnce',
                    };
            return (
              <div key={entry.id} className="tavern-allowlist-row">
                <span className="closure-truncate">
                  {scriptNameById.get(entry.scriptId) ?? entry.scriptId}
                </span>
                <span className="closure-mono closure-truncate">{entry.hostname}</span>
                <span className="closure-chip">
                  {entry.projectId === '*'
                    ? t('tavernCompat.allowlist.scopeGlobal')
                    : t('tavernCompat.allowlist.scopeProject')}
                </span>
                <Badge appearance="tint" color={decisionBadge.color} size="small">
                  {t(decisionBadge.key)}
                </Badge>
                <Button
                  appearance="subtle"
                  size="small"
                  disabled={isSandboxShowcase}
                  onClick={() =>
                    void handleRevokeAllowlist(entry.id, entry.scriptId, entry.hostname)
                  }
                  data-testid={`tavern-allowlist-revoke-${entry.id}`}
                >
                  {t('tavernCompat.allowlist.revokeBtn')}
                </Button>
              </div>
            );
          })}
        </div>
      )}
    </SettingsExpander>
  );
}
