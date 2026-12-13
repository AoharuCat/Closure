import type { ReadingActionKind } from '@closure/shared-contracts';
import type { SessionTrackScope } from '@closure/shared-contracts/renderer';
import { Field } from '../../../shared/components/fluent';
import { SegmentedControl } from '../../../shared/components/SegmentedControl';
import type { TranslateVars } from '../../../shared/i18n/useI18n';

export const READING_ACTIONS: ReadonlyArray<{ kind: ReadingActionKind; labelKey: string }> = [
  { kind: 'overview', labelKey: 'deepCreative.v2.readActions.overview' },
  { kind: 'reconstruct', labelKey: 'deepCreative.v2.readActions.reconstruct' },
  { kind: 'presuppose', labelKey: 'deepCreative.v2.readActions.presuppose' },
  { kind: 'transform', labelKey: 'deepCreative.v2.readActions.transform' },
  { kind: 'compare', labelKey: 'deepCreative.v2.readActions.compare' },
  { kind: 'translate', labelKey: 'deepCreative.v2.readActions.translate' },
  { kind: 'reread', labelKey: 'deepCreative.v2.readActions.reread' },
  { kind: 'generate', labelKey: 'deepCreative.v2.readActions.generate' },
];

export interface DeepCreativeTrackFieldProps {
  visible: boolean;
  value: SessionTrackScope;
  onChange: (track: SessionTrackScope) => void;
  testIdPrefix: 'di-launcher-track' | 'di-read-track';
  t: (key: string, vars?: TranslateVars) => string;
}

export function DeepCreativeTrackField({
  visible,
  value,
  onChange,
  testIdPrefix,
  t,
}: DeepCreativeTrackFieldProps) {
  if (!visible) return null;
  return (
    <Field label={t('deepCreative.v2.trackScopeLabel')}>
      <SegmentedControl<SessionTrackScope>
        size="sm"
        variant="compact"
        aria-label={t('deepCreative.v2.trackScopeLabel')}
        data-testid={`${testIdPrefix}-selector`}
        value={value}
        onChange={onChange}
        options={[
          {
            value: 'public',
            label: t('deepCreative.v2.trackScopePublic'),
            testId: `${testIdPrefix}-public`,
          },
          {
            value: 'adult',
            label: t('deepCreative.v2.trackScopeAdult'),
            testId: `${testIdPrefix}-adult`,
          },
        ]}
      />
    </Field>
  );
}

export function buildReadingDagSubmitPayload(input: {
  sessionId: string;
  draft: { turnId: string; kind: 'fork' | 'reread' | 'presuppose'; value: string };
  focusPrompt?: string;
}) {
  const raw = input.draft.value.trim();
  const fp = input.focusPrompt?.trim() || undefined;
  if (input.draft.kind === 'fork') {
    const lenses = raw
      .split(/[,，、;\n]+/)
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 6);
    if (lenses.length === 0) return null;
    return {
      action: 'fork' as const,
      sessionId: input.sessionId,
      sourceTurnId: input.draft.turnId,
      lenses,
      focusPrompt: fp,
    };
  }
  if (input.draft.kind === 'reread') {
    if (!raw) return null;
    return {
      action: 'reread' as const,
      sessionId: input.sessionId,
      sourceTurnId: input.draft.turnId,
      lens: raw,
      focusPrompt: fp,
    };
  }
  return {
    action: 'presuppose' as const,
    sessionId: input.sessionId,
    sourceTurnId: input.draft.turnId,
    focusPrompt: raw || fp,
  };
}

const KNOWN_MERGE_DOMAINS: ReadonlySet<string> = new Set([
  'project',
  'atlas',
  'chapters',
  'writing_rules',
  'settings',
  'setting_md',
  'research',
  'story_memory',
  'creative_brief',
  'outline',
  'episode_outlines',
  'scene_graph',
  'asset_cards',
  'relationship_graph',
  'promise_registry',
  'story_decisions',
  'other',
]);

const DOMAIN_KEY_ALIASES: Readonly<Record<string, string>> = {
  outline_v2: 'outline',
  arc_ledger: 'outline',
  arc_registry: 'outline',
  novel: 'chapters',
};

export function localizeMergeDomain(
  rawDomain: string,
  t: (key: string, vars?: TranslateVars) => string,
): string {
  const normalized = rawDomain.trim().toLowerCase();
  const mapped = DOMAIN_KEY_ALIASES[normalized] ?? normalized;
  const key = KNOWN_MERGE_DOMAINS.has(mapped) ? mapped : 'other';
  return t(`deepInquiryPanorama.branchMerge.domain_${key}`);
}
