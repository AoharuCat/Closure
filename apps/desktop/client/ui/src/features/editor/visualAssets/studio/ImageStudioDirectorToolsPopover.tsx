import { useState } from 'react';
import {
  DIRECTOR_EMOTIONS,
  type VisualAssetRecord,
  type VisualProviderEngine,
} from '@closure/shared-contracts';
import {
  Button,
  Checkbox,
  Field,
  FluentIcon,
  Input,
  MessageBar,
  MessageBarBody,
  Popover,
  PopoverSurface,
  PopoverTrigger,
  Select,
  Slider,
} from '../../../../shared/components/fluent';
import { studioEvolutionBridge } from './studioEvolutionBridge';

export type DirectorQuickToolKey =
  | 'bg-removal'
  | 'emotion'
  | 'lineart'
  | 'sketch'
  | 'colorize'
  | 'declutter'
  | 'outpaint'
  | 'enhance'
  | 'upscale';

type QuickToolKey = DirectorQuickToolKey;

const QUICK_TOOL_ITEMS: ReadonlyArray<{ readonly key: QuickToolKey; readonly labelKey: string }> = [
  { key: 'bg-removal', labelKey: 'imageStudio.workbench.directorTools.bgRemoval' },
  { key: 'emotion', labelKey: 'imageStudio.workbench.directorTools.emotion' },
  { key: 'lineart', labelKey: 'imageStudio.workbench.directorTools.lineart' },
  { key: 'sketch', labelKey: 'imageStudio.workbench.directorTools.sketch' },
  { key: 'colorize', labelKey: 'imageStudio.workbench.directorTools.colorize' },
  { key: 'declutter', labelKey: 'imageStudio.workbench.directorTools.declutter' },
  { key: 'outpaint', labelKey: 'imageStudio.workbench.directorTools.outpaint' },
  { key: 'enhance', labelKey: 'imageStudio.workbench.directorTools.enhance' },
  { key: 'upscale', labelKey: 'imageStudio.workbench.directorTools.upscale' },
];

export interface ImageStudioDirectorToolsPopoverProps {
  projectId: string;
  projectPath: string;
  sourceAssetId: string | null;
  engine: VisualProviderEngine;
  isSandboxShowcase?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  selectedTool?: DirectorQuickToolKey;
  onSelectedToolChange?: (tool: DirectorQuickToolKey) => void;
  onCompleted?: (assets: VisualAssetRecord[]) => Promise<void> | void;
  t: (key: string, vars?: Record<string, string | number>) => string;
}

/**
 * Lightweight preview-toolbar Director & ImageOp Popover:
 * - Background removal (3 variants), 24 expressions, lineart, sketch, colorize, declutter (`directorToolRun`)
 * - Seamless outpaint, HD enhance, upscale (`imageOpRun`)
 */
