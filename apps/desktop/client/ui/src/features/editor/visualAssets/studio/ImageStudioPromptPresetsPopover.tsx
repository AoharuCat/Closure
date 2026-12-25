import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { FullPromptPresetRecord, PromptBlockRecord } from '@closure/shared-contracts';
import {
  Button,
  FluentIcon,
  Input,
  MessageBar,
  MessageBarBody,
  Popover,
  PopoverSurface,
  PopoverTrigger,
  Select,
  Tab,
  TabList,
  Textarea,
} from '../../../../shared/components/fluent';
import { useAppStore } from '../../../../shared/store/appStore';
import { useVisualStudioStore } from '../../../../shared/store/visualStudioStore';
import { ContentTransition } from '../../../../shared/components/motion';
import { resolveProjectAllowedRail } from './visualStudioWave6Helpers';
import { studioEvolutionBridge } from './studioEvolutionBridge';

export interface ComposerFullPresetSnapshot {
  readonly positivePrompt: string;
  readonly negativePrompt: string;
  readonly width?: number;
  readonly height?: number;
  readonly model?: string;
  readonly steps?: number;
  readonly characters?: ReadonlyArray<{
    readonly id: string;
    readonly name?: string;
    readonly prompt: string;
    readonly negativePrompt?: string;
  }>;
}

export interface ImageStudioPromptPresetsPopoverProps {
  projectId: string;
  projectPath: string;
  isSandboxShowcase?: boolean;
  currentPositive: string;
  currentNegative: string;
  buildCurrentSnapshot: () => ComposerFullPresetSnapshot;
  onInsertPositiveBlock: (content: string) => void;
  onInsertNegativeBlock: (content: string) => void;
  onApplyFullPreset: (preset: FullPromptPresetRecord) => void;
  t: (key: string, vars?: Record<string, string | number>) => string;
}

/**
 * Reusable Positive/Negative Prompt Blocks & Full Prompt Presets Popover
 * backed by `promptPresetsList` / `promptPresetsMutate` IPCs.
 */
