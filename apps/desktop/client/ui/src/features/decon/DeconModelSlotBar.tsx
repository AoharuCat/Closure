import { useMemo } from 'react';
import type { ModelConfig, ModelRef, TaskModelSlot } from '@closure/shared-contracts';
import { Button, FluentIcon, Select } from '../../shared/components/fluent';
import { InlineNotice } from '../../shared/components/feedback';
import { useAppStore } from '../../shared/store/appStore';

export interface DeconModelSlotBarProps {
  estimatedCharCount: number;
  extractionOverride?: ModelRef;
  onExtractionOverrideChange: (next?: ModelRef) => void;
  onOpenModelSettings: () => void;
  t: (key: string, vars?: Record<string, string | number>) => string;
}

type TextModelOption = {
  value: string;
  keyId: string;
  modelId: string;
  label: string;
};

const COST_WARN_CHAR_THRESHOLD = 300_000;

function encodeModelRef(ref: ModelRef): string {
  return JSON.stringify([ref.keyId, ref.modelId]);
}

function decodeModelRef(encoded: string): ModelRef | undefined {
  if (!encoded) return undefined;
  try {
    const parsed = JSON.parse(encoded) as unknown;
    if (
      Array.isArray(parsed) &&
      parsed.length === 2 &&
      typeof parsed[0] === 'string' &&
      typeof parsed[1] === 'string' &&
      parsed[0].length > 0 &&
      parsed[1].length > 0
    ) {
      return { keyId: parsed[0], modelId: parsed[1] };
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function collectEnabledTextModels(modelConfig: ModelConfig): TextModelOption[] {
  const options: TextModelOption[] = [];
  for (const key of modelConfig.keys ?? []) {
    for (const model of key.models ?? []) {
      if (!model.enabled || model.capability !== 'text') continue;
      const modelDisplay = model.alias || model.id;
      options.push({
        value: encodeModelRef({ keyId: key.id, modelId: model.id }),
        keyId: key.id,
        modelId: model.id,
        label: `${key.name} · ${modelDisplay}`,
      });
    }
  }
  return options;
}

function resolveSlotRef(modelConfig: ModelConfig, slot: TaskModelSlot): ModelRef | undefined {
  const entry = modelConfig.taskModels?.[slot];
  if (!entry?.keyId || !entry.modelId) return undefined;
  return { keyId: entry.keyId, modelId: entry.modelId };
}

function formatModelRefLabel(
  modelConfig: ModelConfig,
  ref: ModelRef | undefined,
  fallbackText: string,
): string {
  if (!ref) return fallbackText;
  const key = (modelConfig.keys ?? []).find((item) => item.id === ref.keyId);
  const model = key?.models?.find((item) => item.id === ref.modelId);
  if (key && model) return `${key.name} · ${model.alias || model.id}`;
  return model?.alias || ref.modelId;
}

function refsEqual(a: ModelRef | undefined, b: ModelRef | undefined): boolean {
  return Boolean(a && b && a.keyId === b.keyId && a.modelId === b.modelId);
}

export function DeconModelSlotBar({
  estimatedCharCount,
  extractionOverride,
  onExtractionOverrideChange,
  onOpenModelSettings,
  t,
}: DeconModelSlotBarProps) {
  const modelConfig = useAppStore((s) => s.modelConfig);
  const textOptions = useMemo(() => collectEnabledTextModels(modelConfig), [modelConfig]);

  const extractionRef = resolveSlotRef(modelConfig, 'extraction');
  const reviewRef = resolveSlotRef(modelConfig, 'review-judge');
  const writerRef = resolveSlotRef(modelConfig, 'writer-draft');

  const effectiveExtractionRef = extractionOverride ?? extractionRef;
  const autoFollowText = t('decon.wizard.modelSlots.autoFollow');
  const extractionLabel = formatModelRefLabel(modelConfig, effectiveExtractionRef, autoFollowText);
  const reviewLabel = formatModelRefLabel(modelConfig, reviewRef, autoFollowText);
  const writerLabel = formatModelRefLabel(modelConfig, writerRef, autoFollowText);

  const showSameAsWriterWarning =
    estimatedCharCount > COST_WARN_CHAR_THRESHOLD && refsEqual(effectiveExtractionRef, writerRef);

  const selectedOverrideValue = extractionOverride ? encodeModelRef(extractionOverride) : '';

  return (
    <div className="decon-model-slots" data-testid="decon-model-slot-bar">
      <div className="decon-model-slots-head">
        <span className="materials-form-label">{t('decon.wizard.modelSlots.title')}</span>
        <Button
          type="button"
          size="small"
          appearance="subtle"
          icon={<FluentIcon name="settings" />}
          data-testid="decon-open-model-settings"
          onClick={onOpenModelSettings}
        >
          {t('decon.wizard.modelSlots.editGlobal')}
        </Button>
      </div>

      <div className="decon-model-slots-grid">
        <div className="decon-model-slot">
          <div className="decon-model-slot-head">
            <span className="decon-model-slot-name">{t('decon.wizard.modelSlots.extraction')}</span>
            <span className="decon-model-slot-share">
              {t('decon.wizard.modelSlots.extractionShare')}
            </span>
          </div>
          <div className="decon-model-slot-value" title={extractionLabel}>
            {extractionLabel}
          </div>
          <Select
            size="small"
            className="decon-model-slot-select"
            aria-label={t('decon.wizard.modelSlots.overrideLabel')}
            value={selectedOverrideValue}
            data-testid="decon-extraction-override-select"
            onChange={(e) => onExtractionOverrideChange(decodeModelRef(e.target.value))}
          >
            <option value="">{t('decon.wizard.modelSlots.followGlobal')}</option>
            {textOptions.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </Select>
        </div>

        <div className="decon-model-slot">
          <div className="decon-model-slot-head">
            <span className="decon-model-slot-name">
              {t('decon.wizard.modelSlots.reviewJudge')}
            </span>
          </div>
          <div className="decon-model-slot-value" title={reviewLabel}>
            {reviewLabel}
          </div>
          <div className="decon-model-slot-hint">
            {t('decon.wizard.modelSlots.reviewJudgeHint')}
          </div>
        </div>

        <div className="decon-model-slot">
          <div className="decon-model-slot-head">
            <span className="decon-model-slot-name">
              {t('decon.wizard.modelSlots.writerDraft')}
            </span>
          </div>
          <div className="decon-model-slot-value" title={writerLabel}>
            {writerLabel}
          </div>
          <div className="decon-model-slot-hint">
            {t('decon.wizard.modelSlots.writerDraftHint')}
          </div>
        </div>
      </div>

      {showSameAsWriterWarning && (
        <InlineNotice intent="info" compact data-testid="decon-extraction-cost-warning">
          {t('decon.wizard.modelSlots.sameAsWriterHint')}
        </InlineNotice>
      )}
    </div>
  );
}
