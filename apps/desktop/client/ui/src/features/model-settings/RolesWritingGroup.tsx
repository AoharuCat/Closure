import { useState } from 'react';
import type { ChangeEvent, ReactNode } from 'react';
import type {
  ModelConfig,
  ModelRef,
  SlotAssignment,
  SlotFallbackEntry,
  TaskModelSlot,
  ThinkingKind,
} from '@closure/shared-contracts';
import { isCliProtocol, validateCustom } from '@closure/shared-contracts';
import { Button, FluentIcon, Input, Select } from '../../shared/components/fluent';
import type { FluentIconName } from '../../shared/components/fluent';
import {
  SettingsCard,
  SettingsExpander,
  SettingsGroup,
} from '../../shared/components/settings/SettingsCard';
import {
  DIALOGUE_SLOTS,
  REVIEW_FINE_SLOTS,
  REVIEW_MAIN_SLOT,
  THINKING_LEVEL_KEYS,
  UNIFIED_LEVELS,
  WRITING_SLOTS,
  entrySelectThinkingValue,
  formatTokenCount,
  omitDraft,
  refValue,
  removeTaskSlot,
  slotThinkingInfo,
  cliModelCapabilities,
  staleOption,
  thinkingSelectValue,
  type RolesT,
  type SlotDef,
} from './rolesModel';
import type { CliModelDiscoveries } from './useCliModelDiscovery';

type Props = {
  t: RolesT;
  modelConfig: ModelConfig;
  /** 写入（await + 失败回滚由页面提供，见 useRolesSave）。 */
  save: (next: ModelConfig) => void;
  taskModelOptions: Array<{ value: string; label: string }>;
  cliDiscoveries?: CliModelDiscoveries;
};

