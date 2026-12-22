import { useId, useState, type HTMLAttributes, type MouseEvent, type ReactNode } from 'react';
import { useMountedOnce, useRetainedValue } from '../../hooks/useRetainedValue';
import { FluentIcon } from '../fluent';
import { SpringCollapse } from '../motion';
import type { SpringCollapseMountStrategy } from '../motion/SpringCollapse';
import './settingsCard.css';

/**
 * Win11 设置应用式的设置卡片族（09-29 UI 美化 W5，design §7.4 / design-system §13）。
 *
 * - `SettingsGroup`：分组标题（可带说明与右侧动作）+ 卡片纵列；
 * - `SettingsCard`：图标 + 标题 + 说明 + 右侧控件槽；`children` 放卡片下半部的整宽内容
 *   （提示、预览、长表单）；不给 header 时是纯内容卡片；
 * - `SettingsExpander`：可展开卡片，展开区内放子卡片 / 表单（`SettingsCard` 嵌在展开区
 *   里时自动变成去框的子行）。
 *
 * 纯展示：不持有业务状态、不改控件行为——调用方把原有控件（同一组件、同一 onChange）
 * 原样放进 `action` / `children`。卡片本身不设 role，避免与控件自带的 group 名称重名；
 * 需要分组语义时由调用方透传。
 */

function cx(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(' ');
}

/* ── SettingsPageHeader ─────────────────────────────────────────────────────── */

export type SettingsPageHeaderProps = Omit<HTMLAttributes<HTMLElement>, 'title'> & {
  title: ReactNode;
  description?: ReactNode;
  /** 页级动作（保存 / 刷新 / 新增），右对齐。 */
  actions?: ReactNode;
};

/**
 * 设置分页的页首：28px semibold 大标题 + 说明 + 页级动作。保留旧类名
 * `settings-page-header` / `settings-page-title` / `settings-page-subtitle`（既有样式与
 * 选择器继续可用），以 `closure-settings-page-header` 标出页级层次。
 */
export function SettingsPageHeader({
  title,
  description,
  actions,
  className,
  ...rest
}: SettingsPageHeaderProps) {
  return (
    <header
      {...rest}
      className={cx('settings-page-header', 'closure-settings-page-header', className)}
    >
      <div className="closure-settings-page-header__text">
        <h3 className="settings-page-title closure-settings-page-header__title">{title}</h3>
        {description ? (
          <p className="settings-page-subtitle closure-settings-page-header__description">
            {description}
          </p>
        ) : null}
      </div>
      {actions ? <div className="closure-settings-page-header__actions">{actions}</div> : null}
    </header>
  );
}

/* ── SettingsGroup ──────────────────────────────────────────────────────────── */

export type SettingsGroupProps = Omit<HTMLAttributes<HTMLElement>, 'title'> & {
  /** 分组标题（14px semibold）。缺省时只排卡片，不出标题行。 */
  title?: ReactNode;
  description?: ReactNode;
  /** 标题行右侧动作（如「恢复默认」）。 */
  actions?: ReactNode;
};

/** 分组：`<section>` 以标题命名（role=region），卡片之间 4px 间距（Win11 设置同款）。 */
export function SettingsGroup({
  title,
  description,
  actions,
  className,
  children,
  ...rest
}: SettingsGroupProps) {
  const titleId = useId();
  const hasHeader = Boolean(title || description || actions);
  const labelled = title && !rest['aria-label'] ? { 'aria-labelledby': titleId } : {};
  return (
    <section {...labelled} {...rest} className={cx('closure-settings-group', className)}>
      {hasHeader ? (
        <div className="closure-settings-group__header">
          <div className="closure-settings-group__text">
            {title ? (
              <h4 id={titleId} className="closure-settings-group__title">
                {title}
              </h4>
            ) : null}
            {description ? (
              <p className="closure-settings-group__description">{description}</p>
            ) : null}
          </div>
          {actions ? <div className="closure-settings-group__actions">{actions}</div> : null}
        </div>
      ) : null}
      <div className="closure-settings-group__items">{children}</div>
    </section>
  );
}