export function ImageStudioPromptPresetsPopover({
  projectId,
  projectPath,
  isSandboxShowcase = false,
  currentPositive,
  currentNegative,
  buildCurrentSnapshot,
  onInsertPositiveBlock,
  onInsertNegativeBlock,
  onApplyFullPreset,
  t,
}: ImageStudioPromptPresetsPopoverProps) {
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<'positive' | 'negative' | 'full'>('positive');
  const [blocks, setBlocks] = useState<PromptBlockRecord[]>([]);
  const [presets, setPresets] = useState<FullPromptPresetRecord[]>([]);
  const [newName, setNewName] = useState('');
  const [newContent, setNewContent] = useState('');
  const [scope, setScope] = useState<'project' | 'global'>('project');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ intent: 'success' | 'error'; text: string } | null>(null);
  const writingRulesByPath = useAppStore((s) => s.projectWritingRulesByPath);
  const authoritativeAllowAdult = useVisualStudioStore((s) => s.visualAuthoritativeAllowAdult);
  const ratingScope = useMemo<'general' | 'adult_only'>(() => {
    if (isSandboxShowcase) return 'general';
    const rail = resolveProjectAllowedRail(
      writingRulesByPath,
      projectPath,
      authoritativeAllowAdult,
    );
    return rail === 'adult_only' ? 'adult_only' : 'general';
  }, [isSandboxShowcase, writingRulesByPath, projectPath, authoritativeAllowAdult]);
  const mountedRef = useRef(true);
  const loadSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      loadSeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    loadSeqRef.current += 1;
    setBlocks([]);
    setPresets([]);
    setNewName('');
    setNewContent('');
    setNotice(null);
  }, [projectId, projectPath]);

  const loadAll = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    const res = await studioEvolutionBridge.promptPresetsList({ projectId, projectPath });
    if (!mountedRef.current || seq !== loadSeqRef.current) return;
    if (res.ok) {
      setBlocks(res.data.blocks ?? []);
      setPresets(res.data.presets ?? []);
    }
  }, [projectId, projectPath]);

  useEffect(() => {
    if (open) {
      setNotice(null);
      void loadAll();
    }
  }, [open, loadAll]);

  const filteredBlocks = blocks.filter(
    (b) => b.polarity === (tab === 'negative' ? 'negative' : 'positive'),
  );

  const handleSaveBlock = async () => {
    if (isSandboxShowcase) return;
    const trimmedName = newName.trim();
    const content =
      newContent.trim() || (tab === 'negative' ? currentNegative.trim() : currentPositive.trim());
    if (!trimmedName || !content) return;
    setBusy(true);
    setNotice(null);
    try {
      const res = await studioEvolutionBridge.promptPresetsMutate({
        action: 'saveBlock',
        projectId,
        projectPath,
        block: {
          name: trimmedName,
          polarity: tab === 'negative' ? 'negative' : 'positive',
          category: 'general',
          content,
          tags: [],
          scope,
          ratingScope,
        },
      });
      if (!mountedRef.current) return;
      if (!res.ok) {
        setNotice({ intent: 'error', text: res.error });
        return;
      }
      setNewName('');
      setNewContent('');
      setNotice({
        intent: 'success',
        text: t('imageStudio.workbench.presets.savedNotice', { name: trimmedName }),
      });
      await loadAll();
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const handleDeleteBlock = async (block: PromptBlockRecord) => {
    if (isSandboxShowcase) return;
    setBusy(true);
    try {
      const res = await studioEvolutionBridge.promptPresetsMutate({
        action: 'deleteBlock',
        projectId,
        projectPath,
        blockId: block.blockId,
        scope: block.scope,
      });
      if (!mountedRef.current) return;
      if (res.ok) await loadAll();
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const handleSavePreset = async () => {
    if (isSandboxShowcase) return;
    const trimmedName = newName.trim();
    if (!trimmedName) return;
    const snap = buildCurrentSnapshot();
    setBusy(true);
    setNotice(null);
    try {
      const res = await studioEvolutionBridge.promptPresetsMutate({
        action: 'savePreset',
        projectId,
        projectPath,
        preset: {
          name: trimmedName,
          positivePrompt: snap.positivePrompt,
          negativePrompt: snap.negativePrompt,
          characters: (snap.characters ?? []).map((c) => ({
            id: c.id,
            ...(c.name ? { name: c.name } : {}),
            prompt: c.prompt,
            negativePrompt: c.negativePrompt ?? '',
          })),
          ...(snap.width ? { width: snap.width } : {}),
          ...(snap.height ? { height: snap.height } : {}),
          ...(snap.model ? { model: snap.model } : {}),
          ...(snap.steps ? { steps: snap.steps } : {}),
          scope,
          ratingScope,
        },
      });
      if (!mountedRef.current) return;
      if (!res.ok) {
        setNotice({ intent: 'error', text: res.error });
        return;
      }
      setNewName('');
      setNotice({
        intent: 'success',
        text: t('imageStudio.workbench.presets.savedNotice', { name: trimmedName }),
      });
      await loadAll();
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const handleDeletePreset = async (preset: FullPromptPresetRecord) => {
    if (isSandboxShowcase) return;
    setBusy(true);
    try {
      const res = await studioEvolutionBridge.promptPresetsMutate({
        action: 'deletePreset',
        projectId,
        projectPath,
        presetId: preset.presetId,
        scope: preset.scope,
      });
      if (!mountedRef.current) return;
      if (res.ok) await loadAll();
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  return (
    <Popover open={open} onOpenChange={(_, data) => setOpen(data.open)} positioning="below-end">
      <PopoverTrigger disableButtonEnhancement>
        <Button
          size="small"
          appearance="subtle"
          icon={<FluentIcon name="library" />}
          data-testid="vs-prompt-presets-trigger"
        >
          {t('imageStudio.workbench.presets.triggerBtn')}
        </Button>
      </PopoverTrigger>
      <PopoverSurface className="vs-presets-popover" data-testid="vs-prompt-presets-popover">
        <div className="vs-stack-sm">
          <strong className="vs-capsule-label">{t('imageStudio.workbench.presets.title')}</strong>
          <TabList
            size="small"
            selectedValue={tab}
            onTabSelect={(_, d) => {
              if (d.value === 'positive' || d.value === 'negative' || d.value === 'full')
                setTab(d.value);
            }}
          >
            <Tab value="positive">{t('imageStudio.workbench.presets.tabPositive')}</Tab>
            <Tab value="negative">{t('imageStudio.workbench.presets.tabNegative')}</Tab>
            <Tab value="full">{t('imageStudio.workbench.presets.tabFull')}</Tab>
          </TabList>

          {notice && (
            <MessageBar intent={notice.intent} data-testid="vs-presets-notice">
              <MessageBarBody>{notice.text}</MessageBarBody>
            </MessageBar>
          )}

          <ContentTransition transitionKey={tab}>
            {tab !== 'full' ? (
              <div className="vs-stack-sm">
                <div className="vs-presets-list">
                  {filteredBlocks.length === 0 ? (
                    <p className="vs-muted">{t('imageStudio.workbench.presets.emptyBlocks')}</p>
                  ) : (
                    filteredBlocks.map((block) => (
                      <div key={block.blockId} className="vs-surface-subtle vs-row-between">
                        <div className="vs-stack-sm vs-flex-grow">
                          <strong>{block.name}</strong>
                          <span className="vs-muted">{block.content.slice(0, 88)}</span>
                        </div>
                        <div className="vs-row vs-compact-row">
                          <Button
                            size="small"
                            appearance="secondary"
                            onClick={() => {
                              if (tab === 'negative') onInsertNegativeBlock(block.content);
                              else onInsertPositiveBlock(block.content);
                              setOpen(false);
                            }}
                          >
                            {t('imageStudio.workbench.presets.insert')}
                          </Button>
                          <Button
                            size="small"
                            appearance="subtle"
                            disabled={busy || isSandboxShowcase}
                            icon={<FluentIcon name="delete" />}
                            aria-label={t('imageStudio.workbench.presets.delete')}
                            onClick={() => void handleDeleteBlock(block)}
                          />
                        </div>
                      </div>
                    ))
                  )}
                </div>

                <Input
                  size="small"
                  value={newName}
                  placeholder={t('imageStudio.workbench.presets.namePlaceholder')}
                  data-testid="vs-presets-name-input"
                  onChange={(_, d) => setNewName(d.value)}
                />
                <Textarea
                  rows={2}
                  value={newContent}
                  placeholder={t('imageStudio.workbench.presets.contentPlaceholder')}
                  onChange={(_, d) => setNewContent(d.value)}
                />
                <div className="vs-row-between">
                  <Select
                    size="small"
                    className="vs-compact-field"
                    value={scope}
                    onChange={(e) => setScope(e.target.value === 'global' ? 'global' : 'project')}
                  >
                    <option value="project">
                      {t('imageStudio.workbench.presets.scopeProject')}
                    </option>
                    <option value="global">{t('imageStudio.workbench.presets.scopeGlobal')}</option>
                  </Select>
                  <Button
                    size="small"
                    appearance="primary"
                    disabled={busy || isSandboxShowcase || !newName.trim()}
                    data-testid="vs-presets-save-block-btn"
                    onClick={() => void handleSaveBlock()}
                  >
                    {t('imageStudio.workbench.presets.saveCurrentBlock')}
                  </Button>
                </div>
              </div>
            ) : (
              <div className="vs-stack-sm">
                <div className="vs-presets-list">
                  {presets.length === 0 ? (
                    <p className="vs-muted">{t('imageStudio.workbench.presets.emptyPresets')}</p>
                  ) : (
                    presets.map((preset) => (
                      <div key={preset.presetId} className="vs-surface-subtle vs-row-between">
                        <div className="vs-stack-sm vs-flex-grow">
                          <strong>{preset.name}</strong>
                          <span className="vs-muted">{preset.positivePrompt.slice(0, 88)}</span>
                        </div>
                        <div className="vs-row vs-compact-row">
                          <Button
                            size="small"
                            appearance="primary"
                            onClick={() => {
                              onApplyFullPreset(preset);
                              setNotice({
                                intent: 'success',
                                text: t('imageStudio.workbench.presets.appliedNotice', {
                                  name: preset.name,
                                }),
                              });
                              setOpen(false);
                            }}
                          >
                            {t('imageStudio.workbench.presets.apply')}
                          </Button>
                          <Button
                            size="small"
                            appearance="subtle"
                            disabled={busy || isSandboxShowcase}
                            icon={<FluentIcon name="delete" />}
                            aria-label={t('imageStudio.workbench.presets.delete')}
                            onClick={() => void handleDeletePreset(preset)}
                          />
                        </div>
                      </div>
                    ))
                  )}
                </div>

                <Input
                  size="small"
                  value={newName}
                  placeholder={t('imageStudio.workbench.presets.namePlaceholder')}
                  data-testid="vs-presets-full-name-input"
                  onChange={(_, d) => setNewName(d.value)}
                />
                <div className="vs-row-between">
                  <Select
                    size="small"
                    className="vs-compact-field"
                    value={scope}
                    onChange={(e) => setScope(e.target.value === 'global' ? 'global' : 'project')}
                  >
                    <option value="project">
                      {t('imageStudio.workbench.presets.scopeProject')}
                    </option>
                    <option value="global">{t('imageStudio.workbench.presets.scopeGlobal')}</option>
                  </Select>
                  <Button
                    size="small"
                    appearance="primary"
                    disabled={busy || isSandboxShowcase || !newName.trim()}
                    data-testid="vs-presets-save-full-btn"
                    onClick={() => void handleSavePreset()}
                  >
                    {t('imageStudio.workbench.presets.saveCurrentPreset')}
                  </Button>
                </div>
              </div>
            )}
          </ContentTransition>
        </div>
      </PopoverSurface>
    </Popover>
  );
}
