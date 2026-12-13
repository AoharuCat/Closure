import { memo } from 'react';
import {
  SELECTABLE_VISUAL_GENERATION_MODELS,
  isSelectableVisualProviderEngine,
  type VisualProviderEngine,
} from '@closure/shared-contracts';
import {
  Button,
  FluentIcon,
  Input,
  Menu,
  MenuItem,
  MenuList,
  MenuPopover,
  MenuTrigger,
  Select,
  Tooltip,
} from '../../../../shared/components/fluent';
import { COMPOSER_SIZE_PRESETS, VISUAL_ENGINE_BRAND_LABELS } from './ImageStudioPromptCabin';

export interface ImageStudioGenerationBarProps {
  engine: VisualProviderEngine;
  onEngineChange: (engine: VisualProviderEngine) => void;
  sizeKey: string;
  onSizeKeyChange: (sizeKey: string) => void;
  steps: number;
  onStepsChange: (steps: number) => void;
  sampleCount: number;
  onSampleCountChange: (count: number) => void;
  seed: string;
  onSeedChange: (seed: string) => void;
  width: number;
  height: number;
  isFreeWindow: boolean;
  estimatedAnlas: number;
  hasConfiguredConnection: boolean;
  compileBusy: boolean;
  proposeBusy: boolean;
  isSandboxShowcase: boolean;
  onGenerate: () => void;
  onAssembleAndVerify: () => void;
  onEnqueuePaused: () => void;
  onOpenManagedOps: () => void;
  onOpenServiceSettings?: () => void;
  t: (key: string, vars?: Record<string, string | number>) => string;
}

/**
 * Sticky bottom Generation Bar (`position: sticky; bottom: 0`):
 * Keeps model, size (with 9:16), steps, sample count, seed, cost/free-window status,
 * primary Generate CTA, and secondary dropdown actions permanently reachable.
 */
