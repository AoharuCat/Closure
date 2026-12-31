import { useId, useMemo, useRef, useState } from 'react';
import { SAMPLERS } from '@closure/novelai-core/params';
import {
  SELECTABLE_VISUAL_GENERATION_MODELS,
  isSelectableVisualProviderEngine,
  type FullPromptPresetRecord,
  type ModelConfig,
  type SelectableVisualGenerationModel,
  type VisualAssetRecord,
  type VisualProviderEngine,
  type VisualStylePack,
} from '@closure/shared-contracts';
import type { DuplicateSectionInput } from '@closure/novelai-core/duplicateTags';
import {
  Badge,
  Button,
  Checkbox,
  Field,
  FluentIcon,
  Input,
  Menu,
  MenuItem,
  MenuList,
  MenuPopover,
  MenuTrigger,
  Popover,
  PopoverSurface,
  PopoverTrigger,
  Select,
  Slider,
  Tab,
  TabList,
  Textarea,
  Tooltip,
} from '../../../../shared/components/fluent';
import { AlertBanner, StatusIndicator, InlineNotice } from '../../../../shared/components/feedback';
import type { SettingsSection } from '../../../../shared/store/panelsSlice';
import { CollapseMotion, ContentTransition } from '../../../../shared/components/motion';
import { ComposerProDeckDictionary } from './ComposerProDeckDictionary';
import { V5_CONTROL_TAG_OPTIONS } from './composerStudioHelpers';
import { ComposerSpatialGridSection } from './ComposerSpatialGridSection';
import { ImageStudioDuplicateTagsBar } from './ImageStudioDuplicateTagsBar';
import {
  ImageStudioPreciseRefSection,
  type ComposerPreciseRefItem,
} from './ImageStudioPreciseRefSection';
import {
  ImageStudioPromptPresetsPopover,
  type ComposerFullPresetSnapshot,
} from './ImageStudioPromptPresetsPopover';
import { ImageStudioTagBlockEditor } from './ImageStudioTagBlockEditor';
import { SafeVisualImage } from './SafeVisualImage';
import { studioMediaUrl } from './studioMediaUrl';
import type { VisualDeriveVariantRequest } from './StudioOperationPanel';
import type {
  ComposerAiEditRecord,
  ComposerPromptMode,
  ComposerPromptTab,
  SpatialCharDraft,
} from './visualStudioDraftStore';

export const COMPOSER_SIZE_PRESETS = [
  {
    key: '832x1216',
    labelKey: 'imageStudio.workbench.compose.sizePortrait',
    width: 832,
    height: 1216,
  },
  {
    key: '768x1344',
    labelKey: 'imageStudio.workbench.compose.sizeVertical916',
    width: 768,
    height: 1344,
  },
  {
    key: '1216x832',
    labelKey: 'imageStudio.workbench.compose.sizeLandscape',
    width: 1216,
    height: 832,
  },
  {
    key: '1024x1024',
    labelKey: 'imageStudio.workbench.compose.sizeSquare',
    width: 1024,
    height: 1024,
  },
  { key: '1408x960', labelKey: 'imageStudio.workbench.compose.sizeWide', width: 1408, height: 960 },
] as const;

export const VISUAL_ENGINE_BRAND_LABELS: Partial<Record<SelectableVisualGenerationModel, string>> =
  {
    novelai_v5_full: 'NovelAI V5 Full',
    novelai_v5_curated: 'NovelAI V5 Curated',
    novelai_v4_5_full: 'NovelAI V4.5 Full',
    novelai_v4_5_curated: 'NovelAI V4.5 Curated',
    novelai_v4_full: 'NovelAI V4 Full',
    novelai_v4_curated: 'NovelAI V4 Curated',
    openai_gpt_image_1_5: 'OpenAI GPT-Image-1.5',
  };

