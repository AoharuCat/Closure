import { useMemo, useState } from 'react';
import { Field, Select, SpinButton, Textarea } from '../../shared/components/fluent';
import { Collapsible } from '../../shared/components/Collapsible';
import { FieldError, InlineNotice } from '../../shared/components/feedback';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { TAVERN_REGEX_PLACEMENTS, type TavernRegexPlacement } from './tavernCompatConstants';
import { getTavernRegexPlacementLabel } from './tavernCompatI18n';
import { runRegexTester, type CombinedRegexRow } from './tavernRegexHelpers';

export interface TavernRegexTesterProps {
  rows: readonly CombinedRegexRow[];
  projectPath: string | null;
  enabledRegexSetIds: ReadonlySet<string>;
  regexDisabledOverrides?: Readonly<Record<string, boolean>>;
}

export function TavernRegexTester({
  rows,
  projectPath,
  enabledRegexSetIds,
  regexDisabledOverrides,
}: TavernRegexTesterProps) {
  const locale = useAppStore((s) => s.resolvedLocale ?? 'zh-CN');
  const { t } = useI18n(locale);
  const [testerPlacement, setTesterPlacement] = useState<TavernRegexPlacement>(2);
  const [testerDepth, setTesterDepth] = useState(0);
  const [testerInput, setTesterInput] = useState('');

  const testerResult = useMemo(
    () =>
      runRegexTester(
        rows,
        testerInput,
        testerPlacement,
        testerDepth,
        projectPath,
        enabledRegexSetIds,
        regexDisabledOverrides,
      ),
    [
      enabledRegexSetIds,
      projectPath,
      regexDisabledOverrides,
      rows,
      testerDepth,
      testerInput,
      testerPlacement,
    ],
  );

  return (
    <Collapsible
      defaultOpen={false}
      headerClassName="tavern-collapsible-header"
      bodyClassName="tavern-collapsible-body"
      header={<span>{t('tavernCompat.regex.testerTitle')}</span>}
    >
      <div className="closure-stack" data-testid="tavern-regex-tester">
        <div className="tavern-form-grid-2">
          <Field label={t('tavernCompat.regex.testerPlacementLabel')}>
            <Select
              size="small"
              value={String(testerPlacement)}
              onChange={(_, data) => setTesterPlacement(Number(data.value) as TavernRegexPlacement)}
            >
              {TAVERN_REGEX_PLACEMENTS.map((p) => (
                <option key={p} value={String(p)}>
                  {getTavernRegexPlacementLabel(t, p)}
                </option>
              ))}
            </Select>
          </Field>
          <Field label={t('tavernCompat.regex.testerDepthLabel')}>
            <SpinButton
              min={0}
              max={999}
              value={testerDepth}
              onChange={(_, d) => {
                const n = typeof d.value === 'number' ? d.value : Number(d.displayValue);
                if (Number.isFinite(n)) setTesterDepth(Math.max(0, Math.round(n)));
              }}
            />
          </Field>
        </div>
        <Field label={t('tavernCompat.regex.testerInputLabel')}>
          <Textarea
            disableTypingReveal
            resize="vertical"
            rows={3}
            className="tavern-mono-textarea"
            placeholder={t('tavernCompat.regex.testerInputPlaceholder')}
            value={testerInput}
            onChange={(_, data) => setTesterInput(data.value)}
            data-testid="tavern-regex-tester-input"
          />
        </Field>
        {testerResult.truncated ? (
          <InlineNotice intent="warning" compact animated={false}>
            {t('tavernCompat.regex.testerTruncatedNotice')}
          </InlineNotice>
        ) : null}
        <FieldError data-testid="tavern-regex-tester-error">
          {testerResult.error
            ? t('tavernCompat.regex.testerSyntaxError', { error: testerResult.error })
            : null}
        </FieldError>
        <div className="closure-stack--tight">
          <div className="closure-row--between">
            <span className="closure-muted">{t('tavernCompat.regex.testerOutputLabel')}</span>
            <span className="closure-muted">
              {testerResult.matchedNames.length > 0
                ? t('tavernCompat.regex.testerMatchedCount', {
                    count: testerResult.matchedNames.length,
                  })
                : t('tavernCompat.regex.testerNoMatches')}
            </span>
          </div>
          <div className="tavern-regex-tester-output" data-testid="tavern-regex-tester-output">
            {testerResult.output}
          </div>
          {testerResult.matchedNames.length > 0 ? (
            <div className="closure-row--wrap">
              {testerResult.matchedNames.map((name, idx) => (
                <span key={`${name}-${idx}`} className="closure-chip">
                  {name}
                </span>
              ))}
            </div>
          ) : null}
        </div>
      </div>
    </Collapsible>
  );
}
