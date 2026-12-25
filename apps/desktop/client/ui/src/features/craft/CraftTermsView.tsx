/**
 * 词表管理视图（E10.2b W5，design §3——两级词表的人审面）。
 *
 * 待并词表（status='pending'——AI 归类词表外命中的提案，flomo「积累后再整理」）：核准
 * （→active）/ 归并（→merged + 挂卡改指目标词目、category 跟随、movedCardCount 反馈）。
 * 全部词目（active 呈现 + merged 留痕箭头——审计回看；大类受控 13 类不在此编辑——
 * shared-contracts 常量单源）。
 */
import { useState } from 'react';
import type { CraftTerm } from '@closure/shared-contracts';
import { Button, FluentIcon, Select } from '../../shared/components/fluent';
import { PanelLoading } from '../../shared/components/panel';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { useCraftStore } from '../../shared/store/craftStore';
import { useToastStore } from '../../shared/store/toastStore';

export function CraftTermsView({ searchQuery = '' }: { searchQuery?: string } = {}) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const { t } = useI18n(resolvedLocale);
  const terms = useCraftStore((s) => s.craftTerms);
  const termsLoading = useCraftStore((s) => s.craftTermsLoading);
  const approveCraftTerm = useCraftStore((s) => s.approveCraftTerm);
  const mergeCraftTerm = useCraftStore((s) => s.mergeCraftTerm);
  const showToast = useToastStore((s) => s.showToast);
  /** 每个待并词目的归并目标选择（termId → target termId；空 = 未选）。 */
  const [mergeTargets, setMergeTargets] = useState<Record<string, string>>({});

  const normalizedQuery = searchQuery.trim().toLowerCase();
  const visibleTerms = normalizedQuery
    ? terms.filter(
        (x) =>
          x.name.toLowerCase().includes(normalizedQuery) ||
          x.category.toLowerCase().includes(normalizedQuery) ||
          x.termId.toLowerCase().includes(normalizedQuery),
      )
    : terms;

  const pendingTerms = visibleTerms.filter((x) => x.status === 'pending');
  const activeTerms = visibleTerms.filter((x) => x.status === 'active');
  const mergedTerms = visibleTerms.filter((x) => x.status === 'merged');
  const allActiveTerms = terms.filter((x) => x.status === 'active');

  const termById = (id: string): CraftTerm | undefined => terms.find((x) => x.termId === id);

  const handleApprove = async (term: CraftTerm) => {
    try {
      const result = await approveCraftTerm(term.termId);
      if (result.ok) {
        showToast(t('craft.toast.termApproved', { name: term.name }), 'success');
      } else {
        showToast(
          t('craft.toast.termFailed', { message: result.message ?? result.error }),
          'error',
        );
      }
    } catch (err) {
      showToast(
        t('craft.toast.termFailed', { message: err instanceof Error ? err.message : String(err) }),
        'error',
      );
    }
  };

  const handleMerge = async (term: CraftTerm) => {
    const target = mergeTargets[term.termId];
    if (target === undefined || target.length === 0) return;
    try {
      const result = await mergeCraftTerm(term.termId, target);
      if (result.ok) {
        showToast(
          t('craft.toast.termMerged', { name: term.name, count: result.movedCardCount }),
          'success',
        );
        setMergeTargets((prev) => {
          const next = { ...prev };
          delete next[term.termId];
          return next;
        });
      } else {
        showToast(
          t('craft.toast.termFailed', { message: result.message ?? result.error }),
          'error',
        );
      }
    } catch (err) {
      showToast(
        t('craft.toast.termFailed', { message: err instanceof Error ? err.message : String(err) }),
        'error',
      );
    }
  };

  return (
    <div className="materials-listwrap">
      {/* ── 待并词表（pending 提案——核准/归并两动作）── */}
      <div className="craft-grouphead">
        <FluentIcon name="link" className="craft-grouphead-icon" />
        <span className="craft-grouphead-name">
          {t('craft.terms.pendingTitle', { count: pendingTerms.length })}
        </span>
      </div>
      {/* W7b：加载 / 空 → 共享 PanelLoading / PanelEmpty（提示态不加星芒）；词目行装进
          `.materials-list` 卡片容器。 */}
      {termsLoading && terms.length === 0 && (
        <PanelLoading className="materials-state" rows={3} label={t('craft.list.loading')} />
      )}
      {pendingTerms.length === 0 && !termsLoading && (
        <div className="craft-terms-empty-inline" data-craft-empty="terms">
          <FluentIcon name="check" />
          <span>{t('craft.terms.pendingEmpty')}</span>
        </div>
      )}
      {pendingTerms.length > 0 && (
        <div className="materials-list craft-grouplist">
          {pendingTerms.map((term) => (
            <div key={term.termId} className="craft-term-row" data-craft-pending-term={term.termId}>
              <div className="craft-term-identity">
                <span className="materials-name">{term.name}</span>
                <span className="materials-chip materials-chip--muted">
                  {t(`craft.category.${term.category}`)}
                </span>
              </div>
              <div className="craft-term-actions">
                <Button
                  type="button"
                  size="small"
                  appearance="primary"
                  className="materials-browsebtn"
                  onClick={() => {
                    void handleApprove(term);
                  }}
                  data-craft-action="term-approve"
                >
                  {t('craft.terms.approve')}
                </Button>
                <Select
                  className="materials-form-select"
                  aria-label={t('craft.terms.mergeTargetPlaceholder')}
                  value={mergeTargets[term.termId] ?? ''}
                  onChange={(e) =>
                    setMergeTargets((prev) => ({ ...prev, [term.termId]: e.target.value }))
                  }
                  data-craft-term-target={term.termId}
                >
                  <option value="">{t('craft.terms.mergeTargetPlaceholder')}</option>
                  {allActiveTerms
                    .filter((x) => x.termId !== term.termId)
                    .map((x) => (
                      <option key={x.termId} value={x.termId}>
                        {x.name}·{t(`craft.category.${x.category}`)}
                      </option>
                    ))}
                </Select>
                <Button
                  type="button"
                  size="small"
                  appearance="secondary"
                  className="materials-browsebtn"
                  disabled={(mergeTargets[term.termId] ?? '').length === 0}
                  onClick={() => {
                    void handleMerge(term);
                  }}
                  data-craft-action="term-merge"
                >
                  {t('craft.terms.merge')}
                </Button>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* ── 全部词目（active 呈现 + merged 留痕）── */}
      <div className="craft-grouphead">
        <FluentIcon name="book" className="craft-grouphead-icon" />
        <span className="craft-grouphead-name">
          {t('craft.terms.allTitle', { count: activeTerms.length })}
        </span>
      </div>
      {activeTerms.length + mergedTerms.length > 0 && (
        <div className="materials-list craft-grouplist">
          {[...activeTerms, ...mergedTerms].map((term) => (
            <div key={term.termId} className="craft-term-row">
              <div className="craft-term-identity">
                <span className="materials-name">{term.name}</span>
                <span className="materials-chip materials-chip--muted">
                  {t(`craft.category.${term.category}`)}
                </span>
              </div>
              <div className="materials-cell">
                {term.status === 'merged' && term.mergedInto !== null && (
                  <span className="materials-chip">
                    {t('craft.terms.mergedInto', {
                      target: termById(term.mergedInto)?.name ?? term.mergedInto,
                    })}
                  </span>
                )}
                {term.status === 'pending' && (
                  <span className="materials-badge materials-badge--amber">
                    {t('craft.terms.pendingSuffix')}
                  </span>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