export interface ImageStudioPromptCabinProps {
  projectId: string;
  projectPath: string;
  isSandboxShowcase: boolean;
  activeStudioRail?: 'general' | 'adult_only';
  modelConfig?: ModelConfig | null;
  activeTab: ComposerPromptTab;
  onActiveTabChange: (tab: ComposerPromptTab) => void;
  promptMode: ComposerPromptMode;
  onPromptModeChange: (mode: ComposerPromptMode) => void;
  positivePrompt: string;
  onPositivePromptChange: (value: string) => void;
  negativePrompt: string;
  onNegativePromptChange: (value: string) => void;
  disabledTagKeys: readonly string[];
  onDisabledTagKeysChange: (next: string[]) => void;
  duplicateSections: readonly DuplicateSectionInput[];
  onApplyDeduplicated: (results: ReadonlyMap<string, string>, removedCount: number) => void;
  lastAiEdit?: ComposerAiEditRecord | null;
  onUndoAiEdit: () => void;
  onDismissAiEdit: () => void;
  lockedStylePack: VisualStylePack | null;
  onNavigateToEvolution: () => void;
  locationCards: readonly Record<string, unknown>[];
  novelChapters: readonly { id: string; title: string }[];
  selectedSceneSourceKey: string;
  sceneAtmosphere: string;
  onSelectSceneSource: (key: string) => void;
  onSceneAtmosphereChange: (value: string) => void;
  characterCards: readonly Record<string, unknown>[];
  charPoints: readonly SpatialCharDraft[];
  activeCharId: string;
  slotPrefix: string;
  hasBleedRisk: boolean;
  onSelectChar: (charId: string) => void;
  onAddChar: () => void;
  onUpdateActiveChar: (patch: Partial<SpatialCharDraft>) => void;
  onSelectCharacterCard: (cardId: string) => void;
  onAutoSeparateChars: () => void;
  onGridCellClick: (col: number, row: number) => void;
  engine: VisualProviderEngine;
  onEngineChange: (engine: VisualProviderEngine) => void;
  sizeKey: string;
  onSizeKeyChange: (sizeKey: string) => void;
  steps: number;
  onStepsChange: (steps: number) => void;
  cfgScale: number;
  onCfgScaleChange: (cfg: number) => void;
  sampler: string;
  onSamplerChange: (sampler: string) => void;
  antiSplit: boolean;
  onAntiSplitChange: (checked: boolean) => void;
  textOverlay: string;
  onTextOverlayChange: (value: string) => void;
  stopAnlasInput: string;
  onStopAnlasInputChange: (value: string) => void;
  stealthStatus: string;
  onQuickStealthFile: (file: File) => void;
  availableAssets: readonly VisualAssetRecord[];
  currentStageAssetId: string | null;
  baseImageAssetId: string;
  onBaseImageAssetIdChange: (assetId: string) => void;
  baseImageStrength: number;
  onBaseImageStrengthChange: (strength: number) => void;
  baseImageNoise: number;
  onBaseImageNoiseChange: (noise: number) => void;
  preciseReferences: readonly ComposerPreciseRefItem[];
  onPreciseReferencesChange: (next: ComposerPreciseRefItem[]) => void;
  exportedMaskBase64: string | null;
  onClearExportedMask?: () => void;
  onSwitchToSketchStage: () => void;
  deriveRequest?: VisualDeriveVariantRequest | null;
  onClearDeriveRequest?: () => void;
  compileError: string | null;
  actionNotice: { intent: 'success' | 'error'; message: string } | null;
  compiledPreviewText: string;
  droppedSlopCount: number;
  buildCurrentSnapshot: () => ComposerFullPresetSnapshot;
  onApplyFullPreset: (preset: FullPromptPresetRecord) => void;
  onAiPromptTransform?: (kind: 'tidy' | 'rewrite' | 'translate') => Promise<void> | void;
  aiTransformBusy?: boolean;
  hasTextModelConfigured?: boolean;
  onOpenManagedOpsDrawer: () => void;
  onOpenSettingsSection?: (section: SettingsSection) => void;
  t: (key: string, vars?: Record<string, string | number>) => string;
}

/**
 * Unified 3-tab Prompt Cabin (`提示词 | 参数 | 参考 (n)`):
 * - Tab 1 (`提示词`): Style lock chip, scene/chapter popover, presets, dictionary, V5 controls,
 *   draggable TagBlockEditor (`[按块|按文本]`), duplicate tag bar, collapsible negative prompt,
 *   compact character DNA slots & 5x5 spatial grid.
 * - Tab 2 (`参数`): Connection status + settings guidance, model/size/sampler/steps/CFG,
 *   anti-split, in-image text guard, Anlas floor, Stealth PNG restore, Managed Ops Drawer entry.
 * - Tab 3 (`参考 (n)`): Base image (img2img + "Use current stage"), V5/V4.5 Precise References,
 *   and attached sketch inpaint mask chip.
 */
