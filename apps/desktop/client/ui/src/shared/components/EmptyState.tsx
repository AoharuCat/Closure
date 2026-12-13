import { useId, type HTMLAttributes, type ReactElement, type ReactNode } from 'react';
import { Badge, Button, FluentIcon, type FluentIconName } from './fluent';
import { Sparkle } from './motion/Sparkle';

/**
 * Unified empty state (design §6 "空态线稿" / §11 PanelEmpty / W15 single source):
 * icon badge with sparkle line-art decoration + optional >=11px Badge + title +
 * description + optional actions. Decoration is `aria-hidden`; the container is a
 * `group` named by the title and described by the description.
 */
export type EmptyStateAction = {
  label: string;
  onClick: () => void;
  icon?: ReactElement;
  disabled?: boolean;
};

export type EmptyStateBadgeColor =
  | 'brand'
  | 'informative'
  | 'subtle'
  | 'success'
  | 'warning'
  | 'danger';

export type EmptyStateProps = Omit<HTMLAttributes<HTMLDivElement>, 'title'> & {
  /** Semantic Fluent icon from the shared barrel (default 'sparkle'). */
  iconName?: FluentIconName;
  /** Custom icon node; takes precedence over `iconName`. */
  icon?: ReactNode;
  /** Optional status/category badge rendered above the title (enforces >= 11px floor via shared Badge). */
  badge?: ReactNode;
  /** Semantic color for `badge` (default `'subtle'`). */
  badgeColor?: EmptyStateBadgeColor;
  title: ReactNode;
  description?: ReactNode;
  primaryAction?: EmptyStateAction;
  secondaryAction?: EmptyStateAction;
  /** Extra custom action nodes rendered after the standard actions. */
  actions?: ReactNode;
  /** `compact` for narrow side panels; `default` for page areas. */
  size?: 'compact' | 'default';
  /** Sparkle line-art decoration (default true). Turn off on quiet surfaces. */
  decorated?: boolean;
};

export function EmptyState({
  iconName = 'sparkle',
  icon,
  badge,
  badgeColor = 'subtle',
  title,
  description,
  primaryAction,
  secondaryAction,
  actions,
  size = 'default',
  decorated = true,
  className,
  ...rest
}: EmptyStateProps) {
  const baseId = useId();
  const titleId = `${baseId}-title`;
  const descriptionId = `${baseId}-description`;
  const iconNode = icon ?? <FluentIcon name={iconName} />;
  const hasActions = Boolean(primaryAction || secondaryAction || actions);
  return (
    <div
      role="group"
      aria-labelledby={titleId}
      aria-describedby={description ? descriptionId : undefined}
      {...rest}
      className={['closure-empty-state', `closure-empty-state--${size}`, className]
        .filter(Boolean)
        .join(' ')}
    >
      <div className="closure-empty-state__art" aria-hidden="true">
        {decorated && (
          <Sparkle
            className="closure-empty-state__sparkle closure-empty-state__sparkle--a"
            variant="outline"
            size="md"
          />
        )}
        <span className="closure-empty-state__icon">{iconNode}</span>
        {decorated && (
          <Sparkle
            className="closure-empty-state__sparkle closure-empty-state__sparkle--b"
            variant="filled"
            size="xs"
          />
        )}
      </div>
      <div className="closure-empty-state__title" id={titleId}>
        {badge ? (
          <>
            <div className="closure-empty-state-shell__badge">
              <Badge size="small" appearance="tint" color={badgeColor}>
                {badge}
              </Badge>
            </div>
            <span>{title}</span>
          </>
        ) : (
          title
        )}
      </div>
      {description && (
        <div className="closure-empty-state__description" id={descriptionId}>
          {description}
        </div>
      )}
      {hasActions && (
        <div className="closure-empty-state__actions">
          {primaryAction && (
            <Button
              appearance="primary"
              size={size === 'compact' ? 'small' : 'medium'}
              icon={primaryAction.icon}
              disabled={primaryAction.disabled}
              onClick={primaryAction.onClick}
            >
              {primaryAction.label}
            </Button>
          )}
          {secondaryAction && (
            <Button
              appearance="secondary"
              size={size === 'compact' ? 'small' : 'medium'}
              icon={secondaryAction.icon}
              disabled={secondaryAction.disabled}
              onClick={secondaryAction.onClick}
            >
              {secondaryAction.label}
            </Button>
          )}
          {actions}
        </div>
      )}
    </div>
  );
}
