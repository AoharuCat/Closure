import { useRef, useState } from 'react';
import type { ChangeEvent } from 'react';
import type { ModelConfig, TaskModelPoolEntry } from '@closure/shared-contracts';
import { taskModelPoolNameSchema } from '@closure/shared-contracts';
import { Button, FluentIcon, Input, Select } from '../../shared/components/fluent';
import {
  SettingsCard,
  SettingsExpander,
  SettingsGroup,
} from '../../shared/components/settings/SettingsCard';
import { refValue, staleOption, type RolesT } from './rolesModel';
import type { RolesSave } from './useRolesSave';
import { FieldError } from '../../shared/components/feedback';

/**
 * 「多模型讨论（模型池）」组（W9 design §14.3；9.8 创作模式 W1 的新外观）。池 = 议会多模型
 * 讨论的选模来源：派发时从池中随机抽一（同厂商家族只占一个抽位）。每个池一张
 * `SettingsExpander`（头部池名 + 成员数 + 删除；展开区成员列表 + 添加），底部内联「新建
 * 模型池」。
 *
 * 写侧纪律不变：删最后一个成员 = 整池删除（`.min(1)`，空数组不落盘）；已选成员在其它成员
 * 下拉里禁用；失效成员保持可选并标「已失效」（CR-006）；池名合法性 = 共享
 * taskModelPoolNameSchema 单源；成员源 = 已启用文本模型（CR-09-23-e9-8-16）。
 */
