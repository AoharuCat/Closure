/**
 * 「设定」页头字段状态（W11b，design §16.4「字段状态条」）——asset_cards 整字段的
 * 锁定 / 版本 / 来源 / 需要重新生成，坐在页头命令区。
 *
 * - 锁定开关（Fluent ToggleButton，aria-pressed = 已锁定）：**锁与解锁同一入口**——此前
 *   页面只有锁定后横幅里的「解锁」，未锁时无从锁定。走 creativeFieldsSlice.toggleFieldLock
 *   （既有 field:toggle-lock IPC 的 UI 侧调用面，与横幅「解锁」、大纲页锁钮同通道）。
 *   可访问名恒为「锁定」（状态由 pressed 表达，不随状态换名；与横幅「解锁」钮不重名）。
 * - 版本 / 来源 / 需要重新生成：只在 fieldMetadata.asset_cards 有值时出现（新项目未落盘时
 *   无 metadata，不渲染空壳）；文案复用 creative.field.*（大纲页状态条同源键）。
 * - 撤销 / 重做：限定 `asset_cards`（`undoField(SETTING_UNDO_SCOPE)`，W11c 字段限定撤销）——
 *   只撤设定卡的改动，不会撤掉大纲 / 结构页的写入（位置 = 锁钮之前，与大纲页状态条同序）。
 *
 * 待 W11c 大纲侧落地后可上提为 shared 字段状态组件（design §16.4「大纲与设定共用」），
 * 本组件只读 store、零业务状态，迁移即搬家。
 */
import { Button, FluentIcon, ToggleButton, Tooltip } from '../../shared/components/fluent';
import type { CreativeFieldKey } from '@closure/shared-contracts';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { SettingFluentIcon } from './settingIcons';

/** 来源标签键（与 OutlineEditor SOURCE_LABEL_KEYS 同表；未知值回落「用户编辑」）。 */
const SOURCE_LABEL_KEYS: Record<string, string> = {
  user: 'creative.field.sourceUser',
  agent: 'creative.field.sourceAgent',
  imported: 'creative.field.sourceImported',
  sync: 'creative.field.sourceSync',
};

const SETTING_UNDO_SCOPE: readonly CreativeFieldKey[] = ['asset_cards'];

export function SettingFieldStatus() {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const { t } = useI18n(resolvedLocale);
  const toggleFieldLock = useAppStore((s) => s.toggleFieldLock);
  // 原子 selector（primitive 值——引用稳定，不因 fieldMetadata 其他字段翻新重渲）。
  const hasMeta = useAppStore((s) => s.fieldMetadata.asset_cards !== undefined);
  const locked = useAppStore((s) => s.fieldMetadata.asset_cards?.locked === true);
  const version = useAppStore((s) => s.fieldMetadata.asset_cards?.version);
  const source = useAppStore((s) => s.fieldMetadata.asset_cards?.source);
  const stale = useAppStore((s) => s.fieldMetadata.asset_cards?.stale === true);
  const undoField = useAppStore((s) => s.undoField);
  const redoField = useAppStore((s) => s.redoField);
  const canUndo = useAppStore((s) => s.canUndoField(SETTING_UNDO_SCOPE));
  const canRedo = useAppStore((s) => s.canRedoField(SETTING_UNDO_SCOPE));

  return (
    <div className="setting-fieldstatus" data-setting-fieldstatus>
      {hasMeta && typeof version === 'number' && (
        <span className="setting-fieldstatus-text" data-setting-field-version>
          {t('creative.field.version', { v: version })}
        </span>
      )}
      {hasMeta && typeof source === 'string' && (
        <span className="setting-fieldstatus-text" data-setting-field-source>
          {t('creative.field.lastModified', {
            source: t(SOURCE_LABEL_KEYS[source] ?? 'creative.field.sourceUser'),
          })}
        </span>
      )}
      {stale && (
        <span className="setting-fieldstatus-stale" role="status" data-setting-field-stale>
          {t('creative.field.stale')}
        </span>
      )}
      <Tooltip label={t('settingPage.fieldStatus.undoHint')} multiline>
        <Button
          size="small"
          appearance="subtle"
          className="setting-history-btn"
          icon={<FluentIcon name="undo" />}
          disabled={!canUndo}
          aria-label={t('settingPage.fieldStatus.undo')}
          data-action="undo"
          onClick={() => {
            undoField(SETTING_UNDO_SCOPE);
          }}
        />
      </Tooltip>
      <Tooltip label={t('settingPage.fieldStatus.redo')}>
        <Button
          size="small"
          appearance="subtle"
          className="setting-history-btn"
          icon={<FluentIcon name="redo" />}
          disabled={!canRedo}
          aria-label={t('settingPage.fieldStatus.redo')}
          data-action="redo"
          onClick={() => {
            redoField(SETTING_UNDO_SCOPE);
          }}
        />
      </Tooltip>
      <ToggleButton
        size="small"
        appearance="subtle"
        className="setting-lock-toggle"
        checked={locked}
        icon={<SettingFluentIcon name={locked ? 'lock' : 'lockOpen'} />}
        title={t(locked ? 'creative.field.unlock' : 'creative.field.lock')}
        data-setting-lock-toggle
        onClick={() => {
          toggleFieldLock('asset_cards');
        }}
      >
        {t('settingPage.fieldStatus.lock')}
      </ToggleButton>
    </div>
  );
}
