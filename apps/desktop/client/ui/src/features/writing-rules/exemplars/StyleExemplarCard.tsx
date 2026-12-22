import type { StyleExemplarItem } from '@closure/shared-contracts';
import { Badge, Button, FluentIcon, ToggleButton } from '../../../shared/components/fluent';
import { SpringCollapse } from '../../../shared/components/motion';
import './styleExemplars.css';

export interface StyleExemplarCardProps {
  item: StyleExemplarItem;
  expanded: boolean;
  canPickFromMaterial: boolean;
  readOnly?: boolean;
  onToggleExpand: (id: string) => void;
  onTogglePin?: (id: string, nextPinned: boolean) => void;
  onReplace?: (item: StyleExemplarItem) => void;
  onExclude?: (id: string) => void;
  t: (key: string, vars?: Record<string, string | number>) => string;
}

export function StyleExemplarCard({
  item,
  expanded,
  canPickFromMaterial,
  readOnly = false,
  onToggleExpand,
  onTogglePin,
  onReplace,
  onExclude,
  t,
}: StyleExemplarCardProps) {
  return (
    <article
      role="listitem"
      className={`closure-card se-card${item.pinned ? ' is-pinned' : ''}`}
      data-testid={`exemplar-card-${item.id}`}
    >
      <div className="se-card-head">
        <div className="se-card-title-group">
          <Badge size="small" shape="rounded" appearance="tint" color="informative">
            {t(`writingRulesStudio.exemplars.scene.${item.sceneType}`)}
          </Badge>
          {item.pinned && (
            <Badge size="small" shape="rounded" appearance="tint" color="brand">
              {t('writingRulesStudio.exemplars.pinnedBadge')}
            </Badge>
          )}
          <span className="se-card-title">{item.title}</span>
          {item.chapterLabel && <span className="se-card-meta">{item.chapterLabel}</span>}
          <span className="se-card-meta">
            {t('writingRulesStudio.exemplars.charCount', { chars: item.charCount })}
          </span>
        </div>

        <div className="se-card-actions">
          <ToggleButton
            size="small"
            checked={item.pinned}
            disabled={readOnly}
            icon={<FluentIcon name="pin" filled={item.pinned} />}
            aria-label={t(
              item.pinned
                ? 'writingRulesStudio.exemplars.unpinBtn'
                : 'writingRulesStudio.exemplars.pinBtn',
            )}
            data-testid={`exemplar-pin-${item.id}`}
            onClick={() => onTogglePin?.(item.id, !item.pinned)}
          >
            {t(
              item.pinned
                ? 'writingRulesStudio.exemplars.pinnedBadge'
                : 'writingRulesStudio.exemplars.pinBtn',
            )}
          </ToggleButton>
          <Button
            size="small"
            appearance="subtle"
            icon={<FluentIcon name={expanded ? 'chevronUp' : 'chevronDown'} />}
            data-testid={`exemplar-expand-${item.id}`}
            onClick={() => onToggleExpand(item.id)}
          >
            {t(
              expanded
                ? 'writingRulesStudio.exemplars.collapseText'
                : 'writingRulesStudio.exemplars.expandText',
            )}
          </Button>
          {canPickFromMaterial && (
            <Button
              size="small"
              appearance="subtle"
              icon={<FluentIcon name="edit" />}
              disabled={readOnly}
              data-testid={`exemplar-replace-${item.id}`}
              onClick={() => onReplace?.(item)}
            >
              {t('writingRulesStudio.exemplars.replaceBtn')}
            </Button>
          )}
          <Button
            size="small"
            appearance="subtle"
            icon={<FluentIcon name="delete" />}
            disabled={readOnly}
            aria-label={t('writingRulesStudio.exemplars.excludeBtn')}
            data-testid={`exemplar-exclude-${item.id}`}
            onClick={() => onExclude?.(item.id)}
          >
            {t('writingRulesStudio.exemplars.excludeBtn')}
          </Button>
        </div>
      </div>

      {item.craftNote?.trim() && (
        <p className="se-card-craft-note" data-testid={`exemplar-craft-note-${item.id}`}>
          <span className="se-card-craft-note-label">
            {t('writingRulesStudio.exemplars.craftNotePrefix')}
          </span>
          {item.craftNote.trim()}
        </p>
      )}

      {!expanded && <p className="se-card-preview">{item.excerptText}</p>}
      <SpringCollapse open={expanded}>
        <pre className="se-card-fulltext" data-testid={`exemplar-fulltext-${item.id}`}>
          {item.excerptText}
        </pre>
      </SpringCollapse>
    </article>
  );
}
