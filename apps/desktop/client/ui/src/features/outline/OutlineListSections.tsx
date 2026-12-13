import type { DragEvent } from 'react';
import type { MajorTurningPointType } from '@closure/shared-contracts';
import { Button, FluentIcon, Input, Select } from '../../shared/components/fluent';
import { OutlineFluentIcon } from '../editor/fluentOutlineIcons';
import { RowMoveMenu } from '../editor/RowMoveMenu';
import type { TurningPointAnchor } from '../editor/outlinePanelModel';
import { OutlineSectionHeading } from './OutlineSectionHeading';

type Translate = (key: string, vars?: Record<string, string | number>) => string;

export type KeyedTurningPoint = {
  id: string;
  type: MajorTurningPointType;
  label: string;
  description: string;
};
export type KeyedItem = { id: string; text: string };

const TURNING_POINT_TYPES: Array<{ value: MajorTurningPointType; labelKey: string }> = [
  { value: 'core-anchor', labelKey: 'outline.turningPointTypeCore' },
  { value: 'secondary-anchor', labelKey: 'outline.turningPointTypeSecondary' },
  { value: 'fork-point', labelKey: 'outline.turningPointTypeFork' },
];

/** 拖拽排序的三个手柄（父层 useDragReorder 产出，按行下标取）。 */
export type RowDrag = {
  onDragStart: (i: number) => (e: DragEvent) => void;
  onDragOver: (i: number) => (e: DragEvent) => void;
  onDragEnd: () => void;
  moveTo: (from: number, to: number) => void;
};

/**
 * 拖拽只从把手发起（行里有输入框——整行 draggable 会让输入框里拖选文字变成拖行，§5.1 O12）；
 * 行本身接 dragover 做即时重排。锁定时不渲染把手。
 */
function DragHandle({ index, drag, locked }: { index: number; drag: RowDrag; locked: boolean }) {
  if (locked) return null;
  return (
    <span
      className="outline-list-drag"
      aria-hidden="true"
      draggable
      onDragStart={drag.onDragStart(index)}
      onDragEnd={drag.onDragEnd}
    >
      <OutlineFluentIcon name="dragHandle" />
    </span>
  );
}

/**
 * W11c（design §16.6 第 3 项）：「转折点」一级分区（不再收在默认收起的辅助折叠块里）。
 * 每行：拖拽把手 · 类型 Select · 名称 · 说明 · 关联（已挂场景 chip → 结构页定位 / 未挂 ghost
 * + 「到时间线挂」/ IF 分叉无关联）·「⋯」（移动 / 删除）。
 */