/** 「写作流程」组：对话与规划 / 写作 / 审核与细分审核档；每项为可展开卡（换模型重置思考与回退链，自动档删键）。 */
export function RolesWritingGroup({
  t,
  modelConfig,
  save,
  taskModelOptions,
  cliDiscoveries = {},
}: Props) {
  // custom 档草稿（per-slot + per-回退条目——条目键 `${slot}::fb::${index}`）。草稿属于
  // 当前模型，换模型 / 回自动时清掉。
  const [customDrafts, setCustomDrafts] = useState<Record<string, string>>({});

  const hasTaskDesignations =
    modelConfig.taskModels !== undefined && Object.keys(modelConfig.taskModels).length > 0;

  function currentSlots(): Partial<Record<TaskModelSlot, SlotAssignment>> {
    return modelConfig.taskModels ?? {};
  }

  function writeSlots(taskModels: Partial<Record<TaskModelSlot, SlotAssignment>>) {
    save({ ...modelConfig, taskModels });
  }

  // ── 主指派 ──

  function onTaskSlotChange(slot: TaskModelSlot, event: ChangeEvent<HTMLSelectElement>) {
    const next = event.target.value;
    const current = currentSlots();
    setCustomDrafts((drafts) => omitDraft(drafts, slot));
    if (!next) {
      // 只有空值选项是「自动」清除动作；键已缺席时不写（no-op 重选不覆盖配置）。
      if (!(slot in current)) return;
      writeSlots(removeTaskSlot(current, slot));
      return;
    }
    // CR-007：无分隔符的非空值是畸形值（真实选项不会产生）——整条忽略，不当「自动」删指派。
    const sepIdx = next.indexOf('::');
    if (sepIdx < 0) return;
    // 换模型时思考策略重置为 auto（fresh 对象天然丢弃 thinking / thinkingCustom / fallbacks）。
    writeSlots({
      ...current,
      [slot]: { keyId: next.slice(0, sepIdx), modelId: next.slice(sepIdx + 2) },
    });
  }

  /** 思考档 select 变更：auto=清策略位 / 统一档=落 thinking / custom=入草稿态。 */
  function onThinkingChange(slot: TaskModelSlot, event: ChangeEvent<HTMLSelectElement>) {
    const next = event.target.value;
    const current = currentSlots();
    const assignment = current[slot];
    if (!assignment) return;
    const info = thinkingInfoOf(assignment);
    if (
      next !== 'auto' &&
      (!info ||
        !info.protocolSupported ||
        (next === 'custom'
          ? info.customHint === 'none'
          : !info.levels.some((level) => level === next)))
    )
      return;
    const { thinking: _thinking, thinkingCustom: _custom, ...base } = assignment;
    if (next === 'custom') {
      // 只入草稿不落配置（thinkingCustom min(1) + 「不认识界面拦截不发」）。
      setCustomDrafts((drafts) => ({ ...drafts, [slot]: assignment.thinkingCustom ?? '' }));
      return;
    }
    setCustomDrafts((drafts) => omitDraft(drafts, slot));
    if (next === 'auto') {
      if (!assignment.thinking && !assignment.thinkingCustom) return; // no-op 重选
      writeSlots({ ...current, [slot]: base });
      return;
    }
    const level = UNIFIED_LEVELS.find((l) => l === next);
    if (!level) return; // 合成畸形值（CR-007 纪律）——整条忽略
    if (level === assignment.thinking && !assignment.thinkingCustom) return; // no-op 重选
    writeSlots({ ...current, [slot]: { ...base, thinking: level } });
  }

  /** 自定义值输入：草稿即时更新；合法值（validateCustom 过）才落配置，非法只标红不发。 */
  function onThinkingCustomChange(
    slot: TaskModelSlot,
    event: ChangeEvent<HTMLInputElement>,
    kind: ThinkingKind | undefined,
  ) {
    const draft = event.target.value;
    setCustomDrafts((drafts) => ({ ...drafts, [slot]: draft }));
    const current = currentSlots();
    const assignment = current[slot];
    if (!assignment || !kind || thinkingInfoOf(assignment)?.customHint === 'none') return;
    const { thinking: _thinking, thinkingCustom: _custom, ...base } = assignment;
    const trimmed = draft.trim();
    if (!trimmed) {
      // 清空回零：丢掉已存 custom（生效策略回 auto；select 由草稿态停在 custom 等输入）。
      if (!assignment.thinkingCustom && !assignment.thinking) return;
      writeSlots({ ...current, [slot]: base });
      return;
    }
    const result = validateCustom(kind, trimmed);
    if (!result.ok) return; // 非法 → 不落盘不发送（UI 拦截）
    writeSlots({ ...current, [slot]: { ...base, thinkingCustom: result.value } });
  }

  // ── 回退链 ──

  /** 回退链写侧单源：空链剥 fallbacks 键（二态契约）。 */
  function writeFallbackEntries(slot: TaskModelSlot, entries: SlotFallbackEntry[]) {
    const current = currentSlots();
    const assignment = current[slot];
    if (!assignment) return;
    const { fallbacks: _old, ...base } = assignment;
    writeSlots({ ...current, [slot]: entries.length > 0 ? { ...base, fallbacks: entries } : base });
  }

  function onFallbackEntryModelChange(
    slot: TaskModelSlot,
    index: number,
    event: ChangeEvent<HTMLSelectElement>,
  ) {
    const next = event.target.value;
    const entries = [...(currentSlots()[slot]?.fallbacks ?? [])];
    if (!entries[index]) return;
    const sepIdx = next.indexOf('::');
    if (sepIdx < 0) return; // 畸形值整条忽略（CR-007 纪律）
    // 换模型 = 思考策略重置 auto（fresh 条目）；草稿随模型切换作废。
    entries[index] = { keyId: next.slice(0, sepIdx), modelId: next.slice(sepIdx + 2) };
    setCustomDrafts((drafts) => omitDraft(drafts, `${slot}::fb::${index}`));
    writeFallbackEntries(slot, entries);
  }

  function onFallbackAdd(slot: TaskModelSlot) {
    const assignment = currentSlots()[slot];
    if (!assignment) return;
    const entries = assignment.fallbacks ?? [];
    const taken = new Set([refValue(assignment), ...entries.map(refValue)]);
    const candidate = taskModelOptions.find((opt) => !taken.has(opt.value));
    if (!candidate) return; // 全部已选——无可加（添加钮本就 disabled）
    const sepIdx = candidate.value.indexOf('::');
    writeFallbackEntries(slot, [
      ...entries,
      { keyId: candidate.value.slice(0, sepIdx), modelId: candidate.value.slice(sepIdx + 2) },
    ]);
  }

  function onFallbackRemove(slot: TaskModelSlot, index: number) {
    const entries = currentSlots()[slot]?.fallbacks ?? [];
    if (index < 0 || index >= entries.length) return;
    writeFallbackEntries(
      slot,
      entries.filter((_, i) => i !== index),
    );
    // 草稿键随条目左移一位对齐（删除点之后的条目索引各 -1）。
    setCustomDrafts((drafts) => {
      const hasDraftInRange = entries.some((_, i) => i >= index && `${slot}::fb::${i}` in drafts);
      if (!hasDraftInRange) return drafts;
      const nextDrafts = { ...drafts };
      for (let i = index; i < entries.length - 1; i += 1) {
        const src = drafts[`${slot}::fb::${i + 1}`];
        if (src !== undefined) nextDrafts[`${slot}::fb::${i}`] = src;
        else delete nextDrafts[`${slot}::fb::${i}`];
      }
      delete nextDrafts[`${slot}::fb::${entries.length - 1}`];
      return nextDrafts;
    });
  }

  function onFallbackMove(slot: TaskModelSlot, index: number, dir: -1 | 1) {
    const entries = [...(currentSlots()[slot]?.fallbacks ?? [])];
    const target = index + dir;
    if (target < 0 || target >= entries.length) return;
    [entries[index], entries[target]] = [entries[target]!, entries[index]!];
    writeFallbackEntries(slot, entries);
    // 草稿随条目对调。
    const keyA = `${slot}::fb::${index}`;
    const keyB = `${slot}::fb::${target}`;
    setCustomDrafts((drafts) => {
      if (!(keyA in drafts) && !(keyB in drafts)) return drafts;
      return { ...drafts, [keyA]: drafts[keyB]!, [keyB]: drafts[keyA]! };
    });
  }

  /** 条目思考档变更（mirror onThinkingChange，条目靶向 + 条目键草稿）。 */
  function onFallbackThinkingChange(
    slot: TaskModelSlot,
    index: number,
    event: ChangeEvent<HTMLSelectElement>,
  ) {
    const next = event.target.value;
    const entries = [...(currentSlots()[slot]?.fallbacks ?? [])];
    const entry = entries[index];
    if (!entry) return;
    const info = thinkingInfoOf(entry);
    if (
      next !== 'auto' &&
      (!info ||
        !info.protocolSupported ||
        (next === 'custom'
          ? info.customHint === 'none'
          : !info.levels.some((level) => level === next)))
    )
      return;
    const base: SlotFallbackEntry = { keyId: entry.keyId, modelId: entry.modelId };
    const draftKey = `${slot}::fb::${index}`;
    if (next === 'custom') {
      setCustomDrafts((drafts) => ({ ...drafts, [draftKey]: entry.thinkingCustom ?? '' }));
      return;
    }
    setCustomDrafts((drafts) => omitDraft(drafts, draftKey));
    if (next === 'auto') {
      entries[index] = base;
      writeFallbackEntries(slot, entries);
      return;
    }
    const level = UNIFIED_LEVELS.find((l) => l === next);
    if (!level) return;
    entries[index] = { ...base, thinking: level };
    writeFallbackEntries(slot, entries);
  }

  /** 条目自定义思考值输入（mirror onThinkingCustomChange，条目靶向）。 */
  function onFallbackThinkingCustomChange(
    slot: TaskModelSlot,
    index: number,
    event: ChangeEvent<HTMLInputElement>,
    kind: ThinkingKind | undefined,
  ) {
    const draft = event.target.value;
    const draftKey = `${slot}::fb::${index}`;
    setCustomDrafts((drafts) => ({ ...drafts, [draftKey]: draft }));
    const entries = [...(currentSlots()[slot]?.fallbacks ?? [])];
    const entry = entries[index];
    if (!entry || !kind || thinkingInfoOf(entry)?.customHint === 'none') return;
    const base: SlotFallbackEntry = { keyId: entry.keyId, modelId: entry.modelId };
    const trimmed = draft.trim();
    if (!trimmed) {
      entries[index] = base;
      writeFallbackEntries(slot, entries);
      return;
    }
    const result = validateCustom(kind, trimmed);
    if (!result.ok) return;
    entries[index] = { ...base, thinkingCustom: result.value };
    writeFallbackEntries(slot, entries);
  }

  // ── 渲染 ──

  function keyProtocolOf(keyId: string) {
    return modelConfig.keys.find((key) => key.id === keyId)?.protocol;
  }
  function thinkingInfoOf(assignment: SlotAssignment | SlotFallbackEntry) {
    const key = modelConfig.keys.find((entry) => entry.id === assignment.keyId);
    return slotThinkingInfo(
      assignment,
      key?.protocol,
      cliModelCapabilities(key, assignment.modelId, cliDiscoveries),
    );
  }

  /**
   * 思考控件：select（auto + levels + custom…）+ 自定义输入 + 能力说明（外显形态 + 输出上限）。
   * 无思考档案的模型返回 null。
   */
  function renderThinkingControl(slot: TaskModelSlot, assignment: SlotAssignment) {
    // CR-006：合法性还看所指 key 的协议——挂错协议时档位整组不出。
    const keyProtocol = keyProtocolOf(assignment.keyId);
    const info = thinkingInfoOf(assignment);
    if (!info) return null;
    // CR-016 回显兜底：存量策略对该模型非法时回显 auto + 一行提示（不擅自改写存量值）。
    const storedLevelIllegal =
      assignment.thinking !== undefined &&
      assignment.thinking !== 'auto' &&
      !(
        info.levels.includes(assignment.thinking) &&
        (assignment.thinking !== 'off' || info.offLegal)
      );
    const storedCustomIllegal = !!assignment.thinkingCustom && info.customHint === 'none';
    // 有档位的模型挂错协议 → 全档不可注入（gemini 档位恒空，走透传未确证说明）。
    const protocolBlocked = info.levels.length > 0 && !info.protocolSupported;
    const editingCustom = customDrafts[slot];
    const selectValue =
      protocolBlocked || storedLevelIllegal || storedCustomIllegal
        ? 'auto'
        : thinkingSelectValue(assignment, editingCustom);
    const inCustom = selectValue === 'custom' && info.customHint !== 'none';
    const customDraftRaw = editingCustom ?? assignment.thinkingCustom;
    const customInvalid =
      selectValue === 'custom' &&
      customDraftRaw !== undefined &&
      customDraftRaw.trim() !== '' &&
      (!info.kind || !validateCustom(info.kind, customDraftRaw.trim()).ok);
    const metaParts: string[] = [];
    if (info.externalBadge === 'none') metaParts.push(t('settings.thinkingExternalNone'));
    else if (info.externalBadge === 'returns')
      metaParts.push(t('settings.thinkingExternalReturns'));
    if (info.limits) {
      metaParts.push(
        t('settings.thinkingOutputLimit', { limit: formatTokenCount(info.limits.maxOutputTokens) }),
      );
    }
    return (
      <div className="model-roles-thinking">
        <label className="model-roles-field">
          <span className="model-roles-field-label">{t('settings.thinkingLevel')}</span>
          <Select
            className="model-roles-field-control"
            value={selectValue}
            onChange={(event) => onThinkingChange(slot, event)}
          >
            <option value="auto">{t('settings.thinkingAuto')}</option>
            {protocolBlocked ? null : (
              <>
                {info.levels.map((level) => (
                  <option
                    key={level}
                    value={level}
                    disabled={level === 'off' && !info.offLegal}
                    title={
                      level === 'off' && !info.offLegal
                        ? t('settings.thinkingForcedReason')
                        : undefined
                    }
                  >
                    {t(THINKING_LEVEL_KEYS[level])}
                  </option>
                ))}
                {info.customHint !== 'none' ? (
                  <option value="custom">{t('settings.thinkingCustom')}</option>
                ) : null}
              </>
            )}
          </Select>
        </label>
        {inCustom ? (
          // 提示放 label 外——label 内多 span 会污染 getByLabelText 的整标签精确匹配。
          <label className="model-roles-field">
            <span className="model-roles-field-label">{t('settings.thinkingCustomLabel')}</span>
            {info.customHint === 'numeric' ? (
              <Input
                type="number"
                className="model-roles-field-control model-roles-field-control--narrow"
                min={info.numericRange?.[0]}
                max={info.numericRange?.[1]}
                step={1}
                value={customDraftRaw ?? ''}
                onChange={(event) => onThinkingCustomChange(slot, event, info.kind)}
              />
            ) : (
              <>
                <Input
                  type="text"
                  className="model-roles-field-control"
                  list={`thinking-custom-options-${slot}`}
                  value={customDraftRaw ?? ''}
                  onChange={(event) => onThinkingCustomChange(slot, event, info.kind)}
                />
                <datalist id={`thinking-custom-options-${slot}`}>
                  {(info.customEnumValues ?? []).map((v) => (
                    <option key={v} value={v} />
                  ))}
                </datalist>
              </>
            )}
          </label>
        ) : null}
        {inCustom ? (
          <p className={`model-task-slot-meta${customInvalid ? ' is-invalid' : ''}`}>
            {customInvalid
              ? t('settings.thinkingCustomInvalid')
              : info.customHint === 'numeric'
                ? t('settings.thinkingCustomNumericHint', {
                    min: info.numericRange?.[0] ?? 0,
                    max: info.numericRange?.[1] ?? 0,
                  })
                : t('settings.thinkingCustomEnumHint')}
          </p>
        ) : null}
        {info.cliCapabilitiesKnown !== undefined ? (
          <>
            {!info.cliCapabilitiesKnown ? (
              <p className="model-task-slot-meta">
                {t('settings.cliParameterCapabilitiesUnknown')}
              </p>
            ) : null}
            {info.cliCapabilitiesKnown && info.levels.length === 0 ? (
              <p className="model-task-slot-meta">{t('settings.cliThinkingUnavailable')}</p>
            ) : null}
            {info.cliCapabilitiesKnown && !info.outputSupported ? (
              <p className="model-task-slot-meta">{t('settings.cliOutputLimitUnavailable')}</p>
            ) : null}
          </>
        ) : info.levels.length === 0 ? (
          <p className="model-task-slot-meta">{t('settings.thinkingPassthroughUnverified')}</p>
        ) : null}
        {protocolBlocked ? (
          <p className="model-task-slot-meta">
            {t('settings.thinkingProtocolUnsupported', {
              protocol: t(
                keyProtocol === 'anthropic-compatible'
                  ? 'settings.protocolAnthropicCompatible'
                  : 'settings.protocolOpenAICompatible',
              ),
            })}
          </p>
        ) : null}
        {!protocolBlocked && (storedLevelIllegal || storedCustomIllegal) ? (
          <p className="model-task-slot-meta">
            {t(
              isCliProtocol(keyProtocol ?? '')
                ? info.cliCapabilitiesKnown
                  ? 'settings.cliStoredPolicyUnsupported'
                  : 'settings.cliStoredPolicyUnverified'
                : 'settings.thinkingStoredPolicyDropped',
            )}
          </p>
        ) : null}
        {metaParts.length > 0 ? (
          <p className="model-task-slot-meta">{metaParts.join(' · ')}</p>
        ) : null}
      </div>
    );
  }

  /** 回退链：每项一行（序号、模型、思考、上移 / 下移 / 删除）+「添加回退模型」。 */
  function renderFallbackChain(slot: TaskModelSlot, assignment: SlotAssignment) {
    const entries = assignment.fallbacks ?? [];
    const primaryValue = refValue(assignment);
    const addable = taskModelOptions.some(
      (opt) => opt.value !== primaryValue && !entries.some((e) => refValue(e) === opt.value),
    );
    return (
      <div className="model-fallback-chain model-roles-fallback">
        <span className="model-fallback-chain-label">{t('settings.fallbackChain')}</span>
        {entries.length === 0 ? (
          <p className="model-fallback-chain-hint">{t('settings.fallbackChainHint')}</p>
        ) : (
          entries.map((entry, index) => {
            const value = refValue(entry);
            // 去重第一道：主指派 + 前序条目已选的选项禁用（本条目自身保持选中可回显）。
            const taken = new Set([primaryValue, ...entries.slice(0, index).map(refValue)]);
            const stale = !taskModelOptions.some((opt) => opt.value === value)
              ? staleOption(t, entry)
              : null;
            const entryInfo = thinkingInfoOf(entry);
            const entryProtocolBlocked =
              !!entryInfo && entryInfo.levels.length > 0 && !entryInfo.protocolSupported;
            const draftKey = `${slot}::fb::${index}`;
            const editingCustom = customDrafts[draftKey];
            const entrySelectValue = entryInfo
              ? entrySelectThinkingValue(entry, entryInfo, editingCustom)
              : 'hidden';
            const entryCustomDraftRaw = editingCustom ?? entry.thinkingCustom;
            return (
              <div className="model-fallback-entry" key={`${value}::${index}`}>
                <span className="model-fallback-entry-order">{index + 1}</span>
                <label className="form-field-input-row model-fallback-entry-model">
                  <span className="form-field-input-label">{t('settings.fallbackEntryModel')}</span>
                  <Select
                    className="form-field-input"
                    value={value}
                    onChange={(event) => onFallbackEntryModelChange(slot, index, event)}
                  >
                    {stale ? <option value={stale.value}>{stale.label}</option> : null}
                    {taskModelOptions.map((opt) => (
                      <option key={opt.value} value={opt.value} disabled={taken.has(opt.value)}>
                        {opt.label}
                      </option>
                    ))}
                  </Select>
                </label>
                {entryInfo ? (
                  <label className="form-field-input-row model-fallback-entry-thinking">
                    <span className="form-field-input-label">{t('settings.thinkingLevel')}</span>
                    <Select
                      className="form-field-input"
                      value={entrySelectValue}
                      onChange={(event) => onFallbackThinkingChange(slot, index, event)}
                    >
                      <option value="auto">{t('settings.thinkingAuto')}</option>
                      {entryProtocolBlocked ? null : (
                        <>
                          {entryInfo.levels.map((level) => (
                            <option
                              key={level}
                              value={level}
                              disabled={level === 'off' && !entryInfo.offLegal}
                            >
                              {t(THINKING_LEVEL_KEYS[level])}
                            </option>
                          ))}
                          {entryInfo.customHint !== 'none' ? (
                            <option value="custom">{t('settings.thinkingCustom')}</option>
                          ) : null}
                        </>
                      )}
                    </Select>
                  </label>
                ) : null}
                {entryInfo?.cliCapabilitiesKnown === false ? (
                  <p className="model-task-slot-meta">
                    {t('settings.cliParameterCapabilitiesUnknown')}
                  </p>
                ) : null}
                {entryInfo?.cliCapabilitiesKnown !== undefined &&
                (entry.thinkingCustom ||
                  (entry.thinking !== undefined &&
                    entry.thinking !== 'auto' &&
                    !entryInfo.levels.includes(entry.thinking))) ? (
                  <p className="model-task-slot-meta">
                    {t(
                      entryInfo.cliCapabilitiesKnown
                        ? 'settings.cliStoredPolicyUnsupported'
                        : 'settings.cliStoredPolicyUnverified',
                    )}
                  </p>
                ) : null}
                {entrySelectValue === 'custom' && entryInfo && entryInfo.customHint !== 'none' ? (
                  <label className="form-field-input-row model-fallback-entry-custom">
                    <span className="form-field-input-label">
                      {t('settings.thinkingCustomLabel')}
                    </span>
                    {entryInfo.customHint === 'numeric' ? (
                      <Input
                        type="number"
                        className="form-field-input form-field-input-narrow"
                        min={entryInfo.numericRange?.[0]}
                        max={entryInfo.numericRange?.[1]}
                        step={1}
                        value={entryCustomDraftRaw ?? ''}
                        onChange={(event) =>
                          onFallbackThinkingCustomChange(slot, index, event, entryInfo.kind)
                        }
                      />
                    ) : (
                      <Input
                        type="text"
                        className="form-field-input"
                        value={entryCustomDraftRaw ?? ''}
                        onChange={(event) =>
                          onFallbackThinkingCustomChange(slot, index, event, entryInfo.kind)
                        }
                      />
                    )}
                  </label>
                ) : null}
                <span className="model-fallback-entry-actions">
                  <Button
                    type="button"
                    appearance="subtle"
                    size="small"
                    className="model-fallback-entry-action"
                    disabled={index === 0}
                    title={t('settings.fallbackMoveUp')}
                    aria-label={t('settings.fallbackMoveUp')}
                    icon={<FluentIcon name="chevronUp" />}
                    onClick={() => onFallbackMove(slot, index, -1)}
                  />
                  <Button
                    type="button"
                    appearance="subtle"
                    size="small"
                    className="model-fallback-entry-action"
                    disabled={index === entries.length - 1}
                    title={t('settings.fallbackMoveDown')}
                    aria-label={t('settings.fallbackMoveDown')}
                    icon={<FluentIcon name="chevronDown" />}
                    onClick={() => onFallbackMove(slot, index, 1)}
                  />
                  <Button
                    type="button"
                    appearance="subtle"
                    size="small"
                    className="model-fallback-entry-action"
                    title={t('settings.fallbackRemove')}
                    aria-label={t('settings.fallbackRemove')}
                    icon={<FluentIcon name="delete" />}
                    onClick={() => onFallbackRemove(slot, index)}
                  />
                </span>
              </div>
            );
          })
        )}
        <Button
          type="button"
          appearance="subtle"
          size="small"
          className="model-roles-add"
          icon={<FluentIcon name="add" />}
          disabled={!addable}
          onClick={() => onFallbackAdd(slot)}
        >
          {t('settings.fallbackAdd')}
        </Button>
      </div>
    );
  }

  /** 收起时头部说明后补一句摘要（思考档 / 回退数），不展开也看得到要紧设置。 */
  function slotSummary(assignment: SlotAssignment | undefined): string | null {
    if (!assignment) return null;
    const parts: string[] = [];
    if (assignment.thinkingCustom) {
      parts.push(t('modelRoles.summaryThinking', { level: assignment.thinkingCustom }));
    } else if (assignment.thinking && assignment.thinking !== 'auto') {
      parts.push(
        t('modelRoles.summaryThinking', { level: t(THINKING_LEVEL_KEYS[assignment.thinking]) }),
      );
    }
    const fallbackCount = assignment.fallbacks?.length ?? 0;
    if (fallbackCount > 0) parts.push(t('modelRoles.summaryFallbacks', { n: fallbackCount }));
    return parts.length > 0 ? parts.join(' · ') : null;
  }

  function renderSlot({ slot, labelKey, descKey }: SlotDef, icon?: FluentIconName) {
    const assignment = modelConfig.taskModels?.[slot];
    const value = assignment ? refValue(assignment) : '';
    // CR-006：配置的 ref 已不在可选项里时保持可选并标「已失效」，不显示成误导的「自动」。
    const stale =
      assignment && !taskModelOptions.some((opt) => opt.value === value)
        ? staleOption(t, assignment)
        : null;
    const summary = slotSummary(assignment);
    const label = t(labelKey);
    return (
      <SettingsExpander
        key={slot}
        className="model-task-slot model-roles-slot"
        data-slot={slot}
        icon={icon ? <FluentIcon name={icon} /> : undefined}
        header={label}
        description={
          <>
            {t(descKey)}
            {summary ? <span className="model-roles-slot-summary">{summary}</span> : null}
          </>
        }
        action={
          <Select
            className="model-roles-slot-select"
            aria-label={label}
            value={value}
            onChange={(event) => onTaskSlotChange(slot, event)}
          >
            <option value="">{t('settings.taskModelAuto')}</option>
            {stale ? <option value={stale.value}>{stale.label}</option> : null}
            {taskModelOptions.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </Select>
        }
      >
        {() =>
          assignment ? (
            <div className="model-roles-slot-body">
              {renderThinkingControl(slot, assignment) ?? (
                <p className="model-task-slot-meta">{t('modelRoles.slotNoThinking')}</p>
              )}
              {renderFallbackChain(slot, assignment)}
            </div>
          ) : (
            <p className="model-task-slot-meta model-roles-slot-hint">
              {t('modelRoles.slotNeedsModel')}
            </p>
          )
        }
      </SettingsExpander>
    );
  }

  const fineCount = REVIEW_FINE_SLOTS.filter(
    ({ slot }) => modelConfig.taskModels?.[slot] !== undefined,
  ).length;

  let content: ReactNode;
  if (taskModelOptions.length > 0 || hasTaskDesignations) {
    content = (
      <>
        <h5 className="model-roles-subheading">{t('modelRoles.sectionDialogue')}</h5>
        {DIALOGUE_SLOTS.map((d) => renderSlot(d, 'chat'))}
        <h5 className="model-roles-subheading">{t('modelRoles.sectionWriting')}</h5>
        {WRITING_SLOTS.map((d) => renderSlot(d, 'edit'))}
        <h5 className="model-roles-subheading">{t('modelRoles.sectionReview')}</h5>
        {renderSlot(REVIEW_MAIN_SLOT, 'review')}
        <SettingsExpander
          className="model-roles-review-fine"
          header={t('modelRoles.reviewFineTitle')}
          description={
            <>
              {t('modelRoles.reviewFineDescription')}
              {fineCount > 0 ? (
                <span className="model-roles-slot-summary">
                  {t('modelRoles.reviewFineCount', { n: fineCount })}
                </span>
              ) : null}
            </>
          }
        >
          {() => REVIEW_FINE_SLOTS.map((d) => renderSlot(d))}
        </SettingsExpander>
      </>
    );
  } else {
    // 无可用文本模型且无存量指派：一行指路（存量指派在 key 全删后仍可见可清，CR-006）。
    content = <SettingsCard description={t('settings.taskModelsHint')} />;
  }

  return (
    <SettingsGroup
      className="model-roles-writing"
      title={t('modelRoles.writingTitle')}
      description={t('modelRoles.writingDescription')}
    >
      {content}
    </SettingsGroup>
  );
}