export const ImageStudioGenerationBar = memo(function ImageStudioGenerationBar({
  engine,
  onEngineChange,
  sizeKey,
  onSizeKeyChange,
  steps,
  onStepsChange,
  sampleCount,
  onSampleCountChange,
  seed,
  onSeedChange,
  width,
  height,
  isFreeWindow,
  estimatedAnlas,
  hasConfiguredConnection,
  compileBusy,
  proposeBusy,
  isSandboxShowcase,
  onGenerate,
  onAssembleAndVerify,
  onEnqueuePaused,
  onOpenManagedOps,
  onOpenServiceSettings,
  t,
}: ImageStudioGenerationBarProps) {
  const randomizeSeed = () => {
    const next = Math.floor(Math.random() * 4_294_967_295);
    onSeedChange(String(next));
  };

  return (
    <div className="vs-compose-sticky-bar vs-gen-bar" data-testid="vs-compose-sticky-actions">
      {/* Compact quick parameter row */}
      <div className="vs-gen-bar__controls">
        <Select
          size="small"
          className="vs-gen-bar__model"
          aria-label={t('imageStudio.workbench.compose.engineLabel')}
          value={isSelectableVisualProviderEngine(engine) ? engine : 'novelai_v5_full'}
          data-testid="vs-genbar-engine-select"
          onChange={(event) => {
            if (isSelectableVisualProviderEngine(event.target.value)) {
              onEngineChange(event.target.value);
            }
          }}
        >
          {SELECTABLE_VISUAL_GENERATION_MODELS.map((modelId) => (
            <option key={modelId} value={modelId}>
              {VISUAL_ENGINE_BRAND_LABELS[modelId] ??
                t('imageStudio.workbench.compose.engineCustomCompatible')}
            </option>
          ))}
        </Select>

        <Select
          size="small"
          className="vs-gen-bar__size"
          aria-label={t('imageStudio.workbench.compose.sizePresetLabel')}
          value={sizeKey}
          data-testid="vs-genbar-size-select"
          onChange={(event) => onSizeKeyChange(event.target.value)}
        >
          {COMPOSER_SIZE_PRESETS.map((preset) => (
            <option key={preset.key} value={preset.key}>
              {`${preset.width}×${preset.height}`}
            </option>
          ))}
        </Select>

        <Tooltip label={t('imageStudio.workbench.batch.stepsLabel')}>
          <Input
            size="small"
            type="number"
            min={1}
            max={50}
            className="vs-gen-bar__steps"
            aria-label={t('imageStudio.workbench.batch.stepsLabel')}
            value={String(steps)}
            data-testid="vs-genbar-steps-input"
            onChange={(_, data) => {
              const num = Math.max(1, Math.min(50, Math.round(Number(data.value) || 28)));
              onStepsChange(num);
            }}
          />
        </Tooltip>

        <Select
          size="small"
          className="vs-gen-bar__samples"
          aria-label={t('imageStudio.operation.samples')}
          value={String(sampleCount)}
          data-testid="vs-genbar-samples-select"
          onChange={(event) => {
            const num = Math.max(1, Math.min(4, Number(event.target.value) || 1));
            onSampleCountChange(num);
          }}
        >
          {[1, 2, 3, 4].map((n) => (
            <option key={n} value={String(n)}>
              {t('imageStudio.workbench.batch.imageCountValue', { count: n })}
            </option>
          ))}
        </Select>

        <div className="vs-gen-bar__seed-group">
          <Input
            size="small"
            className="vs-gen-bar__seed"
            aria-label={t('imageStudio.workbench.genBar.seedLabel')}
            placeholder={t('imageStudio.workbench.genBar.seedRandomPlaceholder')}
            value={seed}
            data-testid="vs-genbar-seed-input"
            onChange={(_, data) => onSeedChange(data.value.replace(/[^\d]/g, ''))}
          />
          <Tooltip label={t('imageStudio.workbench.genBar.randomizeSeed')}>
            <Button
              size="small"
              appearance="subtle"
              icon={<FluentIcon name="refresh" />}
              aria-label={t('imageStudio.workbench.genBar.randomizeSeed')}
              data-testid="vs-genbar-seed-random"
              onClick={randomizeSeed}
            />
          </Tooltip>
        </div>
      </div>

      {/* Bottom status + Primary Generate Split CTA */}
      <div className="vs-gen-bar__footer">
        <div className="vs-gen-bar__meta">
          <span
            className={`vs-pill${isFreeWindow ? ' vs-pill--opus-free' : ''}`}
            data-testid="vs-compose-size-meta"
          >
            {isFreeWindow
              ? t('imageStudio.workbench.compose.opusFreeBadge')
              : estimatedAnlas > 0
                ? t('imageStudio.workbench.compose.estimatedAnlas', { count: estimatedAnlas })
                : `${width}×${height}`}
          </span>

          {!hasConfiguredConnection && onOpenServiceSettings && (
            <Button
              size="small"
              appearance="subtle"
              icon={<FluentIcon name="settings" />}
              data-testid="vs-genbar-connect-btn"
              onClick={onOpenServiceSettings}
            >
              {t('imageStudio.workbench.genBar.configureConnectionBtn')}
            </Button>
          )}
        </div>

        <div className="vs-compose-sticky-cta vs-gen-bar__cta">
          <div className="vs-generate-split">
            <Button
              appearance="primary"
              className="vs-generate-split__main"
              icon={<FluentIcon name="sparkle" />}
              disabled={compileBusy || proposeBusy || isSandboxShowcase}
              data-testid="vs-compose-direct-generate-btn"
              onClick={onGenerate}
            >
              {proposeBusy
                ? t('imageStudio.workbench.compose.assembling')
                : t('imageStudio.workbench.genBar.generateBtn')}
            </Button>

            <Menu>
              <MenuTrigger disableButtonEnhancement>
                <Button
                  appearance="primary"
                  className="vs-generate-split__menu"
                  icon={<FluentIcon name="chevronDown" />}
                  disabled={compileBusy || proposeBusy}
                  aria-label={t('imageStudio.workbench.genBar.moreGenerateActions')}
                  data-testid="vs-compose-generate-menu-trigger"
                />
              </MenuTrigger>
              <MenuPopover>
                <MenuList>
                  <MenuItem
                    icon={<FluentIcon name="check" />}
                    disabled={compileBusy}
                    data-testid="vs-assemble-prompt-btn"
                    onClick={onAssembleAndVerify}
                  >
                    {t('imageStudio.workbench.compose.assembleButton')}
                  </MenuItem>
                  <MenuItem
                    icon={<FluentIcon name="history" />}
                    disabled={compileBusy || proposeBusy || isSandboxShowcase}
                    data-testid="vs-compose-enqueue-paused-btn"
                    onClick={onEnqueuePaused}
                  >
                    {t('imageStudio.workbench.pausedQueue.enqueuePausedBtn')}
                  </MenuItem>
                  <MenuItem
                    icon={<FluentIcon name="bot" />}
                    data-testid="vs-genbar-open-managed-ops"
                    onClick={onOpenManagedOps}
                  >
                    {t('imageStudio.workbench.cabin.managedOpsEntryBtn')}
                  </MenuItem>
                </MenuList>
              </MenuPopover>
            </Menu>
          </div>
        </div>
      </div>
    </div>
  );
});