/* ── SettingsCard ───────────────────────────────────────────────────────────── */

export type SettingsCardProps = Omit<HTMLAttributes<HTMLDivElement>, 'title'> & {
  /** 左侧 20px 图标（传 Fluent 图标元素；装饰性，自动 aria-hidden）。 */
  icon?: ReactNode;
  /** 标题（14px）。缺省 = 纯内容卡片。 */
  header?: ReactNode;
  /** 标题下的说明（12px 次级色）。 */
  description?: ReactNode;
  /** 右侧控件槽（开关、下拉、按钮组）。 */
  action?: ReactNode;
  /**
   * `inline`（默认）：控件与标题同行，窄时自动换到下一行；
   * `stacked`：控件独占下一行（宽控件：选项组、输入框、字体选择器）。
   */
  layout?: 'inline' | 'stacked';
  /** 视觉禁用（降低不透明度）；不替控件设 disabled——控件自己的 disabled 照旧。 */
  disabled?: boolean;
  /** 把标题渲染成 `<label htmlFor>`，让单一控件以卡片标题为可访问名称。 */
  labelFor?: string;
  /** 标题元素 id（供控件 aria-labelledby 引用）。 */
  headerId?: string;
};

export function SettingsCard({
  icon,
  header,
  description,
  action,
  layout = 'inline',
  disabled = false,
  labelFor,
  headerId,
  className,
  children,
  ...rest
}: SettingsCardProps) {
  const hasHead = Boolean(icon || header || description || action);
  return (
    <div
      {...rest}
      className={cx(
        'closure-settings-card',
        layout === 'stacked' && 'closure-settings-card--stacked',
        !hasHead && 'closure-settings-card--content',
        Boolean(icon) && 'closure-settings-card--has-icon',
        Boolean(action) && 'closure-settings-card--has-action',
        disabled && 'is-disabled',
        className,
      )}
      data-disabled={disabled ? 'true' : undefined}
    >
      {hasHead ? (
        <div className="closure-settings-card__main">
          {icon ? (
            <span className="closure-settings-card__icon" aria-hidden="true">
              {icon}
            </span>
          ) : null}
          {header || description ? (
            <div className="closure-settings-card__text">
              {header ? (
                labelFor ? (
                  <label id={headerId} htmlFor={labelFor} className="closure-settings-card__header">
                    {header}
                  </label>
                ) : (
                  <span id={headerId} className="closure-settings-card__header">
                    {header}
                  </span>
                )
              ) : null}
              {description ? (
                <span className="closure-settings-card__description">{description}</span>
              ) : null}
            </div>
          ) : null}
          {action ? <div className="closure-settings-card__action">{action}</div> : null}
        </div>
      ) : null}
      {children ? <div className="closure-settings-card__content">{children}</div> : null}
    </div>
  );
}

/* ── SettingsExpander ───────────────────────────────────────────────────────── */

export type SettingsExpanderProps = Omit<HTMLAttributes<HTMLDivElement>, 'title' | 'children'> & {
  icon?: ReactNode;
  header: ReactNode;
  description?: ReactNode;
  /** 头部右侧控件（在展开钮之前）；点它不会触发展开。 */
  action?: ReactNode;
  /** 非受控初始态（默认收起）。 */
  defaultExpanded?: boolean;
  /** 受控展开态。 */
  expanded?: boolean;
  onExpandedChange?: (expanded: boolean) => void;
  /**
   * 收起时保留内容（不卸载，仍保留 `SpringCollapse` 高度动效并挂 `inert` 与
   * `visibility: hidden` 防键盘穿透）。展开区里有本地草稿等不能丢的状态时用；默认收起即卸载。
   */
  keepMounted?: boolean;
  /**
   * 折叠态延迟挂载：为 true（默认）时未展开前不渲染展开区内容（即使启用 `keepMounted`，
   * 也仅在首次展开后挂载并保留，避免折叠状态白白挂载重型表单/下拉）。
   */
  lazy?: boolean;
  children?: ReactNode | (() => ReactNode);
};

