import { useId } from 'react';
import type { ReactNode } from 'react';
import { CollapseMotion } from '../../shared/components/motion';
import { OutlineFluentIcon } from './fluentOutlineIcons';

/**
 * 大纲「草稿」分区的可折叠块（W11c：受控——展开态按项目持久化在 outlineViewSlice）。
 *
 * 头部是原生 button（`aria-expanded` / `aria-controls`，Enter / Space 可操作）；主体用共享
 * `CollapseMotion`（减少动态下即时，收起时卸载——草稿内容在 OutlineEditor 本地态里，不丢）。
 */
export function OutlineToggle({
  title,
  open,
  onOpenChange,
  children,
}: {
  title: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  children: ReactNode;
}) {
  const bodyId = `${useId()}-body`;
  return (
    <div className={`outline-toggle${open ? ' is-open' : ''}`}>
      <button
        type="button"
        className="outline-toggle-header"
        aria-expanded={open}
        aria-controls={bodyId}
        onClick={() => onOpenChange(!open)}
      >
        <span className="outline-toggle-chevron" aria-hidden="true">
          <OutlineFluentIcon name="chevronRight" />
        </span>
        <span className="outline-toggle-title">{title}</span>
      </button>
      <CollapseMotion visible={open}>
        <div id={bodyId} className="outline-toggle-body">
          {children}
        </div>
      </CollapseMotion>
    </div>
  );
}