export function RolesPoolGroup({
  t,
  modelConfig,
  save,
  enabledOptions,
}: {
  t: RolesT;
  modelConfig: ModelConfig;
  save: RolesSave;
  /** 已启用文本模型（与写作环节同源，CLI 带徽标）。 */
  enabledOptions: Array<{ value: string; label: string }>;
}) {
  const [nameDraft, setNameDraft] = useState('');
  const [nameError, setNameError] = useState<string | null>(null);
  const [renamingPool, setRenamingPool] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [renameError, setRenameError] = useState<string | null>(null);
  const [expandedPools, setExpandedPools] = useState<Record<string, boolean>>({});

  // CR-09-23-e9-8-8：池编辑串行化（lost-update 防线）——快速连点时第二个 handler 闭包里的
  // modelConfig prop 还是旧快照，各自组装会互相覆盖。① latestConfigRef 镜像最新配置，每次
  // 编辑基于 ref 组装；② 在途写记 pendingWriteRef——在途期间 prop 仍是旧快照，挂起跟随；
  // prop 回灌本次写入对象后（或外部 reload / 失败回滚换来新配置时）恢复跟随；③ promise 链
  // 串行派发，每次发送捕获组装时的快照，落盘按序且后写包含先写。
  const latestConfigRef = useRef(modelConfig);
  const pendingWriteRef = useRef<ModelConfig | null>(null);
  if (pendingWriteRef.current === null) {
    latestConfigRef.current = modelConfig;
  } else if (modelConfig === pendingWriteRef.current) {
    pendingWriteRef.current = null;
    latestConfigRef.current = modelConfig;
  }
  const writeChainRef = useRef<Promise<void>>(Promise.resolve());

  function writePoolConfig(next: ModelConfig): void {
    const prev = latestConfigRef.current;
    latestConfigRef.current = next;
    pendingWriteRef.current = next;
    // save 不抛（失败 = toast + 回滚，返回 false）——失败不折断后续编辑链。
    writeChainRef.current = writeChainRef.current
      .then(() => save(next, prev))
      .then(() => {
        pendingWriteRef.current = null;
      });
  }

  const pools = latestConfigRef.current.pools ?? {};
  const poolEntries = Object.entries(pools);

  /** 成员值 → ref（`keyId::modelId` 首个分隔切分）。 */
  function parseMemberValue(next: string): TaskModelPoolEntry | undefined {
    const sepIdx = next.indexOf('::');
    if (sepIdx <= 0) return undefined; // 畸形值整条忽略（CR-007 纪律）
    return { keyId: next.slice(0, sepIdx), modelId: next.slice(sepIdx + 2) };
  }

  function onPoolAdd() {
    const name = nameDraft.trim();
    if (!name) return;
    // handler 内现读 ref（非 render 闭包快照）——串行链上的第二次编辑基于最新态。
    const poolsNow = latestConfigRef.current.pools ?? {};
    if (!taskModelPoolNameSchema.safeParse(name).success) {
      setNameError(t('settings.modelPoolNameInvalid'));
      return;
    }
    if (Object.hasOwn(poolsNow, name)) {
      setNameError(t('settings.modelPoolNameExists'));
      return;
    }
    // 新池以首个可选模型起步（空池是 schema 非法态）。
    const first = enabledOptions[0];
    const member = first ? parseMemberValue(first.value) : undefined;
    if (!member) return;
    writePoolConfig({ ...latestConfigRef.current, pools: { ...poolsNow, [name]: [member] } });
    setNameDraft('');
    setNameError(null);
  }

  function startPoolRename(name: string) {
    setRenamingPool(name);
    setRenameDraft(name);
    setRenameError(null);
  }

  function cancelPoolRename() {
    setRenamingPool(null);
    setRenameDraft('');
    setRenameError(null);
  }

  function onPoolRenameConfirm(oldName: string) {
    const nextName = renameDraft.trim();
    if (!nextName) return;
    if (nextName === oldName) {
      cancelPoolRename();
      return;
    }
    if (!taskModelPoolNameSchema.safeParse(nextName).success) {
      setRenameError(t('settings.modelPoolNameInvalid'));
      return;
    }
    const poolsNow = latestConfigRef.current.pools ?? {};
    if (!Object.hasOwn(poolsNow, oldName)) {
      cancelPoolRename();
      return;
    }
    if (Object.hasOwn(poolsNow, nextName)) {
      setRenameError(t('settings.modelPoolNameExists'));
      return;
    }
    const nextPools = Object.fromEntries(
      Object.entries(poolsNow).map(([k, v]) => [k === oldName ? nextName : k, v]),
    );
    writePoolConfig({ ...latestConfigRef.current, pools: nextPools });
    setExpandedPools((prev) => {
      if (!Object.hasOwn(prev, oldName)) return prev;
      const next = { ...prev, [nextName]: prev[oldName]! };
      delete next[oldName];
      return next;
    });
    cancelPoolRename();
  }

  function onPoolRemove(name: string) {
    if (renamingPool === name) {
      cancelPoolRename();
    }
    const next = { ...(latestConfigRef.current.pools ?? {}) };
    delete next[name];
    writePoolConfig({
      ...latestConfigRef.current,
      pools: Object.keys(next).length > 0 ? next : undefined,
    });
  }

  function onPoolMemberAdd(name: string) {
    const poolsNow = latestConfigRef.current.pools ?? {};
    const members = poolsNow[name];
    if (!members) return;
    const taken = new Set(members.map(refValue));
    const candidate = enabledOptions.find((opt) => !taken.has(opt.value));
    const member = candidate ? parseMemberValue(candidate.value) : undefined;
    if (!member) return; // 全部已选——无可加（添加钮本就 disabled）
    writePoolConfig({
      ...latestConfigRef.current,
      pools: { ...poolsNow, [name]: [...members, member] },
    });
  }

  function onPoolMemberRemove(name: string, index: number) {
    const poolsNow = latestConfigRef.current.pools ?? {};
    const members = poolsNow[name];
    if (!members || index < 0 || index >= members.length) return;
    if (members.length === 1) {
      onPoolRemove(name); // 最后一个成员 = 整池删除
      return;
    }
    writePoolConfig({
      ...latestConfigRef.current,
      pools: { ...poolsNow, [name]: members.filter((_, i) => i !== index) },
    });
  }

  function onPoolMemberChange(name: string, index: number, event: ChangeEvent<HTMLSelectElement>) {
    const poolsNow = latestConfigRef.current.pools ?? {};
    const members = poolsNow[name];
    if (!members || !members[index]) return;
    const member = parseMemberValue(event.target.value);
    if (!member) return;
    const next = [...members];
    next[index] = member;
    writePoolConfig({ ...latestConfigRef.current, pools: { ...poolsNow, [name]: next } });
  }

  return (
    <SettingsGroup
      className="model-roles-pools"
      title={t('modelRoles.poolsTitle')}
      description={t('settings.modelPoolsHint')}
    >
      {poolEntries.length === 0 ? (
        <SettingsCard description={t('settings.modelPoolsEmptyHint')} />
      ) : null}
      {poolEntries.map(([name, members]) => {
        const taken = new Set(members.map(refValue));
        const addable = enabledOptions.some((opt) => !taken.has(opt.value));
        const isRenaming = renamingPool === name;
        return (
          <SettingsExpander
            key={name}
            className="model-roles-pool"
            icon={<FluentIcon name="people" />}
            header={name}
            description={
              isRenaming && renameError ? (
                <>
                  <span>{t('modelRoles.poolMemberCount', { n: members.length })}</span>
                  <FieldError
                    className="model-roles-pool-rename-error model-task-slot-meta is-invalid"
                    role="alert"
                  >
                    {renameError}
                  </FieldError>
                </>
              ) : (
                t('modelRoles.poolMemberCount', { n: members.length })
              )
            }
            expanded={Boolean(expandedPools[name])}
            onExpandedChange={(next) => {
              setExpandedPools((prev) => ({ ...prev, [name]: next }));
            }}
            action={
              isRenaming ? (
                <div
                  className="model-roles-pool-rename"
                  onClick={(event) => event.stopPropagation()}
                >
                  <Input
                    type="text"
                    className="model-roles-pool-rename-input"
                    aria-label={`${t('settings.modelPoolRename')}: ${name}`}
                    value={renameDraft}
                    placeholder={t('settings.modelPoolNamePlaceholder')}
                    autoFocus
                    onChange={(event) => {
                      setRenameDraft(event.target.value);
                      setRenameError(null);
                    }}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                        event.preventDefault();
                        onPoolRenameConfirm(name);
                      } else if (event.key === 'Escape') {
                        event.stopPropagation();
                        cancelPoolRename();
                      }
                    }}
                  />
                  <Button
                    type="button"
                    size="small"
                    appearance="primary"
                    disabled={!renameDraft.trim()}
                    onClick={() => onPoolRenameConfirm(name)}
                  >
                    {t('settings.modelPoolRenameSave')}
                  </Button>
                  <Button type="button" size="small" appearance="subtle" onClick={cancelPoolRename}>
                    {t('settings.modelPoolRenameCancel')}
                  </Button>
                </div>
              ) : (
                <>
                  <Button
                    type="button"
                    appearance="subtle"
                    icon={<FluentIcon name="edit" />}
                    title={t('settings.modelPoolRename')}
                    aria-label={`${t('settings.modelPoolRename')}: ${name}`}
                    onClick={() => startPoolRename(name)}
                  />
                  <Button
                    type="button"
                    appearance="subtle"
                    icon={<FluentIcon name="delete" />}
                    title={t('settings.modelPoolDelete')}
                    aria-label={`${t('settings.modelPoolDelete')}: ${name}`}
                    onClick={() => onPoolRemove(name)}
                  />
                </>
              )
            }
          >
            <div className="model-roles-pool-body">
              {members.map((member, index) => {
                const value = refValue(member);
                const stale = !enabledOptions.some((opt) => opt.value === value)
                  ? staleOption(t, member)
                  : null;
                // 去重第一道：本池其它成员已选的选项禁用（本条目自身保持选中可回显）。
                const takenByOthers = new Set(members.filter((_, i) => i !== index).map(refValue));
                return (
                  <div className="model-fallback-entry" key={`${value}::${index}`}>
                    <span className="model-fallback-entry-order">{index + 1}</span>
                    <div className="model-fallback-entry-model">
                      <Select
                        className="form-field-input"
                        aria-label={t('settings.modelPoolMemberModel')}
                        value={value}
                        onChange={(event) => onPoolMemberChange(name, index, event)}
                      >
                        {stale ? <option value={stale.value}>{stale.label}</option> : null}
                        {enabledOptions.map((opt) => (
                          <option
                            key={opt.value}
                            value={opt.value}
                            disabled={takenByOthers.has(opt.value)}
                          >
                            {opt.label}
                          </option>
                        ))}
                      </Select>
                    </div>
                    <span className="model-fallback-entry-actions">
                      <Button
                        type="button"
                        appearance="subtle"
                        size="small"
                        className="model-fallback-entry-action"
                        icon={<FluentIcon name="close" />}
                        title={t('settings.modelPoolMemberRemove')}
                        aria-label={`${t('settings.modelPoolMemberRemove')}: ${name} ${index + 1}`}
                        onClick={() => onPoolMemberRemove(name, index)}
                      />
                    </span>
                  </div>
                );
              })}
              <Button
                type="button"
                appearance="subtle"
                size="small"
                className="model-roles-add"
                icon={<FluentIcon name="add" />}
                disabled={!addable}
                onClick={() => onPoolMemberAdd(name)}
              >
                {t('settings.modelPoolMemberAdd')}
              </Button>
            </div>
          </SettingsExpander>
        );
      })}
      <SettingsCard
        className="model-roles-pool-new"
        icon={<FluentIcon name="add" />}
        header={t('modelRoles.poolNewTitle')}
        action={
          <>
            <Input
              type="text"
              className="model-roles-pool-name"
              aria-label={t('settings.modelPoolNameLabel')}
              value={nameDraft}
              placeholder={t('settings.modelPoolNamePlaceholder')}
              onChange={(event) => {
                setNameDraft(event.target.value);
                setNameError(null);
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.nativeEvent.isComposing) onPoolAdd();
              }}
            />
            <Button
              type="button"
              disabled={!nameDraft.trim() || enabledOptions.length === 0}
              onClick={onPoolAdd}
            >
              {t('settings.modelPoolAddAction')}
            </Button>
          </>
        }
      >
        {nameError ? (
          <FieldError className="model-task-slot-meta is-invalid" role="alert">
            {nameError}
          </FieldError>
        ) : null}
      </SettingsCard>
    </SettingsGroup>
  );
}
