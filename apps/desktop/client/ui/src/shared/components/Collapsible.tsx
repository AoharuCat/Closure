import { useId, useState, type CSSProperties, type ReactNode } from 'react';
import { FluentIcon, type FluentIconName } from './fluent';
import { SpringCollapse } from './motion';
import './collapsible.css';

function cx(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(' ');
}

/**
 * Shared collapsible primitive (Story 3.5 Step 7, design §5.2).
 *
 * Extracted from the four existing expand/collapse idioms in the agent panel
 * (AgentToolCard / ChildExecutionGroup / work-steps header / DiffCard — see
 * the adoption notes in each). The component renders exactly the DOM those
 * sites rendered by hand:
 *
 *   <div class=className>
 *     <button class=headerClassName> [chevron] header [chevron] </button>
 *     {open && <div class=bodyClassName>{children}</div>}
 *   </div>
 *
 * so adopting it is a pure UI merge with zero behavior change. Two modes:
 * - Uncontrolled: pass `defaultOpen` (defaults to false) — internal state.
 * - Controlled: pass `open` + `onToggle` (e.g. BatchGroup keeps the folded
 *   state in panelsSlice so project resets can clear it).
 *
 * F4（09-27-fluent2-workbench，cross-task-contracts「Shared residual surfaces」）：
 * 呈现层迁移 Fluent——chevron 由 Material 字形 span 换成 Fluent SVG（shared 层
 * 不反向依赖 feature 模块——UI 分层单向红线；翻译只覆盖 chevron 族，映射到 F1
 * barrel 的语义名，未登记名回落 chevronDown，不渲空不错形）。**prop 契约保持
 * 不变**：`chevronIcons` 仍是 `{ open, closed }` Material 名（F5 卡片消费者零
 * 改动）；wrapper/header/body 的 DOM 结构与类名约定不变；chevron 尺寸继续由
 * 消费者的 CSS `font-size` 控制（Fluent SVG 以 1em 计）。
 */
export type CollapsibleProps = {
  /** Uncontrolled initial state (controlled callers pass `open` instead). */
  defaultOpen?: boolean;
  /** Controlled open value; when set, the component no longer keeps local state. */
  open?: boolean;
  /** Fired on toggle with the NEXT state (controlled callers persist it). */
  onToggle?: (next: boolean) => void;
  /** Animate height expand/collapse via shared `SpringCollapse` (default true). */
  motion?: boolean;
  /** Keep collapsed body mounted (with `inert` + `aria-hidden` while closed) to preserve local state. */
  keepMounted?: boolean;
  /** Outer wrapper class. */
  className?: string;
  /** Style pass-through for the outer wrapper (e.g. CSS custom properties). */
  style?: CSSProperties;
  /** Header row class — the header renders as a <button>. */
  headerClassName?: string;
  /** Body wrapper class (rendered only while open). */
  bodyClassName?: string;
  /** Where the chevron span sits within the header row. */
  chevron?: 'start' | 'end' | 'none';
  /**
   * Legacy Material ligature names for the open / closed states — translated to
   * Fluent SVG via `CHEVRON_MATERIAL_TO_FLUENT` below (names are the toolMeta
   * lingua franca, never rendered as glyphs). F4-released compatibility contract;
   * not recommended for new code.
   */
  chevronIcons?: { open: string; closed: string };
  /** Extra class for the chevron SVG (fluent icon). */
  chevronClassName?: string;
  /** Header contents (everything except the chevron). */
  header: ReactNode;
  /** Optional sibling actions rendered beside the toggle button (avoids nested buttons). */
  headerExtra?: ReactNode;
  /** Wrapper class used around the toggle button and `headerExtra` when `headerExtra` is set. */
  headerRowClassName?: string;
  /** Optional persistent actions, outside the toggle button and collapsed body. */
  footer?: ReactNode;
  /** Body contents — rendered only while open. */
  children: ReactNode;
};

/**
 * CR-09-27-fluent2-workbench-10（F4 三层 CR）：chevron 族的 Material → F1 barrel 语义名
 * 对照——**单一来源**。本组件是 chevron 契约（`chevronIcons` 收 Material 名）的 owner，
 * 对照表在此导出；feature 侧翻译层（agent-panel/fluentAgentIcons）展开复用，不再另维护
 * 一份（shared 不反向依赖 feature，方向 features→shared 合法）。
 * 未登记名由消费方自定回落（本组件回落 chevronDown，不渲空不错形）。
 */