/** 点击发生在这些交互元素上时，不把它当作「点头部展开」。 */
const INTERACTIVE_SELECTOR =
  'button, a, input, select, textarea, label, [role="switch"], [role="checkbox"], [role="button"], [contenteditable="true"]';

/**
 * 可展开卡片：头部整行可点（「拉伸」展开钮覆盖头部），右侧控件浮于其上互不干扰；
 * 展开钮是原生 button（`aria-expanded` / `aria-controls`，以标题命名，Enter/Space）。
 * 展开区用 `SpringCollapse` 做临界阻尼弹簧高度动画，减少动态效果下即时。
 */
export function SettingsExpander({
  icon,
  header,
  description,
  action,
  defaultExpanded = false,
  expanded: expandedProp,
  onExpandedChange,
  keepMounted = false,
  lazy = true,
  className,
  children,
  ...rest
}: SettingsExpanderProps) {
  const [expandedState, setExpandedState] = useState(defaultExpanded);
  const controlled = expandedProp !== undefined;
  const expanded = controlled ? expandedProp : expandedState;
  const hasBeenExpanded = useMountedOnce(expanded);
  const baseId = useId();
  const headerId = `${baseId}-header`;
  const bodyId = `${baseId}-body`;
  const mountStrategy: SpringCollapseMountStrategy = !lazy
    ? 'always'
    : keepMounted
      ? 'after-open'
      : 'unmount';
  const shouldRenderBody = !lazy || expanded || (keepMounted && hasBeenExpanded);
  const renderedChildren = shouldRenderBody
    ? typeof children === 'function'
      ? children()
      : children
    : null;
  const retainedChildren = useRetainedValue(renderedChildren);
  const bodyChildren = shouldRenderBody ? renderedChildren : retainedChildren;

  const toggle = () => {
    const next = !expanded;
    if (!controlled) setExpandedState(next);
    onExpandedChange?.(next);
  };

  // 头部非交互区域的鼠标点击也展开（Win11 Expander 整行可点）；键盘走展开钮。
  const onHeaderClick = (event: MouseEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement;
    if (target.closest(INTERACTIVE_SELECTOR)) return;
    toggle();
  };

  return (
    <div
      {...rest}
      className={cx('closure-settings-card', 'closure-settings-expander', className)}
      data-expanded={expanded ? 'true' : 'false'}
    >
      <div
        className={cx(
          'closure-settings-card__main',
          'closure-settings-expander__header',
          Boolean(icon) && 'closure-settings-expander__header--has-icon',
          Boolean(action) && 'closure-settings-expander__header--has-action',
        )}
        onClick={onHeaderClick}
      >
        {icon ? (
          <span className="closure-settings-card__icon" aria-hidden="true">
            {icon}
          </span>
        ) : null}
        <div className="closure-settings-card__text">
          <span id={headerId} className="closure-settings-card__header">
            {header}
          </span>
          {description ? (
            <span className="closure-settings-card__description">{description}</span>
          ) : null}
        </div>
        {action ? <div className="closure-settings-card__action">{action}</div> : null}
        <button
          type="button"
          className="closure-settings-expander__toggle"
          aria-expanded={expanded}
          aria-controls={shouldRenderBody ? bodyId : undefined}
          aria-labelledby={headerId}
          onClick={toggle}
        >
          <FluentIcon name="chevronDown" className="closure-settings-expander__chevron" />
        </button>
      </div>
      <SpringCollapse
        open={expanded}
        mountStrategy={mountStrategy}
        id={bodyId}
        className="closure-settings-expander__body"
        contentClassName="closure-settings-expander__content"
        role="group"
        aria-labelledby={headerId}
      >
        {bodyChildren}
      </SpringCollapse>
    </div>
  );
}
