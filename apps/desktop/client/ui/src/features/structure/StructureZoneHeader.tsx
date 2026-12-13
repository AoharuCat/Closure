import type { ReactNode } from 'react';
import { useAppStore } from '../../shared/store/appStore';
import type { StructureZone } from '../../shared/store/structureSlice';

/**
 * 轻量非折叠区头标签（反叠层重构）：不再渲染裸 `<button class="structure-zone-toggle">`
 * 二次折叠栏；保留 sticky left:0 锚定与摘要展示，折叠态仍由 store `structureZonesCollapsed` 驱动。
 */
type StructureZoneHeaderProps = {
  zone: StructureZone;
  title: string;
  /** 摘要（i18n 已格式化）；空串不渲染。 */
  summary: string;
  /** 区主体元素 id（保留调用方契约）。 */
  bodyId?: string;
  extra?: ReactNode;
  className?: string;
};

export function StructureZoneHeader({
  zone,
  title,
  summary,
  extra,
  className,
}: StructureZoneHeaderProps) {
  const collapsed = useAppStore((s) => s.structureZonesCollapsed[zone]);

  return (
    <h3
      className={`structure-skeleton-title structure-zone-header${className ? ` ${className}` : ''}`}
      data-zone-header={zone}
      data-collapsed={collapsed ? 'true' : 'false'}
    >
      <span className="structure-zone-title">{title}</span>
      {summary !== '' && (
        <span className="structure-zone-summary" data-zone-summary>
          {summary}
        </span>
      )}
      {extra}
    </h3>
  );
}
