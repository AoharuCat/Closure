import type { ReactElement } from 'react';
import type { LiteraryTimeSpec, SceneNode } from '@closure/shared-contracts/renderer';
import {
  Badge,
  Button,
  Field,
  FluentIcon,
  Input,
  Select,
  Switch,
} from '../../../shared/components/fluent';

export type LiteraryTierKind = 1 | 2 | 3;

export interface NormalizedNodeTime {
  node: SceneNode;
  tier: LiteraryTierKind;
  rawLabel: string;
  anchorEvent: string;
  dayOffset: number | null;
  timeOfDay: string;
  orderKey: number;
  lockedByAuthor: boolean;
  hasCalendarRef: boolean;
  chapterIndices: number[];
  readingOrder: number;
  storyOrder: number;
}

export interface LiteraryTimeNodeCardProps {
  item: NormalizedNodeTime;
  isSelected: boolean;
  isEditing: boolean;
  pending: boolean;
  tOr: (k: string, f: string, v?: Record<string, string | number>) => string;
  onSelectScene: (sceneId: string) => void;
  onToggleEdit: () => void;
  onCommit: (item: NormalizedNodeTime, patch: Partial<LiteraryTimeSpec>) => Promise<void>;
}

export function LiteraryTimeNodeCard({
  item,
  isSelected,
  isEditing,
  pending,
  tOr,
  onSelectScene,
  onToggleEdit,
  onCommit,
}: LiteraryTimeNodeCardProps): ReactElement {
  const skewed = item.storyOrder !== item.readingOrder;
  const sortedChapters = [...item.chapterIndices].sort((a, b) => a - b);
  const chText =
    sortedChapters.length > 0
      ? tOr('structure.v3.chapterRangeShort', '第 {ch} 章', {
          ch:
            sortedChapters.length === 1
              ? String(sortedChapters[0] + 1)
              : `${sortedChapters[0] + 1}–${sortedChapters[sortedChapters.length - 1] + 1}`,
        })
      : tOr('structure.v3.pendingChapter', '待排章');

  return (
    <div className="lit-time-item">
      <div className="lit-time-spine" aria-hidden="true">
        <span className={`lit-time-spine-dot${isSelected ? ' is-selected' : ''}`} />
      </div>
      <div
        className={`lit-time-node${isSelected ? ' is-selected' : ''}`}
        data-lit-scene={item.node.id}
      >
        <div className="lit-time-node__row">
          <div className="lit-time-node__time">
            <span className="lit-time-node__tod">
              {item.timeOfDay ||
                (item.tier === 2
                  ? tOr('structure.v3.freeTimeLabel', '自由时序')
                  : tOr('structure.v3.unspecifiedTod', '未标时段'))}
            </span>
            <span className="infogap-row-text">{item.anchorEvent || chText}</span>
          </div>
          <div className="lit-time-node__main">
            <Button
              appearance="subtle"
              size="small"
              className="lit-time-node__title-btn"
              onClick={() => onSelectScene(item.node.id)}
            >
              {item.node.title ?? item.node.id}
            </Button>
            <span className="infogap-row-text">
              {item.rawLabel || tOr('structure.v3.noTimeText', '暂未填写文学时间说明')}
            </span>
          </div>
          <div className="lit-time-node__actions">
            {skewed && (
              <Badge size="small" appearance="outline" color="informative">
                {tOr('structure.v3.skewBadge', '故事 #{s} / 阅读 #{r}', {
                  s: item.storyOrder,
                  r: item.readingOrder,
                })}
              </Badge>
            )}
            <Switch
              checked={item.lockedByAuthor}
              disabled={pending}
              data-testid={`time-lock-${item.node.id}`}
              label={tOr('structure.v3.authorLock', '作者锁定')}
              onChange={(_, d) => void onCommit(item, { lockedByAuthor: d.checked })}
            />
            <Button
              size="small"
              appearance="subtle"
              aria-expanded={isEditing}
              data-testid={`time-edit-${item.node.id}`}
              icon={<FluentIcon name="edit" width={14} height={14} />}
              onClick={onToggleEdit}
            >
              {tOr('structure.v3.edit', '编辑')}
            </Button>
          </div>
        </div>

        {isEditing && (
          <div className="lit-time-edit-grid" data-testid={`time-editor-${item.node.id}`}>
            <Field label={tOr('structure.v3.timeTextLabel', '文学时间文案')}>
              <Input
                size="small"
                defaultValue={item.rawLabel}
                placeholder={tOr('structure.v3.timeTextPlaceholder', '如：火夜脱逃后第 3 日清晨')}
                onBlur={(e) => {
                  if (e.target.value.trim() !== item.rawLabel) {
                    void onCommit(item, { rawLabel: e.target.value.trim() });
                  }
                }}
              />
            </Field>
            <Field label={tOr('structure.v3.dayOffsetLabel', '相对天数偏移')}>
              <Input
                size="small"
                type="number"
                defaultValue={item.dayOffset !== null ? String(item.dayOffset) : ''}
                onBlur={(e) => {
                  const val = e.target.value.trim();
                  if (!val) return;
                  const num = Number(val);
                  if (Number.isFinite(num) && num !== item.dayOffset) {
                    void onCommit(item, { tier: 1, dayOffset: num });
                  }
                }}
              />
            </Field>
            <Field label={tOr('structure.v3.anchorEventLabel', '基准事件')}>
              <Input
                size="small"
                defaultValue={item.anchorEvent}
                onBlur={(e) => {
                  if (e.target.value.trim() !== item.anchorEvent) {
                    void onCommit(item, { anchorEvent: e.target.value.trim() });
                  }
                }}
              />
            </Field>
            <Field label={tOr('structure.v3.tierSelectLabel', '时序层级')}>
              <Select
                size="small"
                value={String(item.tier)}
                disabled={item.hasCalendarRef}
                onChange={(e) =>
                  void onCommit(item, {
                    tier: Number(e.target.value) as LiteraryTierKind,
                  })
                }
              >
                <option value="1">{tOr('structure.v3.tier1Badge', '相对锚点')}</option>
                <option value="2">{tOr('structure.v3.tier2Badge', '自由标签')}</option>
                {item.hasCalendarRef && (
                  <option value="3">{tOr('structure.v3.tier3Badge', '严格历法')}</option>
                )}
              </Select>
            </Field>
          </div>
        )}
      </div>
    </div>
  );
}