export function TurningPointsSection({
  items,
  anchors,
  locked,
  pulse,
  drag,
  onAdd,
  onUpdate,
  onRemove,
  onJumpToScene,
  onJumpToTimeline,
  t,
}: {
  items: KeyedTurningPoint[];
  anchors: ReadonlyArray<TurningPointAnchor | null>;
  locked: boolean;
  pulse: boolean;
  drag: RowDrag;
  onAdd: () => void;
  onUpdate: (i: number, patch: Partial<KeyedTurningPoint>) => void;
  onRemove: (i: number) => void;
  onJumpToScene: (sceneId: string) => void;
  onJumpToTimeline: () => void;
  t: Translate;
}) {
  return (
    <section
      id="outline-anchor-turning-points"
      className={`outline-section outline-turning-points${pulse ? ' outline-pulse closure-outline-pulse' : ''}`}
    >
      <OutlineSectionHeading
        title={t('outlinePage.turningPointsTitle')}
        count={items.length > 0 ? items.length : undefined}
        hint={t('outlinePage.turningPointsHint')}
        actions={
          <Button
            className="outline-tp-add"
            appearance="subtle"
            size="small"
            icon={<FluentIcon name="add" />}
            disabled={locked}
            onClick={onAdd}
          >
            {t('outlinePage.addTurningPoint')}
          </Button>
        }
      />
      {items.length === 0 ? (
        <p className="outline-section-empty">{t('outlinePage.turningPointsEmpty')}</p>
      ) : (
        <div className="outline-list" role="list">
          {items.map((tp, i) => {
            const anchor = anchors[i];
            const name = tp.label.trim() || t('outlinePage.untitled');
            return (
              <div
                key={tp.id}
                className="outline-list-item outline-turning-point"
                role="listitem"
                onDragOver={drag.onDragOver(i)}
              >
                <DragHandle index={i} drag={drag} locked={locked} />
                <Select
                  className="outline-turning-point-type"
                  size="small"
                  value={tp.type}
                  disabled={locked}
                  aria-label={t('outline.turningPointType')}
                  onChange={(e) => onUpdate(i, { type: e.target.value as MajorTurningPointType })}
                >
                  {TURNING_POINT_TYPES.map(({ value, labelKey }) => (
                    <option key={value} value={value}>
                      {t(labelKey)}
                    </option>
                  ))}
                </Select>
                <Input
                  className="outline-tp-label"
                  size="small"
                  input={{ className: 'outline-list-input' }}
                  value={tp.label}
                  readOnly={locked}
                  placeholder={t('outline.turningPointPlaceholder')}
                  aria-label={t('outline.turningPointPlaceholder')}
                  onChange={(e) => onUpdate(i, { label: e.target.value })}
                />
                <Input
                  className="outline-tp-desc"
                  size="small"
                  input={{ className: 'outline-list-input outline-turning-point-desc' }}
                  value={tp.description}
                  readOnly={locked}
                  placeholder={t('outline.turningPointDescriptionPlaceholder')}
                  aria-label={t('outline.turningPointDescriptionPlaceholder')}
                  onChange={(e) => onUpdate(i, { description: e.target.value })}
                />
                {/* CR-26（OE-4）：已挂场景 chip（点击到结构页定位）/ 未挂 ghost（到时间线挂）；
                    IF 分叉不关联场景。 */}
                {anchor ? (
                  <Button
                    className="outline-tp-anchor-chip"
                    appearance="subtle"
                    size="small"
                    icon={<FluentIcon name="openInNew" />}
                    title={t('outline.tpAnchorChipTitle', { id: anchor.id })}
                    onClick={() => onJumpToScene(anchor.id)}
                  >
                    {t('outline.tpAnchorChip', { id: anchor.title ?? anchor.id })}
                  </Button>
                ) : tp.type !== 'fork-point' ? (
                  <span className="outline-tp-anchor-ghost" title={t('outline.tpGoTimelineTitle')}>
                    <span className="outline-tp-anchor-ghost-label">
                      {t('outline.tpUnanchored')}
                    </span>
                    <Button
                      className="outline-tp-go-timeline"
                      appearance="transparent"
                      size="small"
                      onClick={onJumpToTimeline}
                    >
                      {t('outline.tpGoTimeline')}
                    </Button>
                  </span>
                ) : (
                  <span className="outline-tp-anchor-none" aria-hidden="true" />
                )}
                <RowMoveMenu
                  index={i}
                  ariaLabel={t('outlinePage.rowActionsAria', { title: name })}
                  prevText={i > 0 ? (items[i - 1].label ?? '') : null}
                  nextText={i < items.length - 1 ? (items[i + 1].label ?? '') : null}
                  onMoveTo={(target) => drag.moveTo(i, target)}
                  onRemove={() => onRemove(i)}
                  disabled={locked}
                  t={t}
                />
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}

/** W11c（design §16.6 第 4 项）：「约束」一级分区——列表行（把手 · 文本 ·「⋯」）。 */
export function ConstraintsSection({
  items,
  locked,
  drag,
  onAdd,
  onUpdate,
  onRemove,
  t,
}: {
  items: KeyedItem[];
  locked: boolean;
  drag: RowDrag;
  onAdd: () => void;
  onUpdate: (i: number, text: string) => void;
  onRemove: (i: number) => void;
  t: Translate;
}) {
  return (
    <section id="outline-anchor-constraints" className="outline-section outline-constraints">
      <OutlineSectionHeading
        title={t('outlinePage.constraintsTitle')}
        count={items.length > 0 ? items.length : undefined}
        hint={t('outlinePage.constraintsHint')}
        actions={
          <Button
            className="outline-constraint-add"
            appearance="subtle"
            size="small"
            icon={<FluentIcon name="add" />}
            disabled={locked}
            onClick={onAdd}
          >
            {t('outlinePage.addConstraint')}
          </Button>
        }
      />
      {items.length === 0 ? (
        <p className="outline-section-empty">{t('outlinePage.constraintsEmpty')}</p>
      ) : (
        <div className="outline-list" role="list">
          {items.map((c, i) => (
            <div
              key={c.id}
              className="outline-list-item outline-constraint"
              role="listitem"
              onDragOver={drag.onDragOver(i)}
            >
              <DragHandle index={i} drag={drag} locked={locked} />
              <Input
                className="outline-constraint-input"
                size="small"
                input={{ className: 'outline-list-input' }}
                value={c.text}
                readOnly={locked}
                placeholder={t('outline.constraintPlaceholder')}
                aria-label={t('outline.constraintPlaceholder')}
                onChange={(e) => onUpdate(i, e.target.value)}
              />
              <RowMoveMenu
                index={i}
                ariaLabel={t('outlinePage.rowActionsAria', {
                  title: c.text.trim() || t('outlinePage.untitled'),
                })}
                prevText={i > 0 ? (items[i - 1].text ?? '') : null}
                nextText={i < items.length - 1 ? (items[i + 1].text ?? '') : null}
                onMoveTo={(target) => drag.moveTo(i, target)}
                onRemove={() => onRemove(i)}
                disabled={locked}
                t={t}
              />
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