export const CHEVRON_MATERIAL_TO_FLUENT: Record<string, FluentIconName> = {
  expand_less: 'chevronUp',
  expand_more: 'chevronDown',
  chevron_right: 'chevronRight',
  chevron_left: 'chevronLeft',
  keyboard_arrow_down: 'chevronDown',
  keyboard_arrow_up: 'chevronUp',
};

type ChevronRotation = '0' | '90' | '180' | 'neg90';

const CHEVRON_ANGLE: Partial<Record<FluentIconName, number>> = {
  chevronDown: 0,
  chevronLeft: 90,
  chevronUp: 180,
  chevronRight: 270,
};

function resolveChevronRotation(
  closedName: FluentIconName,
  openName: FluentIconName,
): ChevronRotation {
  const from = CHEVRON_ANGLE[closedName];
  const to = CHEVRON_ANGLE[openName];
  if (from === undefined || to === undefined) return '0';
  const delta = (((to - from) % 360) + 360) % 360;
  if (delta === 90) return '90';
  if (delta === 180) return '180';
  if (delta === 270) return 'neg90';
  return '0';
}

export function Collapsible({
  defaultOpen = false,
  open,
  onToggle,
  motion = true,
  keepMounted = false,
  className,
  style,
  headerClassName,
  bodyClassName,
  chevron = 'end',
  chevronIcons = { open: 'expand_less', closed: 'expand_more' },
  chevronClassName,
  header,
  headerExtra,
  headerRowClassName,
  footer,
  children,
}: CollapsibleProps) {
  const [internalOpen, setInternalOpen] = useState(defaultOpen);
  const isControlled = open !== undefined;
  const isOpen = isControlled ? open : internalOpen;
  const bodyId = useId();

  const toggle = () => {
    const next = !isOpen;
    if (!isControlled) setInternalOpen(next);
    onToggle?.(next);
  };

  const closedIconName = CHEVRON_MATERIAL_TO_FLUENT[chevronIcons.closed] ?? 'chevronDown';
  const openIconName = CHEVRON_MATERIAL_TO_FLUENT[chevronIcons.open] ?? 'chevronUp';
  const chevronRotate = resolveChevronRotation(closedIconName, openIconName);

  const chevronNode =
    chevron === 'none' ? null : (
      <FluentIcon
        name={closedIconName}
        className={cx(
          'closure-collapsible__chevron',
          chevronRotate !== '0' && `closure-collapsible__chevron--rot-${chevronRotate}`,
          isOpen && 'is-open',
          chevronClassName,
        )}
      />
    );

  // Outer motion host stays padding-free (design-system §5) so height
  // measurement never clips inner vertical padding.
  let bodyNode: ReactNode = null;
  if (motion) {
    bodyNode = (
      <SpringCollapse
        open={isOpen}
        keepMounted={keepMounted}
        id={bodyId}
        className="closure-collapsible__motion"
        contentClassName={bodyClassName}
      >
        {children}
      </SpringCollapse>
    );
  } else if (keepMounted) {
    bodyNode = (
      <div
        id={bodyId}
        className="closure-collapsible__motion"
        hidden={!isOpen}
        inert={!isOpen}
        aria-hidden={!isOpen || undefined}
      >
        <div className={bodyClassName}>{children}</div>
      </div>
    );
  } else if (isOpen) {
    bodyNode = (
      <div id={bodyId} className="closure-collapsible__motion">
        <div className={bodyClassName}>{children}</div>
      </div>
    );
  }

  const headerButton = (
    <button
      type="button"
      className={headerClassName}
      onClick={toggle}
      aria-expanded={isOpen}
      aria-controls={isOpen || keepMounted ? bodyId : undefined}
    >
      {chevron === 'start' && chevronNode}
      {header}
      {chevron === 'end' && chevronNode}
    </button>
  );

  return (
    <div className={className} style={style} data-open={isOpen ? 'true' : 'false'}>
      {headerExtra ? (
        <div className={headerRowClassName}>
          {headerButton}
          {headerExtra}
        </div>
      ) : (
        headerButton
      )}
      {bodyNode}
      {footer}
    </div>
  );
}
