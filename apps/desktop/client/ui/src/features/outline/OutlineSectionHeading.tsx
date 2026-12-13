import type { ReactNode } from 'react';
import { FluentIcon, Tooltip } from '../../shared/components/fluent';

/**
 * W11c：大纲页一级分区标题行——20px 标题 + 可选计数 + ⓘ 提示 + 行尾动作。
 * 说明文字一律收进 ⓘ（W10 详情栏同款：键盘可聚焦、读屏可读），不在分区下另起段落。
 */
export function OutlineSectionHeading({
  title,
  count,
  hint,
  actions,
}: {
  title: string;
  count?: ReactNode;
  hint?: string;
  actions?: ReactNode;
}) {
  return (
    <div className="outline-section-head">
      <h2 className="outline-heading">{title}</h2>
      {count !== undefined && <span className="outline-section-count">{count}</span>}
      {hint && <OutlineHint text={hint} />}
      {actions && <div className="outline-section-actions">{actions}</div>}
    </div>
  );
}

/** ⓘ 提示：`span[role=img]` 可聚焦，Tooltip 给全文（hover / 键盘焦点时提亮）。 */
export function OutlineHint({ text }: { text: string }) {
  return (
    <Tooltip label={text} multiline>
      <span
        className="outline-hint"
        role="img"
        tabIndex={0}
        aria-label={text}
        data-role="section-hint"
      >
        <FluentIcon name="info" />
      </span>
    </Tooltip>
  );
}
