import type { z } from 'zod';
import type { fieldMetadataSchema } from '@closure/shared-contracts';
import { Button, FluentIcon, ToggleButton, Tooltip } from '../../shared/components/fluent';
import { OutlineFluentIcon } from '../editor/fluentOutlineIcons';

type FieldMetadata = z.infer<typeof fieldMetadataSchema>;
type Translate = (key: string, vars?: Record<string, string | number>) => string;

/** fieldMetadata.source → i18n 键（「上次修改」来源显示）。 */
const SOURCE_LABEL_KEYS: Record<FieldMetadata['source'], string> = {
  user: 'creative.field.sourceUser',
  agent: 'creative.field.sourceAgent',
  imported: 'creative.field.sourceImported',
  sync: 'creative.field.sourceSync',
};

/**
 * W11c（design §16.4 / §16.6）：字段状态命令区——页头右侧一组：版本 · 上次修改来源（一行
 * 次级文字）、「需要重新生成」徽标、撤销 / 重做（只作用于调用方给的字段集）、锁定开关。
 *
 * 纯展示：数据与动作全由调用方传入，不读 store——设定页等别的字段面可直接复用（锁定语义
 * 统一为「锁定即只读」，由调用方据 `locked` 把输入面设为只读）。旧类名（`.outline-field-toolbar`
 * / `.outline-status-*` / `.outline-lock-btn` / `.outline-stale-badge`）保留作测试与样式锚。
 */
export function OutlineFieldStatus({
  meta,
  locked,
  canUndo,
  canRedo,
  onUndo,
  onRedo,
  onToggleLock,
  undoLabel,
  redoLabel,
  undoHint,
  groupLabel,
  t,
}: {
  meta: FieldMetadata | undefined;
  locked: boolean;
  canUndo: boolean;
  canRedo: boolean;
  onUndo: () => void;
  onRedo: () => void;
  onToggleLock: () => void;
  undoLabel: string;
  redoLabel: string;
  undoHint: string;
  groupLabel: string;
  t: Translate;
}) {
  const lockLabel = t(locked ? 'creative.field.unlock' : 'creative.field.lock');
  return (
    <div className="outline-field-toolbar" role="group" aria-label={groupLabel}>
      {meta && (
        <span className="outline-field-meta">
          <span className="outline-status-version">
            {t('creative.field.version', { v: meta.version })}
          </span>
          <span className="outline-status-source">
            {t('creative.field.lastModified', {
              source: t(SOURCE_LABEL_KEYS[meta.source] ?? 'creative.field.sourceUser'),
            })}
          </span>
        </span>
      )}
      {meta?.stale && (
        <span className="outline-stale-badge" role="status">
          <FluentIcon name="warning" />
          {t('creative.field.stale')}
        </span>
      )}
      <Tooltip label={undoHint} multiline>
        <Button
          className="outline-status-btn"
          appearance="subtle"
          size="small"
          icon={<FluentIcon name="undo" />}
          disabled={!canUndo}
          aria-label={undoLabel}
          data-action="undo"
          onClick={onUndo}
        />
      </Tooltip>
      <Tooltip label={redoLabel}>
        <Button
          className="outline-status-btn"
          appearance="subtle"
          size="small"
          icon={<FluentIcon name="redo" />}
          disabled={!canRedo}
          aria-label={redoLabel}
          data-action="redo"
          onClick={onRedo}
        />
      </Tooltip>
      <ToggleButton
        className={`outline-lock-btn${locked ? ' is-locked' : ''}`}
        appearance="subtle"
        size="small"
        checked={locked}
        icon={<OutlineFluentIcon name={locked ? 'lock' : 'lockOpen'} />}
        title={lockLabel}
        data-action="toggle-lock"
        onClick={onToggleLock}
      >
        {t(locked ? 'creative.field.locked' : 'creative.field.unlocked')}
      </ToggleButton>
    </div>
  );
}
