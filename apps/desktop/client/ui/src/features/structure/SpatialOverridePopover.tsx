import { useState } from 'react';
import type { MouseEvent } from 'react';
import type { SceneArtOverride, SceneGraph } from '@closure/shared-contracts';
import type { SpatialContinuityIssue } from '../../shared/api/atlasEcosystem';
import {
  Button,
  FluentIcon,
  Input,
  Popover,
  PopoverSurface,
  PopoverTrigger,
} from '../../shared/components/fluent';
import { translate, useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { useAtlasEcosystemStore } from '../../shared/store/atlasEcosystemStore';
import { isSceneGraphLike } from './stream/sceneGraphGuards';
import { getDesktopNamespace } from '../../shared/api/callDesktop';

export const SPATIAL_OVERRIDE_REASON_KEYS = [
  'omit_travel',
  'parallel_montage',
  'flashback',
  'arcane_teleport',
  'literary_whitespace',
] as const;

export type SpatialOverrideReasonKey = (typeof SPATIAL_OVERRIDE_REASON_KEYS)[number];

/**
 * Sanitize raw schema / enum identifiers (e.g. `freeform_override`) in user-facing
 * spatial hints and override reasons so creators never see internal field names.
 */
export function sanitizeSpatialUserText(text: string | undefined, locale: string): string {
  if (!text) return '';
  const trimmed = text.trim();
  if (!trimmed) return '';
  const overrideWord = translate(locale, 'structure.spatialOverride.wordOverride');
  const montageWord = translate(locale, 'structure.spatialOverride.wordMontage');
  const hardCutWord = translate(locale, 'structure.spatialOverride.wordHardCut');
  if (/^`?freeform_override`?$/i.test(trimmed)) return overrideWord;
  return trimmed
    .replace(/`?freeform_override`?/gi, overrideWord)
    .replace(/`?montage_skip`?/gi, montageWord)
    .replace(/`?hard_cut`?/gi, hardCutWord);
}

/** Match an art_overrides entry against a SpatialContinuityIssue (supports legacy travel keys & wildcard). */
export function findSpatialArtOverride(
  artOverrides: readonly SceneArtOverride[] | undefined,
  issue: Pick<
    SpatialContinuityIssue,
    'issueCode' | 'overrideCheckKey' | 'overrideScope' | 'sceneId'
  >,
): SceneArtOverride | undefined {
  if (!Array.isArray(artOverrides) || artOverrides.length === 0) return undefined;
  const acceptedChecks = new Set<string>([issue.overrideCheckKey, issue.issueCode, '*']);
  if (issue.issueCode === 'spatial-travel-conflict') {
    acceptedChecks.add('spatial-travel');
    acceptedChecks.add('spatial-teleport');
  }
  return artOverrides.find((ov) => {
    if (!acceptedChecks.has(ov.check)) return false;
    const scope = ov.scope?.trim();
    if (!scope) return true;
    return (
      scope === issue.overrideScope ||
      scope === issue.sceneId ||
      scope.endsWith(`->${issue.sceneId}`)
    );
  });
}

/** Pure helper returning whether a spatial continuity issue is currently exempted by backend or live art_overrides. */
export function resolveSpatialIssueOverrideState(
  issue: SpatialContinuityIssue,
  artOverrides?: readonly SceneArtOverride[],
): { exempted: boolean; reason?: string; matchedOverride?: SceneArtOverride } {
  const matchedOverride = findSpatialArtOverride(artOverrides, issue);
  if (matchedOverride) {
    return {
      exempted: true,
      reason: matchedOverride.reason?.trim() || issue.exemptionReason,
      matchedOverride,
    };
  }
  if (issue.exempted) {
    return {
      exempted: true,
      reason: issue.exemptionReason,
    };
  }
  return { exempted: false };
}

/** Pure helper: append or replace a spatial override inside `scene_graph.art_overrides`. */
export function applySpatialArtOverride(graph: SceneGraph, entry: SceneArtOverride): SceneGraph {
  const existing = Array.isArray(graph.art_overrides) ? graph.art_overrides : [];
  const nextScope = entry.scope?.trim() || undefined;
  const filtered = existing.filter(
    (ov) => !(ov.check === entry.check && (ov.scope?.trim() || undefined) === nextScope),
  );
  const nextEntry: SceneArtOverride = {
    check: entry.check,
    ...(nextScope ? { scope: nextScope } : {}),
    ...(entry.reason?.trim() ? { reason: entry.reason.trim() } : {}),
  };
  return {
    ...graph,
    art_overrides: [...filtered, nextEntry],
  };
}

/** Pure helper: remove a matching spatial override from `scene_graph.art_overrides`. */
export function removeSpatialArtOverride(
  graph: SceneGraph,
  issue: Pick<
    SpatialContinuityIssue,
    'issueCode' | 'overrideCheckKey' | 'overrideScope' | 'sceneId'
  >,
): SceneGraph {
  const existing = Array.isArray(graph.art_overrides) ? graph.art_overrides : [];
  const matched = findSpatialArtOverride(existing, issue);
  if (!matched) return graph;
  return {
    ...graph,
    art_overrides: existing.filter((ov) => ov !== matched),
  };
}

/** Persist a spatial literary override to `scene_graph.art_overrides` and refresh continuity projection if bridged. */
export async function persistSpatialArtOverride(
  issue: SpatialContinuityIssue,
  reason: string,
): Promise<boolean> {
  const state = useAppStore.getState();
  const raw = state.creativeFields.scene_graph;
  if (!isSceneGraphLike(raw)) return false;
  const nextGraph = applySpatialArtOverride(raw as SceneGraph, {
    check: issue.overrideCheckKey || issue.issueCode,
    scope: issue.overrideScope || issue.sceneId,
    reason,
  });
  const saved = await state.saveSceneGraph(nextGraph);
  const projectPath = useAppStore.getState().currentProject?.path;
  if (projectPath && typeof window !== 'undefined' && getDesktopNamespace('atlas')) {
    void useAtlasEcosystemStore.getState().refreshAtlasContinuityIssues(projectPath);
  }
  return saved;
}

/** Revoke a spatial literary override from `scene_graph.art_overrides`. */
export async function revokeSpatialArtOverride(issue: SpatialContinuityIssue): Promise<boolean> {
  const state = useAppStore.getState();
  const raw = state.creativeFields.scene_graph;
  if (!isSceneGraphLike(raw)) return false;
  const nextGraph = removeSpatialArtOverride(raw as SceneGraph, issue);
  const saved = await state.saveSceneGraph(nextGraph);
  const projectPath = useAppStore.getState().currentProject?.path;
  if (projectPath && typeof window !== 'undefined' && getDesktopNamespace('atlas')) {
    void useAtlasEcosystemStore.getState().refreshAtlasContinuityIssues(projectPath);
  }
  return saved;
}

export interface SpatialOverridePopoverProps {
  issue: SpatialContinuityIssue;
  artOverrides?: readonly SceneArtOverride[];
  readOnly?: boolean;
  /**
   * When rendered inside an existing Popover (e.g. ValidationBadges), avoid nested Popovers
   * by toggling an inline quick-reason picker directly inside the host surface.
   */
  inline?: boolean;
  onApplied?: (reason: string) => void;
  onRevoked?: () => void;
}

export function SpatialOverridePopover({
  issue,
  artOverrides,
  readOnly = false,
  inline = false,
  onApplied,
  onRevoked,
}: SpatialOverridePopoverProps) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const { t } = useI18n(resolvedLocale);
  const [open, setOpen] = useState(false);
  const [customReason, setCustomReason] = useState('');
  const [busy, setBusy] = useState(false);

  const overrideState = resolveSpatialIssueOverrideState(issue, artOverrides);

  const stopBubble = (e: MouseEvent) => {
    e.stopPropagation();
  };

  const handleApplyReason = async (reasonText: string) => {
    if (readOnly || busy) return;
    const trimmed = reasonText.trim();
    if (!trimmed) return;
    setBusy(true);
    try {
      await persistSpatialArtOverride(issue, trimmed);
      setOpen(false);
      setCustomReason('');
      onApplied?.(trimmed);
    } finally {
      setBusy(false);
    }
  };

  const handleRevoke = async () => {
    if (readOnly || busy) return;
    setBusy(true);
    try {
      await revokeSpatialArtOverride(issue);
      onRevoked?.();
    } finally {
      setBusy(false);
    }
  };

  if (overrideState.exempted) {
    const cleanReason = sanitizeSpatialUserText(overrideState.reason, resolvedLocale);
    const isRedundantDefault =
      !cleanReason ||
      cleanReason === '刻意破格' ||
      cleanReason.toLowerCase() === 'intentional jump-cut';
    const label = !isRedundantDefault
      ? t('structure.spatial.overrideAppliedWithReason', { reason: cleanReason })
      : t('structure.spatial.overrideApplied');
    return (
      <div
        className="spatial-override-applied"
        data-spatial-override-state="exempted"
        data-spatial-issue-id={issue.id}
        onClick={stopBubble}
      >
        <span className="spatial-override-pill">
          <FluentIcon name="sparkle" width={12} height={12} /> {label}
        </span>
        {!readOnly && overrideState.matchedOverride && (
          <Button
            size="small"
            appearance="subtle"
            disabled={busy}
            data-action="spatial-override-revoke"
            onClick={() => {
              void handleRevoke();
            }}
          >
            {t('structure.spatial.overrideRevoke')}
          </Button>
        )}
      </div>
    );
  }

  const reasonPickerBody = (
    <div
      className="spatial-override-panel"
      data-spatial-override-panel={issue.id}
      onClick={stopBubble}
    >
      <p className="spatial-override-panel__title">{t('structure.spatial.overrideMenuTitle')}</p>
      <p className="spatial-override-panel__hint">{t('structure.spatial.overrideHint')}</p>
      <div
        className="spatial-override-presets"
        role="group"
        aria-label={t('structure.spatial.overrideMenuTitle')}
      >
        {SPATIAL_OVERRIDE_REASON_KEYS.map((key) => {
          const reasonLabel = t(`structure.spatial.reasons.${key}`);
          return (
            <Button
              key={key}
              size="small"
              appearance="outline"
              disabled={readOnly || busy}
              className="spatial-override-preset-btn"
              data-spatial-override-reason={key}
              onClick={() => {
                void handleApplyReason(reasonLabel);
              }}
            >
              {reasonLabel}
            </Button>
          );
        })}
      </div>
      <div className="spatial-override-custom-row">
        <Input
          size="small"
          className="spatial-override-custom-input"
          value={customReason}
          disabled={readOnly || busy}
          placeholder={t('structure.spatial.overrideReasonPlaceholder')}
          aria-label={t('structure.spatial.overrideReasonPlaceholder')}
          data-spatial-override-custom-input={issue.id}
          onChange={(_, d) => setCustomReason(d.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.stopPropagation();
              setOpen(false);
            } else if (e.key === 'Enter' && customReason.trim()) {
              e.preventDefault();
              void handleApplyReason(customReason);
            }
          }}
        />
        <Button
          size="small"
          appearance="primary"
          disabled={readOnly || busy || !customReason.trim()}
          data-action="spatial-override-confirm-custom"
          onClick={() => {
            void handleApplyReason(customReason);
          }}
        >
          {t('structure.spatial.overrideConfirm')}
        </Button>
      </div>
    </div>
  );

  if (inline) {
    return (
      <div
        className="spatial-override-inline"
        data-spatial-override-state="active"
        onClick={stopBubble}
      >
        <Button
          size="small"
          appearance="subtle"
          icon={<FluentIcon name="sparkle" width={12} height={12} />}
          disabled={readOnly}
          className="spatial-override-trigger"
          data-action="spatial-override-trigger"
          data-spatial-issue-id={issue.id}
          aria-expanded={open}
          onClick={() => setOpen((prev) => !prev)}
        >
          {t('structure.spatial.overrideTrigger')}
        </Button>
        {open && reasonPickerBody}
      </div>
    );
  }

  return (
    <div
      className="spatial-override-host"
      data-spatial-override-state="active"
      onClick={stopBubble}
    >
      <Popover open={open} onOpenChange={(_, data) => setOpen(data.open)} positioning="below-start">
        <PopoverTrigger disableButtonEnhancement>
          <Button
            size="small"
            appearance="subtle"
            icon={<FluentIcon name="sparkle" width={12} height={12} />}
            disabled={readOnly}
            className="spatial-override-trigger"
            data-action="spatial-override-trigger"
            data-spatial-issue-id={issue.id}
          >
            {t('structure.spatial.overrideTrigger')}
          </Button>
        </PopoverTrigger>
        <PopoverSurface className="spatial-override-popover-surface">
          {reasonPickerBody}
        </PopoverSurface>
      </Popover>
    </div>
  );
}