export function ImageStudioDirectorToolsPopover({
  projectId,
  projectPath,
  sourceAssetId,
  engine,
  isSandboxShowcase = false,
  open: controlledOpen,
  onOpenChange: controlledOnOpenChange,
  selectedTool: controlledTool,
  onSelectedToolChange: controlledOnToolChange,
  onCompleted,
  t,
}: ImageStudioDirectorToolsPopoverProps) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const [uncontrolledTool, setUncontrolledTool] = useState<QuickToolKey>('bg-removal');
  const open = controlledOpen ?? uncontrolledOpen;
  const setOpen = (next: boolean) => {
    setUncontrolledOpen(next);
    controlledOnOpenChange?.(next);
  };
  const selectedTool = controlledTool ?? uncontrolledTool;
  const setSelectedTool = (next: QuickToolKey) => {
    setUncontrolledTool(next);
    controlledOnToolChange?.(next);
  };
  const [emotion, setEmotion] = useState<(typeof DIRECTOR_EMOTIONS)[number]>('happy');
  const [defry, setDefry] = useState(1);
  const [promptHint, setPromptHint] = useState('');
  const [outpaintTop, setOutpaintTop] = useState(false);
  const [outpaintBottom, setOutpaintBottom] = useState(true);
  const [outpaintLeft, setOutpaintLeft] = useState(false);
  const [outpaintRight, setOutpaintRight] = useState(false);
  const [enhanceMagnitude, setEnhanceMagnitude] = useState(2);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ intent: 'success' | 'error'; text: string } | null>(null);
  const outpaintInvalid =
    selectedTool === 'outpaint' &&
    !outpaintTop &&
    !outpaintBottom &&
    !outpaintLeft &&
    !outpaintRight;

  const handleRun = async () => {
    if (!sourceAssetId || isSandboxShowcase || outpaintInvalid) return;
    setBusy(true);
    setNotice(null);
    const authorActionId = `author-tool-${Date.now()}`;
    try {
      if (selectedTool === 'outpaint' || selectedTool === 'enhance' || selectedTool === 'upscale') {
        const res = await studioEvolutionBridge.imageOpRun({
          projectId,
          projectPath,
          sourceAssetId,
          operation: selectedTool,
          authorActionId,
          engine,
          ...(promptHint.trim() ? { prompt: promptHint.trim() } : {}),
          ...(selectedTool === 'outpaint'
            ? {
                edges: {
                  top: outpaintTop ? 256 : 0,
                  right: outpaintRight ? 256 : 0,
                  bottom: outpaintBottom ? 256 : 0,
                  left: outpaintLeft ? 256 : 0,
                },
              }
            : {}),
          ...(selectedTool === 'enhance' ? { magnitude: enhanceMagnitude, scale: 1.5 } : {}),
          ...(selectedTool === 'upscale' ? { scale: 2 } : {}),
        });
        if (!res.ok) {
          setNotice({
            intent: 'error',
            text: t('imageStudio.workbench.directorTools.failed', { reason: res.error }),
          });
          return;
        }
        setNotice({
          intent: 'success',
          text: t('imageStudio.workbench.directorTools.success', { count: res.data.assets.length }),
        });
        await onCompleted?.(res.data.assets);
        return;
      }

      const res = await studioEvolutionBridge.directorToolRun({
        projectId,
        projectPath,
        sourceAssetId,
        tool: selectedTool,
        authorActionId,
        engine,
        ...(selectedTool === 'emotion' ? { emotion, defry } : {}),
        ...(selectedTool === 'colorize' ? { defry } : {}),
        ...(promptHint.trim() ? { prompt: promptHint.trim() } : {}),
      });
      if (!res.ok) {
        setNotice({
          intent: 'error',
          text: t('imageStudio.workbench.directorTools.failed', { reason: res.error }),
        });
        return;
      }
      setNotice({
        intent: 'success',
        text: t('imageStudio.workbench.directorTools.success', { count: res.data.assets.length }),
      });
      await onCompleted?.(res.data.assets);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Popover open={open} onOpenChange={(_, data) => setOpen(data.open)} positioning="below-end">
      <PopoverTrigger disableButtonEnhancement>
        <Button
          size="small"
          appearance="subtle"
          icon={<FluentIcon name="sparkle" />}
          data-testid="vs-director-tools-trigger"
        >
          {t('imageStudio.workbench.directorTools.triggerBtn')}
        </Button>
      </PopoverTrigger>
      <PopoverSurface className="vs-tools-popover" data-testid="vs-director-tools-popover">
        <div className="vs-stack-sm">
          <strong className="vs-capsule-label">
            {t('imageStudio.workbench.directorTools.title')}
          </strong>
          {!sourceAssetId && (
            <p className="vs-muted">{t('imageStudio.workbench.directorTools.noSource')}</p>
          )}

          <div
            className="vs-tools-grid"
            role="group"
            aria-label={t('imageStudio.workbench.directorTools.title')}
          >
            {QUICK_TOOL_ITEMS.map((item) => (
              <Button
                key={item.key}
                size="small"
                appearance={selectedTool === item.key ? 'primary' : 'subtle'}
                aria-pressed={selectedTool === item.key}
                data-testid={`vs-director-tool-opt-${item.key}`}
                onClick={() => setSelectedTool(item.key)}
              >
                {t(item.labelKey)}
              </Button>
            ))}
          </div>

          {selectedTool === 'emotion' && (
            <Field label={t('imageStudio.workbench.directorTools.emotionLabel')}>
              <Select
                size="small"
                value={emotion}
                data-testid="vs-director-emotion-select"
                onChange={(event) => {
                  const next = event.target.value as (typeof DIRECTOR_EMOTIONS)[number];
                  if ((DIRECTOR_EMOTIONS as readonly string[]).includes(next)) setEmotion(next);
                }}
              >
                {DIRECTOR_EMOTIONS.map((em) => (
                  <option key={em} value={em}>
                    {t(`imageStudio.workbench.directorTools.emotionNames.${em}`)}
                  </option>
                ))}
              </Select>
            </Field>
          )}

          {(selectedTool === 'emotion' || selectedTool === 'colorize') && (
            <Field label={`${t('imageStudio.workbench.directorTools.defryLabel')}: ${defry}`}>
              <Slider
                min={0}
                max={5}
                step={1}
                value={defry}
                onChange={(_, d) => setDefry(d.value)}
              />
            </Field>
          )}

          {selectedTool === 'outpaint' && (
            <div className="vs-stack-sm">
              <span className="vs-capsule-label">
                {t('imageStudio.workbench.directorTools.outpaintDirection')}
              </span>
              <div className="vs-two-col">
                <Checkbox
                  checked={outpaintTop}
                  label={t('imageStudio.workbench.directorTools.outpaintTop')}
                  onChange={(_, d) => setOutpaintTop(d.checked === true)}
                />
                <Checkbox
                  checked={outpaintBottom}
                  label={t('imageStudio.workbench.directorTools.outpaintBottom')}
                  onChange={(_, d) => setOutpaintBottom(d.checked === true)}
                />
                <Checkbox
                  checked={outpaintLeft}
                  label={t('imageStudio.workbench.directorTools.outpaintLeft')}
                  onChange={(_, d) => setOutpaintLeft(d.checked === true)}
                />
                <Checkbox
                  checked={outpaintRight}
                  label={t('imageStudio.workbench.directorTools.outpaintRight')}
                  onChange={(_, d) => setOutpaintRight(d.checked === true)}
                />
              </div>
              {outpaintInvalid && (
                <MessageBar intent="warning" data-testid="vs-director-outpaint-empty-warning">
                  <MessageBarBody>
                    {t('imageStudio.workbench.directorTools.outpaintDirection')}
                  </MessageBarBody>
                </MessageBar>
              )}
            </div>
          )}

          {selectedTool === 'enhance' && (
            <Field
              label={`${t('imageStudio.workbench.directorTools.enhanceLevel')}: ${enhanceMagnitude}`}
            >
              <Slider
                min={1}
                max={5}
                step={1}
                value={enhanceMagnitude}
                onChange={(_, d) => setEnhanceMagnitude(d.value)}
              />
            </Field>
          )}

          {(selectedTool === 'emotion' ||
            selectedTool === 'colorize' ||
            selectedTool === 'outpaint' ||
            selectedTool === 'enhance') && (
            <Field label={t('imageStudio.workbench.directorTools.promptHintLabel')}>
              <Input
                size="small"
                value={promptHint}
                placeholder={t('imageStudio.workbench.directorTools.promptHintPlaceholder')}
                onChange={(_, d) => setPromptHint(d.value)}
              />
            </Field>
          )}

          {notice && (
            <MessageBar intent={notice.intent} data-testid="vs-director-tools-notice">
              <MessageBarBody>{notice.text}</MessageBarBody>
            </MessageBar>
          )}

          <div className="vs-row-between">
            <span className="vs-muted">
              {busy ? t('imageStudio.workbench.directorTools.running') : ''}
            </span>
            <Button
              size="small"
              appearance="primary"
              disabled={!sourceAssetId || busy || isSandboxShowcase || outpaintInvalid}
              data-testid="vs-director-tools-run-btn"
              onClick={() => void handleRun()}
            >
              {t('imageStudio.workbench.directorTools.runTool')}
            </Button>
          </div>
        </div>
      </PopoverSurface>
    </Popover>
  );
}