export function ImageStudioPromptCabin({
  projectId,
  projectPath,
  isSandboxShowcase,
  activeStudioRail,
  modelConfig,
  activeTab,
  onActiveTabChange,
  promptMode,
  onPromptModeChange,
  positivePrompt,
  onPositivePromptChange,
  negativePrompt,
  onNegativePromptChange,
  disabledTagKeys,
  onDisabledTagKeysChange,
  duplicateSections,
  onApplyDeduplicated,
  lastAiEdit,
  onUndoAiEdit,
  onDismissAiEdit,
  lockedStylePack,
  onNavigateToEvolution,
  locationCards,
  novelChapters,
  selectedSceneSourceKey,
  sceneAtmosphere,
  onSelectSceneSource,
  onSceneAtmosphereChange,
  characterCards,
  charPoints,
  activeCharId,
  slotPrefix,
  hasBleedRisk,
  onSelectChar,
  onAddChar,
  onUpdateActiveChar,
  onSelectCharacterCard,
  onAutoSeparateChars,
  onGridCellClick,
  engine,
  onEngineChange,
  sizeKey,
  onSizeKeyChange,
  steps,
  onStepsChange,
  cfgScale,
  onCfgScaleChange,
  sampler,
  onSamplerChange,
  antiSplit,
  onAntiSplitChange,
  textOverlay,
  onTextOverlayChange,
  stopAnlasInput,
  onStopAnlasInputChange,
  stealthStatus,
  onQuickStealthFile,
  availableAssets,
  currentStageAssetId,
  baseImageAssetId,
  onBaseImageAssetIdChange,
  baseImageStrength,
  onBaseImageStrengthChange,
  baseImageNoise,
  onBaseImageNoiseChange,
  preciseReferences,
  onPreciseReferencesChange,
  exportedMaskBase64,
  onClearExportedMask,
  onSwitchToSketchStage,
  deriveRequest,
  onClearDeriveRequest,
  compileError,
  actionNotice,
  compiledPreviewText,
  droppedSlopCount,
  buildCurrentSnapshot,
  onApplyFullPreset,
  onAiPromptTransform,
  aiTransformBusy = false,
  hasTextModelConfigured = false,
  onOpenManagedOpsDrawer,
  onOpenSettingsSection,
  t,
}: ImageStudioPromptCabinProps) {
  const [negExpanded, setNegExpanded] = useState(false);
  const [dictOpen, setDictOpen] = useState(false);
  const [scenePopoverOpen, setScenePopoverOpen] = useState(false);
  const [charEditorOpen, setCharEditorOpen] = useState(false);
  const [gridOpen, setGridOpen] = useState(false);
  const cabinCollapseId = useId();
  const stealthInputRef = useRef<HTMLInputElement>(null);

  const activeChar = useMemo(
    () => charPoints.find((c) => c.id === activeCharId) ?? charPoints[0],
    [charPoints, activeCharId],
  );

  const hasConfiguredImageModel = useMemo(() => {
    if (!modelConfig?.keys) return false;
    return modelConfig.keys.some((key) =>
      key.models.some((m) => m.enabled && m.capability === 'image'),
    );
  }, [modelConfig]);

  const hasModifiedParams =
    steps !== 28 ||
    Math.abs(cfgScale - 5.5) >= 0.05 ||
    sampler !== 'k_euler_ancestral' ||
    !antiSplit ||
    textOverlay.trim().length > 0 ||
    (Number(stopAnlasInput) || 200) !== 200;

  const refCount =
    (baseImageAssetId ? 1 : 0) + preciseReferences.length + (exportedMaskBase64 ? 1 : 0);

  const activeAssets = useMemo(
    () => availableAssets.filter((a) => a.deletedAt === null),
    [availableAssets],
  );
  const baseAsset = useMemo(
    () => activeAssets.find((a) => a.assetId === baseImageAssetId) ?? null,
    [activeAssets, baseImageAssetId],
  );

  const appendPositiveTag = (tag: string) => {
    const cleaned = tag.trim();
    if (!cleaned) return;
    onPositivePromptChange(
      positivePrompt.trim() ? `${positivePrompt.trim()}, ${cleaned}` : cleaned,
    );
  };

  const sceneChipLabel = useMemo(() => {
    if (selectedSceneSourceKey.startsWith('loc:')) {
      const id = selectedSceneSourceKey.slice(4);
      const card = locationCards.find((c) => String(c.id ?? c.name) === id);
      if (card) return String(card.name ?? id);
    }
    if (selectedSceneSourceKey.startsWith('ch:')) {
      const id = selectedSceneSourceKey.slice(3);
      const ch = novelChapters.find((c) => c.id === id);
      if (ch) return ch.title;
    }
    if (sceneAtmosphere.trim()) return sceneAtmosphere.trim().slice(0, 18);
    return t('imageStudio.workbench.cabin.sceneChipDefault');
  }, [selectedSceneSourceKey, locationCards, novelChapters, sceneAtmosphere, t]);

  return (
    <div className="vs-prompt-cabin" data-testid="vs-prompt-cabin">
      <div className="vs-prompt-cabin__tabs-bar">
        <TabList
          size="small"
          selectedValue={activeTab}
          aria-label={t('imageStudio.workbench.cabin.tabsLabel')}
          data-testid="vs-prompt-cabin-tabs"
          onTabSelect={(_, data) => {
            if (data.value === 'prompt' || data.value === 'params' || data.value === 'refs') {
              onActiveTabChange(data.value);
            }
          }}
        >
          <Tab value="prompt" data-testid="vs-cabin-tab-prompt">
            {t('imageStudio.workbench.cabin.tabPrompt')}
          </Tab>
          <Tab value="params" data-testid="vs-cabin-tab-params">
            <span className="vs-tab-label-inline">
              <span>{t('imageStudio.workbench.cabin.tabParams')}</span>
              {hasModifiedParams && (
                <StatusIndicator
                  status="pending"
                  aria-label={t('imageStudio.workbench.cabin.paramsModified')}
                />
              )}
            </span>
          </Tab>
          <Tab value="refs" data-testid="vs-cabin-tab-refs">
            <span className="vs-tab-label-inline">
              <span>{t('imageStudio.workbench.cabin.tabRefs')}</span>
              {refCount > 0 && (
                <Badge
                  size="small"
                  appearance="tint"
                  color="brand"
                  data-testid="vs-cabin-refs-count"
                >
                  {refCount}
                </Badge>
              )}
            </span>
          </Tab>
        </TabList>
      </div>

      <ContentTransition transitionKey={activeTab}>
        {activeTab === 'prompt' && (
          <div className="vs-stack-sm vs-prompt-cabin__pane" data-testid="vs-cabin-pane-prompt">
            {/* Compact utility chips row: Style Lock + Scene/Chapter + Presets + Dictionary + V5 Controls */}
            <div className="vs-cabin-utility-row" data-testid="vs-cabin-utility-row">
              <Button
                size="small"
                appearance={lockedStylePack ? 'secondary' : 'subtle'}
                icon={<FluentIcon name="pin" />}
                data-testid="vs-style-lock-chip"
                onClick={onNavigateToEvolution}
              >
                {lockedStylePack
                  ? t('imageStudio.workbench.cabin.styleLockChipActive', {
                      name: lockedStylePack.name,
                    })
                  : t('imageStudio.workbench.compose.styleUnlockedShort')}
              </Button>

              <Popover
                open={scenePopoverOpen}
                onOpenChange={(_, data) => setScenePopoverOpen(data.open)}
                positioning="below-start"
              >
                <PopoverTrigger disableButtonEnhancement>
                  <Button
                    size="small"
                    appearance={
                      sceneAtmosphere.trim() || selectedSceneSourceKey ? 'secondary' : 'subtle'
                    }
                    icon={<FluentIcon name="book" />}
                    data-testid="vs-scene-source-trigger"
                  >
                    {sceneChipLabel}
                  </Button>
                </PopoverTrigger>
                <PopoverSurface className="vs-cabin-popover" data-testid="vs-scene-source-popover">
                  <div className="vs-stack-sm">
                    <strong className="vs-capsule-label">
                      {t('imageStudio.workbench.compose.capsuleAtmosphere')}
                    </strong>
                    <Select
                      size="small"
                      aria-label={t('imageStudio.workbench.compose.pickSceneOrChapter')}
                      value={selectedSceneSourceKey}
                      data-testid="vs-capsule-scene-select"
                      onChange={(event) => onSelectSceneSource(event.target.value)}
                    >
                      <option value="">
                        {t('imageStudio.workbench.compose.pickSceneOrChapter')}
                      </option>
                      {locationCards.map((card) => {
                        const cid = String(card.id ?? card.name);
                        return (
                          <option key={`loc:${cid}`} value={`loc:${cid}`}>
                            {`${t('imageStudio.workbench.compose.locationPrefix')} · ${String(card.name ?? cid)}`}
                          </option>
                        );
                      })}
                      {novelChapters.map((ch) => (
                        <option key={`ch:${ch.id}`} value={`ch:${ch.id}`}>
                          {`${t('imageStudio.workbench.compose.chapterPrefix')} · ${ch.title}`}
                        </option>
                      ))}
                    </Select>
                    <Input
                      size="small"
                      aria-label={t('imageStudio.workbench.compose.capsuleAtmosphere')}
                      data-testid="vs-capsule-atmosphere-input"
                      value={sceneAtmosphere}
                      placeholder={t('imageStudio.workbench.compose.capsuleAtmospherePlaceholder')}
                      onChange={(_, data) => onSceneAtmosphereChange(data.value)}
                    />
                  </div>
                </PopoverSurface>
              </Popover>

              <ImageStudioPromptPresetsPopover
                projectId={projectId}
                projectPath={projectPath}
                isSandboxShowcase={isSandboxShowcase}
                currentPositive={positivePrompt}
                currentNegative={negativePrompt}
                buildCurrentSnapshot={buildCurrentSnapshot}
                onInsertPositiveBlock={appendPositiveTag}
                onInsertNegativeBlock={(content) =>
                  onNegativePromptChange(
                    negativePrompt.trim() ? `${negativePrompt.trim()}, ${content}` : content,
                  )
                }
                onApplyFullPreset={onApplyFullPreset}
                t={t}
              />

              <Button
                size="small"
                appearance={dictOpen ? 'secondary' : 'subtle'}
                icon={<FluentIcon name="search" />}
                aria-expanded={dictOpen}
                aria-controls={dictOpen ? `${cabinCollapseId}-dict` : undefined}
                data-testid="vs-dict-toggle-btn"
                onClick={() => setDictOpen((v) => !v)}
              >
                {t('imageStudio.workbench.cabin.dictBtn')}
                <FluentIcon
                  name="chevronDown"
                  className={`vs-collapse-chevron-down${dictOpen ? ' is-open' : ''}`}
                />
              </Button>

              <Menu>
                <MenuTrigger disableButtonEnhancement>
                  <Button
                    size="small"
                    appearance="subtle"
                    icon={<FluentIcon name="sparkle" />}
                    data-testid="vs-v5-controls-btn"
                  >
                    {t('imageStudio.workbench.cabin.v5ControlsBtn')}
                  </Button>
                </MenuTrigger>
                <MenuPopover>
                  <MenuList>
                    {V5_CONTROL_TAG_OPTIONS.map((item) => (
                      <MenuItem key={item.tag} onClick={() => appendPositiveTag(item.tag)}>
                        {`${t(item.labelKey)} · ${item.tag}`}
                      </MenuItem>
                    ))}
                  </MenuList>
                </MenuPopover>
              </Menu>

              {onAiPromptTransform && (
                <Menu>
                  <MenuTrigger disableButtonEnhancement>
                    <Button
                      size="small"
                      appearance="subtle"
                      icon={<FluentIcon name="bot" />}
                      disabled={aiTransformBusy || isSandboxShowcase || !positivePrompt.trim()}
                      title={
                        !hasTextModelConfigured
                          ? t('imageStudio.workbench.cabin.aiAssistNoTextModelHint')
                          : undefined
                      }
                      data-testid="vs-ai-assist-btn"
                    >
                      {t('imageStudio.workbench.cabin.aiAssistBtn')}
                    </Button>
                  </MenuTrigger>
                  <MenuPopover>
                    <MenuList>
                      <MenuItem
                        icon={<FluentIcon name="check" />}
                        disabled={aiTransformBusy}
                        data-testid="vs-ai-assist-tidy"
                        onClick={() => void onAiPromptTransform('tidy')}
                      >
                        {t('imageStudio.workbench.cabin.aiAssistTidy')}
                      </MenuItem>
                      <MenuItem
                        icon={<FluentIcon name="sparkle" />}
                        disabled={aiTransformBusy || !hasTextModelConfigured}
                        data-testid="vs-ai-assist-rewrite"
                        onClick={() => void onAiPromptTransform('rewrite')}
                      >
                        {t('imageStudio.workbench.cabin.aiAssistRewrite')}
                      </MenuItem>
                      <MenuItem
                        icon={<FluentIcon name="globe" />}
                        disabled={aiTransformBusy || !hasTextModelConfigured}
                        data-testid="vs-ai-assist-translate"
                        onClick={() => void onAiPromptTransform('translate')}
                      >
                        {t('imageStudio.workbench.cabin.aiAssistTranslate')}
                      </MenuItem>
                    </MenuList>
                  </MenuPopover>
                </Menu>
              )}
            </div>

            <CollapseMotion visible={dictOpen}>
              <div id={`${cabinCollapseId}-dict`} className="vs-collapse-motion">
                <ComposerProDeckDictionary
                  activeStudioRail={activeStudioRail}
                  onAppendTag={appendPositiveTag}
                  onReplaceTags={(promptPositive) => onPositivePromptChange(promptPositive)}
                  t={t}
                />
              </div>
            </CollapseMotion>

            {/* Live AI draft edit banner with one-click Undo (from #338) */}
            {lastAiEdit && (
              <AlertBanner
                intent="info"
                data-testid="vs-ai-draft-banner"
                extraActions={
                  <>
                    <Button
                      size="small"
                      appearance="secondary"
                      icon={<FluentIcon name="undo" />}
                      data-testid="vs-ai-draft-undo-btn"
                      onClick={onUndoAiEdit}
                    >
                      {t('imageStudio.workbench.aiDraft.undoBtn')}
                    </Button>
                    <Button
                      size="small"
                      appearance="subtle"
                      data-testid="vs-ai-draft-dismiss-btn"
                      onClick={onDismissAiEdit}
                    >
                      {t('imageStudio.atlas.dismissBanner')}
                    </Button>
                  </>
                }
              >
                {t('imageStudio.workbench.aiDraft.bannerPrefix', { summary: lastAiEdit.summary })}
              </AlertBanner>
            )}

            {/* Primary Positive Prompt: Draggable Tag Blocks <-> Multi-line Text */}
            <ImageStudioTagBlockEditor
              value={positivePrompt}
              onChange={onPositivePromptChange}
              mode={promptMode}
              onModeChange={onPromptModeChange}
              disabledTagKeys={disabledTagKeys}
              onDisabledTagKeysChange={onDisabledTagKeysChange}
              t={t}
            />

            <ImageStudioDuplicateTagsBar
              sections={duplicateSections}
              onApplyDeduplicated={onApplyDeduplicated}
              t={t}
            />

            {/* 1-line collapsible Negative Prompt summary */}
            <div className="vs-collapsible-row">
              <button
                type="button"
                className="vs-neg-summary-trigger"
                aria-expanded={negExpanded}
                aria-controls={negExpanded ? `${cabinCollapseId}-neg` : undefined}
                data-testid="vs-negative-toggle"
                onClick={() => setNegExpanded((v) => !v)}
              >
                <FluentIcon
                  name="chevronRight"
                  className={`vs-collapse-chevron-right${negExpanded ? ' is-open' : ''}`}
                />
                <span className="vs-capsule-label">
                  {t('imageStudio.workbench.detail.promptNegative')}
                </span>
                <span className="vs-neg-summary-preview">
                  {negativePrompt.trim() || t('imageStudio.workbench.cabin.negativeDefaultHint')}
                </span>
              </button>
              <CollapseMotion visible={negExpanded}>
                <div id={`${cabinCollapseId}-neg`} className="vs-collapse-motion">
                  <div className="vs-neg-editor-body">
                    <Textarea
                      rows={2}
                      resize="vertical"
                      aria-label={t('imageStudio.workbench.detail.promptNegative')}
                      placeholder={t('imageStudio.workbench.cabin.negativePlaceholder')}
                      data-testid="vs-compose-negative-input"
                      value={negativePrompt}
                      onChange={(_, data) => onNegativePromptChange(data.value)}
                    />
                  </div>
                </div>
              </CollapseMotion>
            </div>

            {/* Compact Character DNA Slot Strip & On-Demand 5x5 Spatial Grid */}
            <div className="vs-char-strip" data-testid="vs-char-slots-strip">
              <div className="vs-row-between vs-compact-row">
                <div className="vs-row vs-compact-row">
                  <span className="vs-capsule-label">
                    {t('imageStudio.workbench.cabin.charactersLabel')}
                  </span>
                  {charPoints.map((ch) => {
                    const isSelected = ch.id === activeCharId;
                    const hasContent = Boolean(ch.cardId || ch.dna.trim() || ch.outfit.trim());
                    return (
                      <Button
                        key={ch.id}
                        size="small"
                        appearance={
                          isSelected && charEditorOpen
                            ? 'primary'
                            : hasContent
                              ? 'secondary'
                              : 'subtle'
                        }
                        aria-pressed={isSelected && charEditorOpen}
                        data-testid={`vs-char-slot-btn-${ch.id}`}
                        onClick={() => {
                          if (isSelected) {
                            setCharEditorOpen((v) => !v);
                          } else {
                            onSelectChar(ch.id);
                            setCharEditorOpen(true);
                          }
                        }}
                      >
                        {ch.label}
                      </Button>
                    );
                  })}
                  <Button
                    size="small"
                    appearance="subtle"
                    icon={<FluentIcon name="add" />}
                    disabled={charPoints.length >= 6}
                    data-testid="vs-char-slot-add-btn"
                    onClick={() => {
                      onAddChar();
                      setCharEditorOpen(true);
                    }}
                  >
                    {t('imageStudio.workbench.cabin.addCharShort')}
                  </Button>
                </div>

                <div className="vs-row vs-compact-row">
                  {hasBleedRisk && (
                    <Button
                      size="small"
                      appearance="secondary"
                      icon={<FluentIcon name="warning" />}
                      data-testid="vs-bleed-quick-fix-btn"
                      onClick={onAutoSeparateChars}
                    >
                      {t('imageStudio.workbench.compose.coordsAutoSeparate')}
                    </Button>
                  )}
                  <Button
                    size="small"
                    appearance={gridOpen ? 'secondary' : 'subtle'}
                    icon={<FluentIcon name="grid" />}
                    aria-expanded={gridOpen}
                    aria-controls={gridOpen ? `${cabinCollapseId}-grid` : undefined}
                    data-testid="vs-spatial-grid-toggle"
                    onClick={() => setGridOpen((v) => !v)}
                  >
                    {t('imageStudio.workbench.cabin.spatialGridBtn')}
                    <FluentIcon
                      name="chevronDown"
                      className={`vs-collapse-chevron-down${gridOpen ? ' is-open' : ''}`}
                    />
                  </Button>
                </div>
              </div>

              {charEditorOpen && activeChar && (
                <div className="vs-capsule-editor" data-testid="vs-char-inline-editor">
                  <div className="vs-two-col">
                    <Select
                      size="small"
                      aria-label={t('imageStudio.workbench.compose.pickCharacterCard')}
                      value={activeChar.cardId ?? ''}
                      data-testid="vs-capsule-char-select"
                      onChange={(event) => onSelectCharacterCard(event.target.value)}
                    >
                      <option value="">
                        {t('imageStudio.workbench.compose.pickCharacterCard')}
                      </option>
                      {characterCards.map((card) => {
                        const cid = String(card.id ?? card.name);
                        return (
                          <option key={cid} value={cid}>
                            {String(card.name ?? cid)}
                          </option>
                        );
                      })}
                    </Select>
                    <Select
                      size="small"
                      aria-label={t('imageStudio.workbench.compose.genderTagLabel')}
                      value={activeChar.genderTag}
                      data-testid="vs-capsule-gender-select"
                      onChange={(event) => {
                        const val = event.target.value;
                        if (val === '1girl' || val === '1boy' || val === '1person') {
                          onUpdateActiveChar({ genderTag: val });
                        }
                      }}
                    >
                      <option value="1person">
                        {t('imageStudio.workbench.compose.genderNeutral')}
                      </option>
                      <option value="1girl">
                        {t('imageStudio.workbench.compose.genderFemale')}
                      </option>
                      <option value="1boy">{t('imageStudio.workbench.compose.genderMale')}</option>
                    </Select>
                  </div>
                  <div className="vs-two-col">
                    <Input
                      size="small"
                      aria-label={t('imageStudio.workbench.compose.capsuleDna')}
                      data-testid="vs-capsule-dna-input"
                      value={activeChar.dna}
                      placeholder={t('imageStudio.workbench.compose.capsuleDnaPlaceholder')}
                      onChange={(_, data) => onUpdateActiveChar({ dna: data.value })}
                    />
                    <Input
                      size="small"
                      aria-label={t('imageStudio.workbench.compose.capsuleOutfit')}
                      data-testid="vs-capsule-outfit-input"
                      value={activeChar.outfit}
                      placeholder={t('imageStudio.workbench.compose.capsuleOutfitPlaceholder')}
                      onChange={(_, data) => onUpdateActiveChar({ outfit: data.value })}
                    />
                  </div>
                </div>
              )}

              <CollapseMotion visible={gridOpen}>
                <div id={`${cabinCollapseId}-grid`} className="vs-collapse-motion">
                  <ComposerSpatialGridSection
                    charPoints={charPoints}
                    activeCharId={activeCharId}
                    slotPrefix={slotPrefix}
                    hasBleedRisk={hasBleedRisk}
                    onSelectChar={onSelectChar}
                    onAddChar={onAddChar}
                    onAutoSeparate={onAutoSeparateChars}
                    onCellClick={onGridCellClick}
                    t={t}
                  />
                </div>
              </CollapseMotion>
            </div>
          </div>
        )}

        {activeTab === 'params' && (
          <div className="vs-stack-sm vs-prompt-cabin__pane" data-testid="vs-cabin-pane-params">
            {/* 仅在未配置可用图片模型时强提示；已就绪时常态静默，保持紧凑模型选择器。 */}
            {!hasConfiguredImageModel && (
              <AlertBanner
                intent="warning"
                compact
                title={t('imageStudio.operation.target')}
                data-testid="vs-connection-status-card"
                action={{
                  label: t('imageStudio.operation.connections'),
                  appearance: 'primary',
                  icon: <FluentIcon name="settings" />,
                  'data-testid': 'studio-manage-connection-btn',
                  onClick: () => onOpenSettingsSection?.('studio-service'),
                }}
              >
                {t('imageStudio.operation.noTarget')}
              </AlertBanner>
            )}

            <div className="vs-two-col">
              <Field label={t('imageStudio.workbench.compose.engineLabel')}>
                <div className="vs-engine-select-row">
                  <Select
                    size="small"
                    value={isSelectableVisualProviderEngine(engine) ? engine : 'novelai_v5_full'}
                    data-testid="vs-compose-engine-select"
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
                  {hasConfiguredImageModel && onOpenSettingsSection && (
                    <Tooltip label={t('imageStudio.operation.connections')} placement="top">
                      <Button
                        size="small"
                        appearance="subtle"
                        icon={<FluentIcon name="settings" />}
                        aria-label={t('imageStudio.operation.connections')}
                        data-testid="studio-manage-connection-btn"
                        onClick={() => onOpenSettingsSection('studio-service')}
                      />
                    </Tooltip>
                  )}
                </div>
              </Field>

              <Field label={t('imageStudio.workbench.compose.sizePresetLabel')}>
                <Select
                  size="small"
                  value={sizeKey}
                  data-testid="vs-compose-size-select"
                  onChange={(event) => onSizeKeyChange(event.target.value)}
                >
                  {COMPOSER_SIZE_PRESETS.map((preset) => (
                    <option key={preset.key} value={preset.key}>
                      {t(preset.labelKey)}
                    </option>
                  ))}
                </Select>
              </Field>

              <Field label={t('imageStudio.workbench.cabin.samplerLabel')}>
                <Select
                  size="small"
                  value={sampler}
                  data-testid="vs-compose-sampler-select"
                  onChange={(event) => onSamplerChange(event.target.value)}
                >
                  {SAMPLERS.map((entry) => (
                    <option key={entry.id} value={entry.id}>
                      {entry.name}
                    </option>
                  ))}
                </Select>
              </Field>

              <Field
                label={t('imageStudio.workbench.batch.stepsLabel')}
                hint={
                  steps <= 28
                    ? t('imageStudio.workbench.cabin.stepsFreeHint')
                    : t('imageStudio.workbench.cabin.stepsPaidHint')
                }
              >
                <Input
                  size="small"
                  type="number"
                  min={1}
                  max={50}
                  value={String(steps)}
                  data-testid="vs-compose-steps-input"
                  onChange={(_, data) => {
                    const num = Math.max(1, Math.min(50, Math.round(Number(data.value) || 28)));
                    onStepsChange(num);
                  }}
                />
              </Field>

              <Field
                label={t('imageStudio.workbench.cabin.cfgLabel', { value: cfgScale.toFixed(1) })}
              >
                <Slider
                  min={1}
                  max={10}
                  step={0.5}
                  value={cfgScale}
                  data-testid="vs-compose-cfg-slider"
                  onChange={(_, data) => onCfgScaleChange(data.value)}
                />
              </Field>

              <Field
                label={t('imageStudio.workbench.compose.stopAnlasLabel')}
                hint={t('imageStudio.workbench.compose.stopAnlasHint')}
              >
                <Input
                  size="small"
                  type="number"
                  min={0}
                  value={stopAnlasInput}
                  data-testid="vs-stop-anlas-input"
                  onChange={(_, data) => onStopAnlasInputChange(data.value)}
                />
              </Field>
            </div>

            <Field label={t('imageStudio.workbench.compose.textGuardTitle')}>
              <Input
                size="small"
                value={textOverlay}
                placeholder={t('imageStudio.workbench.compose.textGuardPlaceholderShort')}
                data-testid="vs-text-overlay-input"
                onChange={(_, data) => onTextOverlayChange(data.value)}
              />
            </Field>

            <div className="vs-row-between">
              <Checkbox
                checked={antiSplit}
                label={t('imageStudio.workbench.compose.antiSplitLabel')}
                onChange={(_, data) => onAntiSplitChange(data.checked === true)}
              />
              <Button
                size="small"
                appearance="subtle"
                icon={<FluentIcon name="upload" />}
                onClick={() => stealthInputRef.current?.click()}
              >
                {t('imageStudio.workbench.compose.stealthQuickDrop')}
              </Button>
              <input
                ref={stealthInputRef}
                type="file"
                accept="image/png"
                hidden
                onChange={(event) => {
                  const f = event.target.files?.[0];
                  if (f) onQuickStealthFile(f);
                  event.target.value = '';
                }}
              />
            </div>

            {stealthStatus && (
              <InlineNotice
                intent="neutral"
                compact
                animated={false}
                className="vs-muted"
                role="status"
              >
                {stealthStatus}
              </InlineNotice>
            )}

            {/* On-demand Managed Multi-Direction AI Planning & Operation History Drawer Entry */}
            <div className="vs-compose-section vs-row-between">
              <span className="vs-muted">
                {t('imageStudio.workbench.cabin.managedOpsEntryHint')}
              </span>
              <Button
                size="small"
                appearance="secondary"
                icon={<FluentIcon name="bot" />}
                data-testid="vs-open-managed-ops-drawer"
                onClick={onOpenManagedOpsDrawer}
              >
                {t('imageStudio.workbench.cabin.managedOpsEntryBtn')}
              </Button>
            </div>
          </div>
        )}

        {activeTab === 'refs' && (
          <div className="vs-stack-sm vs-prompt-cabin__pane" data-testid="vs-cabin-pane-refs">
            {deriveRequest && (
              <div className="vs-surface-subtle vs-row-between" data-testid="vs-derive-active-chip">
                <span className="vs-muted">
                  {`${t(
                    deriveRequest.kind === 'inpaint'
                      ? 'imageStudio.workbench.detail.deriveInpaint'
                      : deriveRequest.kind === 'lighting_variant'
                        ? 'imageStudio.workbench.detail.deriveLighting'
                        : 'imageStudio.workbench.detail.deriveOutpaint',
                  )} · ${t('imageStudio.operation.deriveSourceAsset', { assetId: deriveRequest.assetId })}`}
                </span>
                <div className="vs-row vs-compact-row">
                  <Button size="small" appearance="subtle" onClick={onOpenManagedOpsDrawer}>
                    {t('imageStudio.workbench.cabin.managedOpsShort')}
                  </Button>
                  {onClearDeriveRequest && (
                    <Button size="small" appearance="subtle" onClick={onClearDeriveRequest}>
                      {t('imageStudio.atlas.dismissBanner')}
                    </Button>
                  )}
                </div>
              </div>
            )}

            {/* Base Image (img2img) */}
            <div className="vs-surface-subtle vs-stack-sm" data-testid="vs-base-image-section">
              <div className="vs-row-between">
                <strong className="vs-capsule-label">
                  {t('imageStudio.workbench.cabin.baseImageTitle')}
                </strong>
                <div className="vs-row vs-compact-row">
                  {currentStageAssetId && (
                    <Button
                      size="small"
                      appearance="secondary"
                      icon={<FluentIcon name="image" />}
                      data-testid="vs-use-current-stage-base-btn"
                      onClick={() => onBaseImageAssetIdChange(currentStageAssetId)}
                    >
                      {t('imageStudio.workbench.cabin.useCurrentStage')}
                    </Button>
                  )}
                  {baseImageAssetId && (
                    <Button
                      size="small"
                      appearance="subtle"
                      icon={<FluentIcon name="close" />}
                      data-testid="vs-clear-base-image-btn"
                      onClick={() => onBaseImageAssetIdChange('')}
                    >
                      {t('imageStudio.managed.removeBase')}
                    </Button>
                  )}
                </div>
              </div>

              <Select
                size="small"
                aria-label={t('imageStudio.workbench.cabin.baseImageTitle')}
                value={baseImageAssetId}
                data-testid="vs-base-image-select"
                onChange={(event) => onBaseImageAssetIdChange(event.target.value)}
              >
                <option value="">{t('imageStudio.workbench.cabin.baseImageNone')}</option>
                {activeAssets.map((a) => (
                  <option key={a.assetId} value={a.assetId}>
                    {`${a.assetId} (${a.width}×${a.height})`}
                  </option>
                ))}
              </Select>

              {baseAsset && (
                <div className="vs-stack-sm">
                  <div className="vs-row vs-compact-row">
                    <SafeVisualImage
                      compact
                      src={studioMediaUrl(projectPath, baseAsset.relativePath)}
                      alt={baseAsset.assetId}
                      rail={baseAsset.rail}
                      blurOverride={baseAsset.blurOverride}
                      scopeKey={`base-img-${projectPath}-${baseAsset.assetId}`}
                      className="vs-precise-ref-thumb"
                      t={t}
                    />
                    <span className="vs-muted">{`${baseAsset.assetId} · ${baseAsset.width}×${baseAsset.height}`}</span>
                  </div>
                  <div className="vs-two-col">
                    <Field
                      label={`${t('imageStudio.managed.baseStrength')}: ${baseImageStrength.toFixed(2)}`}
                    >
                      <Slider
                        min={0.05}
                        max={0.99}
                        step={0.05}
                        value={baseImageStrength}
                        onChange={(_, d) => onBaseImageStrengthChange(d.value)}
                      />
                    </Field>
                    <Field
                      label={`${t('imageStudio.managed.baseNoise')}: ${baseImageNoise.toFixed(2)}`}
                    >
                      <Slider
                        min={0}
                        max={0.5}
                        step={0.05}
                        value={baseImageNoise}
                        onChange={(_, d) => onBaseImageNoiseChange(d.value)}
                      />
                    </Field>
                  </div>
                </div>
              )}
            </div>

            {/* Attached Inpaint Sketch Mask Chip */}
            <div className="vs-surface-subtle vs-row-between" data-testid="vs-ref-mask-section">
              {exportedMaskBase64 ? (
                <>
                  <span className="vs-pill vs-pill--mask" data-testid="vs-ref-mask-chip">
                    {t('imageStudio.operation.exportedMaskAttached')}
                  </span>
                  <div className="vs-row vs-compact-row">
                    <Button size="small" appearance="secondary" onClick={onSwitchToSketchStage}>
                      {t('imageStudio.workbench.cabin.editMaskBtn')}
                    </Button>
                    {onClearExportedMask && (
                      <Button size="small" appearance="subtle" onClick={onClearExportedMask}>
                        {t('imageStudio.atlas.dismissBanner')}
                      </Button>
                    )}
                  </div>
                </>
              ) : (
                <>
                  <span className="vs-muted">{t('imageStudio.workbench.cabin.noMaskHint')}</span>
                  <Button
                    size="small"
                    appearance="subtle"
                    icon={<FluentIcon name="edit" />}
                    onClick={onSwitchToSketchStage}
                  >
                    {t('imageStudio.workbench.cabin.drawMaskBtn')}
                  </Button>
                </>
              )}
            </div>

            {/* V5 / V4.5 Precise References */}
            <ImageStudioPreciseRefSection
              projectPath={projectPath}
              engine={engine}
              availableAssets={availableAssets}
              items={preciseReferences}
              onChange={onPreciseReferencesChange}
              defaultOpen
              t={t}
            />
          </div>
        )}
      </ContentTransition>

      {/* Shared Live Feedback Area */}
      {compileError && <AlertBanner intent="error">{compileError}</AlertBanner>}

      {actionNotice && (
        <AlertBanner
          intent={actionNotice.intent}
          data-testid="vs-compose-action-notice"
          data-status-intent={actionNotice.intent}
        >
          {actionNotice.message}
        </AlertBanner>
      )}

      {compiledPreviewText && (
        <div className="vs-surface-subtle" data-testid="vs-compiled-preview">
          <strong className="vs-capsule-label">
            {t('imageStudio.workbench.compose.compiledPreview')}
          </strong>
          {droppedSlopCount > 0 && (
            <p className="vs-muted">
              {t('imageStudio.workbench.compose.droppedSlopNotice', { count: droppedSlopCount })}
            </p>
          )}
          <pre className="vs-code-block">{compiledPreviewText}</pre>
        </div>
      )}
    </div>
  );
}
