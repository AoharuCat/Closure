import { Badge, FluentIcon } from '../../shared/components/fluent';
import { Collapsible } from '../../shared/components/Collapsible';
import { PanelShell } from '../../shared/components/panel';
import type { ChapterCasConflictResponse } from '../../shared/store/chapterCasSaveHelper';

export interface CasMergePreviewPanelProps {
  conflict: ChapterCasConflictResponse;
  t: (key: string, vars?: Record<string, string | number>) => string;
}

export function CasMergePreviewPanel({ conflict, t }: CasMergePreviewPanelProps) {
  const preview = conflict.mergePreview;
  if (!preview) return null;

  const hasOverlap = preview.hasConflict || preview.conflictCount > 0;
  const hasLocked = preview.hasLockedViolation;

  return (
    <PanelShell
      surface="layer"
      data-testid="cas-merge-preview-panel"
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 'var(--space-xs)',
        padding: 'var(--space-sm) var(--space-md)',
        borderTop: '1px solid var(--colorNeutralStroke2)',
        background: 'var(--colorNeutralBackground2)',
        fontSize: 'var(--fontSizeBase200)',
      }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          flexWrap: 'wrap',
          gap: 'var(--space-xs)',
        }}
      >
        <Badge
          appearance="tint"
          size="small"
          color={hasOverlap || hasLocked ? 'danger' : 'success'}
          data-testid="cas-merge-strategy-badge"
        >
          {hasOverlap
            ? t('writing.cas.overlapCountBadge', { count: preview.conflictCount })
            : t('writing.cas.cleanMergeBadge', { count: preview.autoMergedHunkCount })}
        </Badge>
        {hasLocked ? (
          <Badge appearance="tint" size="small" color="warning" data-testid="cas-locked-badge">
            <FluentIcon name="shield" filled width={12} height={12} />{' '}
            {t('writing.cas.lockedViolationBadge')}
          </Badge>
        ) : null}
      </div>

      {preview.conflicts.length > 0 ? (
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 'var(--space-xs)',
          }}
        >
          {preview.conflicts.slice(0, 6).map((win) => (
            <div
              key={win.index}
              data-testid={`cas-conflict-window-${win.index}`}
              style={{
                display: 'flex',
                flexDirection: 'column',
                gap: '2px',
                padding: 'var(--space-xs) var(--space-sm)',
                borderRadius: 'var(--borderRadiusMedium)',
                border: '1px solid var(--colorNeutralStroke2)',
                background: 'var(--colorNeutralBackground1)',
              }}
            >
              <strong style={{ fontWeight: 600 }}>
                {t('writing.cas.conflictWindowTitle', { index: win.index + 1 })}
                {win.locked ? ` · ${t('writing.cas.lockedRegionTag')}` : ''}
              </strong>
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))',
                  gap: 'var(--space-xs)',
                }}
              >
                <div>
                  <div style={{ color: 'var(--colorNeutralForeground3)' }}>
                    {t('writing.cas.localExcerptLabel')}
                  </div>
                  <pre
                    style={{
                      margin: 0,
                      whiteSpace: 'pre-wrap',
                      overflowWrap: 'anywhere',
                      fontFamily: 'var(--font-mono)',
                      fontSize: 'var(--fontSizeBase200)',
                    }}
                  >
                    {win.branchExcerpt || t('writing.cas.emptyExcerpt')}
                  </pre>
                </div>
                <div>
                  <div style={{ color: 'var(--colorNeutralForeground3)' }}>
                    {t('writing.cas.diskExcerptLabel')}
                  </div>
                  <pre
                    style={{
                      margin: 0,
                      whiteSpace: 'pre-wrap',
                      overflowWrap: 'anywhere',
                      fontFamily: 'var(--font-mono)',
                      fontSize: 'var(--fontSizeBase200)',
                    }}
                  >
                    {win.mainExcerpt || t('writing.cas.emptyExcerpt')}
                  </pre>
                </div>
              </div>
            </div>
          ))}
        </div>
      ) : null}

      <Collapsible
        header={t('writing.cas.mergedPreviewToggle')}
        defaultOpen={!hasOverlap && preview.mergedText.length <= 2000}
      >
        <pre
          data-testid="cas-merged-text-preview"
          style={{
            margin: 0,
            maxHeight: 220,
            overflow: 'auto',
            padding: 'var(--space-xs) var(--space-sm)',
            borderRadius: 'var(--borderRadiusMedium)',
            border: '1px solid var(--colorNeutralStroke2)',
            background: 'var(--colorNeutralBackground1)',
            whiteSpace: 'pre-wrap',
            overflowWrap: 'anywhere',
            fontFamily: 'var(--font-mono)',
            fontSize: 'var(--fontSizeBase200)',
          }}
        >
          {preview.mergedText}
        </pre>
      </Collapsible>
    </PanelShell>
  );
}

export default CasMergePreviewPanel;
