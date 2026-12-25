import { Fragment, useEffect, useId, useState } from 'react';
import type {
  ModelConfig,
  TaskPresetMutationResult,
  TaskPresetLocalViolation,
  TaskPresetLocalViolationReason,
  TaskPresetSummary,
} from '@closure/shared-contracts';
import {
  Badge,
  Button,
  Checkbox,
  FluentIcon,
  Input,
  Menu,
  MenuItem,
  MenuList,
  MenuPopover,
  MenuTrigger,
  Select,
} from '../../shared/components/fluent';
import { CollapseMotion } from '../../shared/components/motion';
import { InlineNotice, FieldError } from '../../shared/components/feedback';
import { SettingsCard } from '../../shared/components/settings/SettingsCard';
import {
  applyTaskPreset,
  deleteTaskPreset,
  listTaskPresets,
  saveTaskPreset,
  setTaskPresetLocal,
} from '../../shared/api/taskPresets';
import { DeleteConfirmDialog } from './DeleteConfirmDialog';
import type { RolesT } from './rolesModel';

/** 模式 A 错误码 → i18n 提示键（稳定机器码不得做展示以外的 === 消费）。 */
const PRESET_ERROR_KEYS: Record<string, string> = {
  'invalid-name': 'settings.presetInvalidName',
  'not-found': 'settings.presetNotFound',
  'no-slots': 'settings.presetNoSlots',
  'operation-failed': 'settings.presetFailed',
  'local-invalid': 'modelRoles.presetLocalViolations',
};

const LOCAL_VIOLATION_REASON_KEYS: Record<TaskPresetLocalViolationReason, string> = {
  'unknown-key': 'modelRoles.presetLocalReasonUnknownKey',
  'model-not-found': 'modelRoles.presetLocalReasonModelNotFound',
  'model-disabled': 'modelRoles.presetLocalReasonModelDisabled',
  'protocol-not-local': 'modelRoles.presetLocalReasonProtocolNotLocal',
  'endpoint-not-loopback': 'modelRoles.presetLocalReasonEndpointNotLoopback',
};

/**
 * 「预设」卡（W9 design §14.3；C3.2 W2 多套预设的新外观）：当前预设 / 自定义 +「切换到…」
 * （选中即应用）+「另存为…」（展开内联名称输入；同名覆盖两段式确认）+「管理」菜单（删除走
 * 确认框）。
 *
 * apply/delete 改写的是 shell 侧 task-models.yaml 整组，成功后经 reloadConfig（= store 的
 * loadModelConfig，只读回不回写）刷新——不能走 setModelConfig（save 面 strip activePreset，
 * 会把刚落的标记立刻洗掉）；save 只新增预设档，刷新列表即可。
 */
