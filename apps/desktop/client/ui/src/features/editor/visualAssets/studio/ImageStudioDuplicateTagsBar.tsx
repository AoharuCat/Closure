import { useMemo } from 'react';
import {
  deduplicateSections,
  detectSectionDuplicates,
  type DuplicateSectionInput,
} from '@closure/novelai-core/duplicateTags';
import { Button } from '../../../../shared/components/fluent';

export interface ImageStudioDuplicateTagsBarProps {
  sections: readonly DuplicateSectionInput[];
  onApplyDeduplicated: (results: ReadonlyMap<string, string>, removedCount: number) => void;
  t: (key: string, vars?: Record<string, string | number>) => string;
}

/**
 * Inline Duplicate Tag Indicator & One-Click Deduplicator (`ImageStudioDuplicateTagsBar`):
 * - Uses `@closure/novelai-core/duplicateTags` per section (base positive, base negative, character DNA)
 * - Highlights redundant tags with dashed border chips and marks weight conflicts without deleting them
 */
export function ImageStudioDuplicateTagsBar({
  sections,
  onApplyDeduplicated,
  t,
}: ImageStudioDuplicateTagsBarProps) {
  const reports = useMemo(() => detectSectionDuplicates(sections), [sections]);

  const totalRemovable = reports.reduce((sum, r) => sum + r.removableCount, 0);
  const totalConflicts = reports.reduce((sum, r) => sum + r.conflictCount, 0);
  const allDups = reports.flatMap((r) => r.duplicates);

  if (totalRemovable === 0 && totalConflicts === 0) return null;

  const summaryText =
    totalRemovable > 0 && totalConflicts > 0
      ? t('imageStudio.workbench.dedup.summaryWithConflict', {
          removable: totalRemovable,
          conflicts: totalConflicts,
        })
      : totalRemovable > 0
        ? t('imageStudio.workbench.dedup.summary', { removable: totalRemovable })
        : t('imageStudio.workbench.dedup.conflictsOnly', { conflicts: totalConflicts });

  const handleClean = () => {
    const res = deduplicateSections(sections);
    const cleanedMap = new Map<string, string>();
    for (const sec of res.sections) {
      if (typeof sec.text === 'string') cleanedMap.set(sec.sectionId, sec.text);
    }
    onApplyDeduplicated(cleanedMap, res.totalRemoved);
  };

  return (
    <div className="vs-dedup-bar" data-testid="vs-duplicate-tags-bar">
      <div className="vs-row-between">
        <span className="vs-muted">{summaryText}</span>
        {totalRemovable > 0 && (
          <Button
            size="small"
            appearance="secondary"
            data-testid="vs-dedup-clean-btn"
            onClick={handleClean}
          >
            {t('imageStudio.workbench.dedup.cleanBtn')}
          </Button>
        )}
      </div>
      <div className="vs-row vs-compact-row">
        {allDups.slice(0, 12).map((dup, idx) => (
          <span
            key={`${dup.sectionId}-${dup.key}-${idx}`}
            className={
              dup.kind === 'redundant'
                ? 'vs-dedup-chip vs-dedup-chip--redundant'
                : 'vs-dedup-chip vs-dedup-chip--conflict'
            }
          >
            {`${dup.tag} · ${t(
              dup.kind === 'redundant'
                ? 'imageStudio.workbench.dedup.redundantTag'
                : 'imageStudio.workbench.dedup.conflictTag',
            )}`}
          </span>
        ))}
      </div>
    </div>
  );
}
