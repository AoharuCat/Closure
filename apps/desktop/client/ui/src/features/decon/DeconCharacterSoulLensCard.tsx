import { memo, useMemo } from 'react';
import { Button, FluentIcon } from '../../shared/components/fluent';
import { Collapsible } from '../../shared/components/Collapsible';
import { useToastStore } from '../../shared/store/toastStore';
import { isDeconCanonPayloadLike } from './deconView';

export interface DeconCharacterSoulLensCardProps {
  payload: Record<string, unknown>;
  knownNames: readonly string[];
  t: (key: string, vars?: Record<string, string | number>) => string;
}

const SOUL_LENS_FIELDS: ReadonlyArray<readonly [string, string]> = [
  ['coreTrauma', 'decon.characterLens.coreTrauma'],
  ['pillars', 'decon.characterLens.pillars'],
  ['voiceAnchors', 'decon.characterLens.voiceAnchors'],
  ['antiVoice', 'decon.characterLens.antiVoice'],
  ['neverDo', 'decon.characterLens.neverDo'],
  ['arc', 'decon.characterLens.arc'],
];

function nonEmptyText(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function escapeRegExp(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function anonymizeLensText(
  text: string,
  knownNames: readonly string[],
  placeholder: string,
): string {
  const uniqueNames = [...new Set(knownNames.map((n) => n.trim()).filter((n) => n.length >= 2))];
  if (uniqueNames.length === 0) return text;
  uniqueNames.sort((a, b) => b.length - a.length);
  const pattern = uniqueNames.map(escapeRegExp).join('|');
  try {
    return text.replace(new RegExp(pattern, 'gi'), placeholder);
  } catch {
    return text;
  }
}

export const DeconCharacterSoulLensCard = memo(function DeconCharacterSoulLensCard({
  payload,
  knownNames,
  t,
}: DeconCharacterSoulLensCardProps) {
  const showToast = useToastStore((s) => s.showToast);

  const items = useMemo(() => {
    const portrait = isDeconCanonPayloadLike(payload.portrait) ? payload.portrait : payload;
    const rows: Array<{ key: string; labelKey: string; value: string }> = [];
    for (const [key, labelKey] of SOUL_LENS_FIELDS) {
      const value = nonEmptyText(portrait[key]);
      if (value !== null) rows.push({ key, labelKey, value });
    }
    return rows;
  }, [payload]);

  if (items.length === 0) return null;

  const handleCopy = async () => {
    const placeholder = t('decon.characterLens.rolePlaceholder');
    const lines = items.map(
      (item) => `${t(item.labelKey)}: ${anonymizeLensText(item.value, knownNames, placeholder)}`,
    );
    try {
      await navigator.clipboard.writeText(lines.join('\n'));
      showToast(t('decon.characterLens.copied'), 'success');
    } catch {
      showToast(t('decon.characterLens.copyFailed'), 'error');
    }
  };

  return (
    <Collapsible
      defaultOpen={false}
      className="decon-soul-lens"
      headerClassName="decon-soul-lens-header"
      bodyClassName="decon-soul-lens-body"
      header={<span className="decon-soul-lens-title">{t('decon.characterLens.title')}</span>}
    >
      <div className="decon-soul-lens-list" data-testid="decon-character-soul-lens">
        {items.map((item) => (
          <div key={item.key} className="decon-soul-lens-row">
            <span className="decon-canonfield-label">{t(item.labelKey)}</span>
            <span className="decon-canonfield-value">{item.value}</span>
          </div>
        ))}
        <div className="decon-soul-lens-actions">
          <Button
            type="button"
            size="small"
            appearance="subtle"
            icon={<FluentIcon name="copy" />}
            data-testid="decon-copy-soul-lens"
            onClick={() => {
              void handleCopy();
            }}
          >
            {t('decon.characterLens.copyTechnique')}
          </Button>
        </div>
      </div>
    </Collapsible>
  );
});
