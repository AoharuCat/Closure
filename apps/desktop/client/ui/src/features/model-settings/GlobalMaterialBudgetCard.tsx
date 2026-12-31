import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import type {
  GlobalMaterialRunBudgetResult,
  GlobalMaterialRunBudgetSnapshot,
} from '@closure/shared-contracts';
import { Button, Field, Input } from '../../shared/components/fluent';
import { SettingsCard } from '../../shared/components/settings/SettingsCard';
import {
  readGlobalMaterialBudget,
  updateGlobalMaterialBudget,
} from '../../shared/api/localEmbedding';
import { AlertBanner } from '../../shared/components/feedback';

type Props = {
  t: (key: string, vars?: Record<string, string | number>) => string;
};

type BudgetNotice =
  | { kind: 'saved' }
  | { kind: 'rejected'; error: Extract<GlobalMaterialRunBudgetResult, { ok: false }>['error'] }
  | { kind: 'save-failed'; reason: string };

/** Application-global material rebuild cap. Reading never initializes it; only the first explicit global rebuild does. */
export function GlobalMaterialBudgetCard({ t }: Props) {
  const [snapshot, setSnapshot] = useState<GlobalMaterialRunBudgetSnapshot | null>(null);
  const [reading, setReading] = useState(true);
  const [readError, setReadError] = useState<string | null>(null);
  // null = unedited, so the field shows the actual stored value.
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<BudgetNotice | null>(null);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const readBudget = useCallback(async () => {
    setReading(true);
    setReadError(null);
    setNotice(null);
    try {
      const next = await readGlobalMaterialBudget();
      if (mounted.current) setSnapshot(next);
    } catch (failure) {
      if (mounted.current) {
        setSnapshot(null);
        setReadError(failure instanceof Error ? failure.message : String(failure));
      }
    } finally {
      if (mounted.current) setReading(false);
    }
  }, []);
  useEffect(() => {
    void readBudget();
  }, [readBudget]);
  const text = draft?.trim() ?? '';
  const ceiling =
    /^\d+$/.test(text) && Number.isSafeInteger(Number(text)) && Number(text) > 0
      ? Number(text)
      : null;
  const draftInvalid = draft !== null && ceiling === null;
  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (snapshot?.phase !== 'configured' || ceiling === null || saving || reading) return;
    setSaving(true);
    setNotice(null);
    try {
      const result = await updateGlobalMaterialBudget({
        ceilingTokens: ceiling,
        expectedRevision: snapshot.revision,
      });
      if (!mounted.current) return;
      setSnapshot(result.status);
      if (result.ok) {
        setDraft(null);
        setNotice({ kind: 'saved' });
      } else setNotice({ kind: 'rejected', error: result.error });
    } catch (failure) {
      if (mounted.current)
        setNotice({
          kind: 'save-failed',
          reason: failure instanceof Error ? failure.message : String(failure),
        });
    } finally {
      if (mounted.current) setSaving(false);
    }
  };
  return (
    <SettingsCard
      header={t('embeddingSettings.globalBudget.title')}
      description={t('embeddingSettings.globalBudget.description')}
      layout="stacked"
    >
      {snapshot?.phase === 'unconfigured' ? (
        <AlertBanner intent="info">
{t('embeddingSettings.globalBudget.unconfigured')}
</AlertBanner>
      ) : null}
      {snapshot?.phase === 'invalid' ? (
        <AlertBanner intent="error">
{t('embeddingSettings.globalBudget.invalid')}
</AlertBanner>
      ) : null}
      {snapshot?.phase === 'configured' ? (
        <>
          <p>
            {t('embeddingSettings.globalBudget.current', {
              tokens: snapshot.ceilingTokens ?? t('embeddingSettings.unknown'),
            })}
          </p>
          <form className="embedding-settings-actions" onSubmit={(event) => void save(event)}>
            <Field
              label={t('embeddingSettings.globalBudget.ceiling')}
              validationState={draftInvalid ? 'error' : 'none'}
              validationMessage={
                draftInvalid ? t('embeddingSettings.globalBudget.invalidInput') : undefined
              }
            >
              <Input
                inputMode="numeric"
                value={draft ?? String(snapshot.ceilingTokens ?? '')}
                disabled={saving}
                onChange={(_, data) => setDraft(data.value)}
              />
            </Field>
            <Button
              type="submit"
              appearance="primary"
              disabled={ceiling === null || saving || reading}
            >
              {t(saving ? 'embeddingSettings.saving' : 'embeddingSettings.globalBudget.save')}
            </Button>
          </form>
        </>
      ) : null}
      {notice?.kind === 'saved' ? (
        <AlertBanner intent="success">
{t('embeddingSettings.globalBudget.saved')}
</AlertBanner>
      ) : null}
      {notice?.kind === 'rejected' ? (
        <AlertBanner intent={notice.error === 'budget-changed' ? 'warning' : 'error'}>
{t(`embeddingSettings.globalBudget.rejected.${notice.error}`)}
</AlertBanner>
      ) : null}
      {notice?.kind === 'save-failed' ? (
        <AlertBanner intent="error">
{t('embeddingSettings.globalBudget.saveFailed', { reason: notice.reason })}
</AlertBanner>
      ) : null}
      {readError ? (
        <AlertBanner intent="error">
{t('embeddingSettings.globalBudget.readFailed', { reason: readError })}
</AlertBanner>
      ) : null}
      <div className="embedding-settings-actions">
        <Button onClick={() => void readBudget()} disabled={reading || saving}>
          {t(
            reading
              ? 'embeddingSettings.globalBudget.reading'
              : 'embeddingSettings.globalBudget.refresh',
          )}
        </Button>
      </div>
    </SettingsCard>
  );
}
