import './agent-multimodal.css';
import { useMemo } from 'react';
import { Badge } from '../../shared/components/fluent';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { AgentFluentIcon } from './fluentAgentIcons';
import { toolDomainLabel, toolLabel, toolPresentation } from './toolMeta';
import type { DiscoverToolsCatalogItem, DiscoverToolsData } from './discoverToolsParser';

interface DomainGroup {
  readonly domain: string;
  readonly items: DiscoverToolsCatalogItem[];
}

function groupCatalogByDomain(items: readonly DiscoverToolsCatalogItem[]): DomainGroup[] {
  const groups = new Map<string, DiscoverToolsCatalogItem[]>();
  for (const item of items) {
    const key = item.domain || 'workflow_git';
    const list = groups.get(key);
    if (list) {
      list.push(item);
    } else {
      groups.set(key, [item]);
    }
  }
  return Array.from(groups.entries()).map(([domain, groupItems]) => ({
    domain,
    items: groupItems,
  }));
}

export function DiscoverToolsDetail({ data }: { data: DiscoverToolsData }) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const { t } = useI18n(resolvedLocale);

  const catalogGroups = useMemo(() => groupCatalogByDomain(data.catalogItems), [data.catalogItems]);

  const sepRaw = t('agent.discoverTools.listSeparator');
  const sep = sepRaw === 'agent.discoverTools.listSeparator' ? ', ' : sepRaw;

  const hasContextStrip = Boolean(data.domain || data.query);
  const hasNotices = data.rejectedLegacyIds.length > 0 || data.unknownIds.length > 0;
  const hasAnySection = data.expandedItems.length > 0 || data.catalogItems.length > 0 || hasNotices;

  return (
    <div className="agent-discover-detail" data-testid="agent-discover-tools-detail">
      {hasContextStrip && (
        <div className="agent-discover-context" data-testid="agent-discover-tools-context">
          {data.domain && (
            <span className="agent-discover-chip agent-discover-chip--neutral">
              {t('agent.discoverTools.scopeLabel', {
                domain: toolDomainLabel(data.domain, t),
              })}
            </span>
          )}
          {data.query && (
            <span className="agent-discover-chip agent-discover-chip--accent">
              {t('agent.discoverTools.queryLabel', { query: data.query })}
            </span>
          )}
        </div>
      )}

      {data.expandedItems.length > 0 && (
        <section className="agent-discover-section" data-testid="agent-discover-tools-enabled">
          <div className="agent-discover-section-head">
            <AgentFluentIcon
              name="check_circle"
              className="agent-discover-section-icon agent-discover-section-icon--enabled"
            />
            <span className="agent-discover-section-title">
              {t('agent.discoverTools.enabledSectionTitle', { count: data.expandedItems.length })}
            </span>
          </div>
          <ul className="agent-discover-enabled-list">
            {data.expandedItems.map((item) => {
              const { icon } = toolPresentation(item.id);
              const friendlyName = toolLabel(item.id, t);
              const description =
                item.id === 'discover_tools'
                  ? t('agent.discoverTools.selfSummary')
                  : item.description;
              return (
                <li key={item.id} className="agent-discover-enabled-item">
                  <div className="agent-discover-item-top">
                    <AgentFluentIcon name={icon} className="agent-discover-item-icon" />
                    <span className="agent-discover-item-name">{friendlyName}</span>
                    {item.domain && (
                      <Badge
                        size="small"
                        appearance="tint"
                        color="informative"
                        className="agent-discover-domain-badge"
                      >
                        {toolDomainLabel(item.domain, t)}
                      </Badge>
                    )}
                  </div>
                  {description && <p className="agent-discover-item-desc">{description}</p>}
                </li>
              );
            })}
          </ul>
        </section>
      )}

      {catalogGroups.length > 0 && (
        <section className="agent-discover-section" data-testid="agent-discover-tools-catalog">
          <div className="agent-discover-section-head">
            <AgentFluentIcon name="extension" className="agent-discover-section-icon" />
            <span className="agent-discover-section-title">
              {t('agent.discoverTools.catalogSectionTitle', { count: data.catalogItems.length })}
            </span>
          </div>
          <div className="agent-discover-groups">
            {catalogGroups.map((group) => (
              <div key={group.domain} className="agent-discover-domain-group">
                <div className="agent-discover-domain-heading">
                  <span className="agent-discover-domain-name">
                    {toolDomainLabel(group.domain, t)}
                  </span>
                  <span className="agent-discover-domain-count">
                    {t('agent.discoverTools.domainGroupCount', { count: group.items.length })}
                  </span>
                </div>
                <ul className="agent-discover-catalog-list">
                  {group.items.map((item) => {
                    const { icon } = toolPresentation(item.id);
                    const friendlyName = toolLabel(item.id, t);
                    const summary =
                      item.id === 'discover_tools'
                        ? t('agent.discoverTools.selfSummary')
                        : item.summary;
                    const showSummary = summary.length > 0 && summary !== friendlyName;
                    return (
                      <li key={item.id} className="agent-discover-catalog-item">
                        <AgentFluentIcon name={icon} className="agent-discover-item-icon" />
                        <div className="agent-discover-catalog-text">
                          <span className="agent-discover-item-name">{friendlyName}</span>
                          {showSummary && (
                            <span className="agent-discover-catalog-desc">{summary}</span>
                          )}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              </div>
            ))}
          </div>
        </section>
      )}

      {hasNotices && (
        <div className="agent-discover-notices" data-testid="agent-discover-tools-notices">
          {data.rejectedLegacyIds.length > 0 && (
            <div className="agent-discover-notice">
              {t('agent.discoverTools.rejectedLegacyNotice', {
                tools: data.rejectedLegacyIds.map((id) => toolLabel(id, t)).join(sep),
              })}
            </div>
          )}
          {data.unknownIds.length > 0 && (
            <div className="agent-discover-notice agent-discover-notice--warn">
              {t('agent.discoverTools.unknownToolsNotice', {
                tools: data.unknownIds.join(sep),
              })}
            </div>
          )}
        </div>
      )}

      {!hasAnySection && (
        <p className="agent-discover-empty" data-testid="agent-discover-tools-empty">
          {data.catalogCount > 0
            ? t('agent.discoverTools.catalogCountFallback', { count: data.catalogCount })
            : t('agent.discoverTools.emptyNotice')}
        </p>
      )}
    </div>
  );
}