export function RolesPresetCard({
  t,
  activePreset,
  reloadConfig,
}: {
  t: RolesT;
  activePreset: string | undefined;
  reloadConfig: () => Promise<ModelConfig | void>;
}) {
  const [presets, setPresets] = useState<TaskPresetSummary[]>([]);
  const [saveOpen, setSaveOpen] = useState(false);
  const saveBodyId = useId();
  const [nameDraft, setNameDraft] = useState('');
  const [localDraft, setLocalDraft] = useState(false);
  const [overwriteArmed, setOverwriteArmed] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [violations, setViolations] = useState<TaskPresetLocalViolation[]>([]);
  const [deleteTarget, setDeleteTarget] = useState<TaskPresetSummary | null>(null);

  function refreshPresets() {
    // 桥访问经 shared/api/taskPresets 收口（boundary rule——features 不直碰桥）。
    void listTaskPresets().then((list) => setPresets(list ?? []));
  }

  useEffect(() => {
    refreshPresets();
  }, []);

  /** 成功后的统一收尾：可选配置重读 + 预设列表刷新 + 清错误/覆盖臂章。 */
  async function afterMutation(reload: boolean) {
    setError(null);
    setViolations([]);
    setOverwriteArmed(false);
    if (reload) await reloadConfig();
    refreshPresets();
  }

  function toError(result: TaskPresetMutationResult): string | null {
    return result.ok ? null : t(PRESET_ERROR_KEYS[result.error] ?? 'settings.presetFailed');
  }

  async function onApply(name: string) {
    if (!name) return;
    const result = await applyTaskPreset(name);
    if (!result) return;
    if (!result.ok) {
      setError(toError(result));
      setViolations(result.violations ?? []);
      return;
    }
    await afterMutation(true);
  }

  async function onSave() {
    const name = nameDraft.trim();
    if (!name) return;
    // 同名覆盖两段式确认（第一次点只亮确认文案，第二次才落）。CR-4：大小写不敏感比较——
    // 名字即文件名，NTFS/APFS 大小写不敏感，`foo` 会静默覆盖 `Foo.yaml`。
    if (presets.some((p) => p.name.toLowerCase() === name.toLowerCase()) && !overwriteArmed) {
      setOverwriteArmed(true);
      return;
    }
    const result = await saveTaskPreset(name, localDraft);
    if (!result) return;
    if (!result.ok) {
      setError(toError(result));
      setViolations(result.violations ?? []);
      setOverwriteArmed(false);
      return;
    }
    setNameDraft('');
    setLocalDraft(false);
    setSaveOpen(false);
    await afterMutation(false);
  }

  async function onToggleLocal(preset: TaskPresetSummary, next: boolean) {
    const result = await setTaskPresetLocal(preset.name, next);
    if (!result) return;
    if (!result.ok) {
      setError(toError(result));
      setViolations(result.violations ?? []);
      return;
    }
    await afterMutation(false);
  }

  async function onDeleteConfirmed() {
    const target = deleteTarget;
    setDeleteTarget(null);
    if (!target) return;
    const result = await deleteTaskPreset(target.name);
    if (!result) return;
    if (!result.ok) {
      setError(toError(result));
      setViolations(result.violations ?? []);
      return;
    }
    // 删的是活动档时 shell 已清标记——重读让「当前」回「自定义」。
    await afterMutation(activePreset === target.name);
  }

  function closeSave() {
    setSaveOpen(false);
    setNameDraft('');
    setLocalDraft(false);
    setOverwriteArmed(false);
  }

  function presetSuffix(preset: TaskPresetSummary): string {
    if (preset.local === true) return ` · ${t('modelRoles.presetLocalMark')}`;
    if (preset.localInvalid === true) return ` · ${t('modelRoles.presetLocalInvalidMark')}`;
    return '';
  }

  const invalidLocalPresets = presets.filter((preset) => preset.localInvalid === true);
  const taggedPresets = presets.filter(
    (preset) => preset.local === true || preset.localInvalid === true,
  );

  const body = (
    <>
      <CollapseMotion visible={saveOpen}>
        <div id={saveBodyId} className="model-roles-collapse-motion">
          <div className="model-roles-preset-save">
            <Input
              type="text"
              className="model-roles-preset-name"
              aria-label={t('modelRoles.presetNameLabel')}
              value={nameDraft}
              placeholder={t('settings.presetNamePlaceholder')}
              autoFocus
              onChange={(event) => {
                setNameDraft(event.target.value);
                setOverwriteArmed(false);
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.nativeEvent.isComposing) void onSave();
                if (event.key === 'Escape') {
                  event.stopPropagation();
                  closeSave();
                }
              }}
            />
            <Checkbox
              label={t('modelRoles.presetLocalGroupOption')}
              checked={localDraft}
              onChange={(_, data) => setLocalDraft(data.checked === true)}
            />
            <Button
              type="button"
              appearance="primary"
              disabled={!nameDraft.trim()}
              onClick={() => void onSave()}
            >
              {overwriteArmed
                ? t('settings.presetOverwriteConfirm')
                : t('settings.presetSaveAction')}
            </Button>
            <Button type="button" appearance="subtle" onClick={closeSave}>
              {t('modelRoles.presetCancel')}
            </Button>
          </div>
        </div>
      </CollapseMotion>
      {taggedPresets.length > 0 ? (
        <div className="model-roles-preset-tags">
          {taggedPresets.map((preset) => (
            <Badge
              key={preset.name}
              appearance="tint"
              color={preset.local === true ? 'brand' : 'warning'}
            >
              {`${preset.name} · ${
                preset.local === true
                  ? t('modelRoles.presetLocalMark')
                  : t('modelRoles.presetLocalInvalidMark')
              }`}
            </Badge>
          ))}
        </div>
      ) : null}
      {invalidLocalPresets.length > 0 ? (
        <InlineNotice intent="warning" compact>
          {t('modelRoles.presetLocalInvalid', {
            names: invalidLocalPresets.map((preset) => preset.name).join(', '),
          })}
        </InlineNotice>
      ) : null}
      {error ? (
        <FieldError className="model-task-slot-meta is-invalid" role="alert">
          {error}
        </FieldError>
      ) : null}
      {violations.length > 0 ? (
        <ul className="model-task-slot-meta is-invalid">
          {violations.map((violation, index) => (
            <li key={`${violation.path}-${violation.keyId}-${violation.modelId}-${index}`}>
              {t('modelRoles.presetLocalViolationLine', {
                path: violation.path,
                keyId: violation.keyId,
                modelId: violation.modelId,
                reason: t(LOCAL_VIOLATION_REASON_KEYS[violation.reason]),
              })}
            </li>
          ))}
        </ul>
      ) : null}
    </>
  );

  return (
    <SettingsCard
      className="model-roles-preset"
      icon={<FluentIcon name="history" />}
      header={t('modelRoles.presetTitle')}
      description={t('modelRoles.presetCurrent', {
        name: activePreset ?? t('modelRoles.presetCustom'),
      })}
      action={
        <>
          <Select
            className="model-roles-preset-switch"
            aria-label={t('modelRoles.presetSwitchLabel')}
            value=""
            disabled={presets.length === 0}
            onChange={(event) => {
              void onApply(event.target.value);
            }}
          >
            <option value="">
              {presets.length > 0
                ? t('modelRoles.presetSwitchPlaceholder')
                : t('modelRoles.presetEmpty')}
            </option>
            {presets.map((p) => (
              <option key={p.name} value={p.name}>
                {t('modelRoles.presetOption', { name: p.name, n: p.slotCount })}
                {presetSuffix(p)}
                {activePreset === p.name ? ` ${t('modelRoles.presetActiveMark')}` : ''}
              </option>
            ))}
          </Select>
          <Button
            type="button"
            icon={
              <FluentIcon
                name="chevronDown"
                className={`model-roles-preset-chevron${saveOpen ? ' is-open' : ''}`}
              />
            }
            iconPosition="after"
            aria-expanded={saveOpen}
            aria-controls={saveOpen ? saveBodyId : undefined}
            onClick={() => (saveOpen ? closeSave() : setSaveOpen(true))}
          >
            {t('modelRoles.presetSaveAs')}
          </Button>
          <Menu>
            <MenuTrigger disableButtonEnhancement>
              <Button
                type="button"
                icon={<FluentIcon name="more" />}
                disabled={presets.length === 0}
              >
                {t('modelRoles.presetManage')}
              </Button>
            </MenuTrigger>
            <MenuPopover>
              <MenuList>
                {presets.map((p) => (
                  <Fragment key={p.name}>
                    <MenuItem
                      className="closure-menu-item--danger"
                      icon={<FluentIcon name="delete" />}
                      onClick={() => setDeleteTarget(p)}
                    >
                      {t('modelRoles.presetDeleteItem', { name: p.name })}
                      {presetSuffix(p)}
                      {activePreset === p.name ? ` ${t('modelRoles.presetActiveMark')}` : ''}
                    </MenuItem>
                    <MenuItem
                      onClick={() =>
                        void onToggleLocal(p, !(p.local === true || p.localInvalid === true))
                      }
                    >
                      {t(
                        p.local === true || p.localInvalid === true
                          ? 'modelRoles.presetLocalDisable'
                          : 'modelRoles.presetLocalEnable',
                        { name: p.name },
                      )}
                      {presetSuffix(p)}
                    </MenuItem>
                  </Fragment>
                ))}
              </MenuList>
            </MenuPopover>
          </Menu>
          <DeleteConfirmDialog
            open={deleteTarget !== null}
            title={t('settings.presetDeleteConfirmTitle', { name: deleteTarget?.name ?? '' })}
            description={t('settings.presetDeleteConfirmDesc')}
            confirmLabel={t('settings.presetDeleteConfirmAction')}
            cancelLabel={t('settings.presetCancel')}
            onConfirm={() => {
              void onDeleteConfirmed();
            }}
            onCancel={() => setDeleteTarget(null)}
          />
        </>
      }
    >
      {body}
    </SettingsCard>
  );
}
