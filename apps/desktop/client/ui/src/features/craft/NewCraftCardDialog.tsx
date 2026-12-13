/**
 * Wave 10 Batch 10.2 · 手动新建手艺卡弹窗（Fluent v9 Dialog）。
 * 写入统一全局 Craft-KB 用户层（presetHubApi.saveOverlay），自动进入全局检索与指南列表。
 */
import { useState } from 'react';
import {
  CRAFT_TYPE_VOCAB,
  type CraftKbDocSummary,
  type CraftKbRatingScope,
} from '@closure/shared-contracts';
import {
  Button,
  Dialog,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  Field,
  FluentIcon,
  Input,
  Select,
  Textarea,
} from '../../shared/components/fluent';
import { presetHubApi } from '../../shared/api/presetHubApi';
import { useDialogMotion } from '../../shared/components/settings/useDialogMotion';
import { useModalStackRegistration } from '../../shared/store/modalStackStore';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { useToastStore } from '../../shared/store/toastStore';
import { craftDocTypeLabel } from './CraftGuidesView';

export interface NewCraftCardDialogProps {
  open: boolean;
  allowAdult: boolean;
  onClose: () => void;
  onCreated: (doc: CraftKbDocSummary | null, id: string) => void;
}

function buildSafeManualDocId(title: string): string {
  const ascii = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  const stamp = Date.now().toString(36).slice(-6);
  const suffix = Math.random().toString(36).slice(2, 6);
  return ascii ? `custom-${ascii}-${stamp}${suffix}` : `custom-card-${stamp}${suffix}`;
}

function splitNonEmptyLines(raw: string): string[] {
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

export function NewCraftCardDialog({
  open,
  allowAdult,
  onClose,
  onCreated,
}: NewCraftCardDialogProps) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const { t } = useI18n(resolvedLocale);
  const showToast = useToastStore((s) => s.showToast);

  const [title, setTitle] = useState('');
  const [craftType, setCraftType] = useState('qiaoduan');
  const [ratingScope, setRatingScope] = useState<CraftKbRatingScope>('general');
  const [summary, setSummary] = useState('');
  const [tagsRaw, setTagsRaw] = useState('');
  const [condensed, setCondensed] = useState('');
  const [pointsRaw, setPointsRaw] = useState('');
  const [scenariosRaw, setScenariosRaw] = useState('');
  const [counterexamplesRaw, setCounterexamplesRaw] = useState('');
  const [submitting, setSubmitting] = useState(false);

  useModalStackRegistration('new-craft-card-dialog', open, 'dialog', () => {
    if (!submitting) onClose();
  });

  const resetForm = () => {
    setTitle('');
    setCraftType('qiaoduan');
    setRatingScope('general');
    setSummary('');
    setTagsRaw('');
    setCondensed('');
    setPointsRaw('');
    setScenariosRaw('');
    setCounterexamplesRaw('');
  };

  const handleSubmit = async () => {
    const cleanTitle = title.trim();
    const cleanCondensed = condensed.trim();
    if (!cleanTitle || !cleanCondensed || submitting) return;

    setSubmitting(true);
    try {
      const id = buildSafeManualDocId(cleanTitle);
      const tags = tagsRaw
        .split(/[,，、\s]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const points = splitNonEmptyLines(pointsRaw);
      const scenarios = splitNonEmptyLines(scenariosRaw);
      const counterexamples = splitNonEmptyLines(counterexamplesRaw);

      const sections: string[] = [
        `# ${cleanTitle}`,
        '',
        `## ${t('craft.hub.manualCard.sectionClaim')}`,
        cleanCondensed,
      ];
      if (points.length > 0) {
        sections.push(
          '',
          `## ${t('craft.hub.manualCard.sectionPoints')}`,
          ...points.map((p) => `- ${p}`),
        );
      }
      if (scenarios.length > 0) {
        sections.push(
          '',
          `## ${t('craft.hub.manualCard.sectionScenarios')}`,
          ...scenarios.map((s) => `- ${s}`),
        );
      }
      if (counterexamples.length > 0) {
        sections.push(
          '',
          `## ${t('craft.hub.manualCard.sectionCounterexamples')}`,
          ...counterexamples.map((c) => `- ${c}`),
        );
      }

      const effectiveScope: CraftKbRatingScope = allowAdult ? ratingScope : 'general';
      const result = await presetHubApi.saveOverlay({
        id,
        title: cleanTitle,
        craftType,
        ratingScope: effectiveScope,
        summary: summary.trim() || cleanCondensed.slice(0, 140),
        tags,
        markdown: sections.join('\n'),
      });
      if (result.ok) {
        showToast(t('craft.hub.manualCard.createdToast', { title: cleanTitle }), 'success');
        resetForm();
        onCreated(result.doc ?? null, id);
        onClose();
      } else {
        showToast(
          t('craft.hub.manualCard.createFailedToast', { message: result.error ?? '' }),
          'error',
        );
      }
    } finally {
      setSubmitting(false);
    }
  };

  const dialogMotion = useDialogMotion(open);

  return (
    <Dialog
      {...dialogMotion.dialog}
      open={open}
      modalType="modal"
      onOpenChange={(_e, data) => {
        if (!data.open && !submitting) onClose();
      }}
    >
      <DialogSurface
        {...dialogMotion.surface}
        className="craft-new-card-dialog"
        data-craft-new-card-dialog="true"
      >
        <DialogBody>
          <DialogTitle>{t('craft.hub.manualCard.dialogTitle')}</DialogTitle>
          <DialogContent className="craft-new-card-content">
            <div className="materials-form-row">
              <Field label={t('craft.card.title')} required className="craft-flex-field">
                <Input
                  size="small"
                  value={title}
                  placeholder={t('craft.hub.manualCard.titlePlaceholder')}
                  onChange={(_e, data) => setTitle(data.value)}
                  input={{ 'data-craft-new-field': 'title' } as Record<string, string>}
                />
              </Field>
              <Field label={t('craft.hub.guides.fieldType')}>
                <Select
                  className="materials-form-select"
                  value={craftType}
                  onChange={(e) => setCraftType(e.target.value)}
                  data-craft-new-field="craftType"
                >
                  {CRAFT_TYPE_VOCAB.map((entry) => (
                    <option key={entry.value} value={entry.value}>
                      {craftDocTypeLabel(entry.value, t)}
                    </option>
                  ))}
                </Select>
              </Field>
              {allowAdult && (
                <Field label={t('craft.hub.manualCard.ratingScopeLabel')}>
                  <Select
                    className="materials-form-select"
                    value={ratingScope}
                    onChange={(e) => setRatingScope(e.target.value as CraftKbRatingScope)}
                    data-craft-new-field="ratingScope"
                  >
                    <option value="general">{t('craft.hub.manualCard.scopeGeneral')}</option>
                    <option value="adult_only">{t('craft.hub.manualCard.scopeAdult')}</option>
                  </Select>
                </Field>
              )}
            </div>

            <Field label={t('craft.hub.guides.fieldSummary')}>
              <Input
                size="small"
                value={summary}
                placeholder={t('craft.hub.manualCard.summaryPlaceholder')}
                onChange={(_e, data) => setSummary(data.value)}
                input={{ 'data-craft-new-field': 'summary' } as Record<string, string>}
              />
            </Field>

            <Field label={t('craft.card.condensed')} required>
              <Textarea
                resize="vertical"
                rows={3}
                value={condensed}
                placeholder={t('craft.hub.manualCard.condensedPlaceholder')}
                onChange={(_e, data) => setCondensed(data.value)}
                textarea={{ 'data-craft-new-field': 'condensed' } as Record<string, string>}
              />
            </Field>

            <Field label={t('craft.card.points')}>
              <Textarea
                resize="vertical"
                rows={3}
                value={pointsRaw}
                placeholder={t('craft.card.listFieldPlaceholder')}
                onChange={(_e, data) => setPointsRaw(data.value)}
                textarea={{ 'data-craft-new-field': 'points' } as Record<string, string>}
              />
            </Field>

            <div className="materials-form-row">
              <Field label={t('craft.card.scenarios')} className="craft-flex-field">
                <Textarea
                  resize="vertical"
                  rows={2}
                  value={scenariosRaw}
                  placeholder={t('craft.card.listFieldPlaceholder')}
                  onChange={(_e, data) => setScenariosRaw(data.value)}
                  textarea={{ 'data-craft-new-field': 'scenarios' } as Record<string, string>}
                />
              </Field>
              <Field label={t('craft.card.counterexamples')} className="craft-flex-field">
                <Textarea
                  resize="vertical"
                  rows={2}
                  value={counterexamplesRaw}
                  placeholder={t('craft.card.listFieldPlaceholder')}
                  onChange={(_e, data) => setCounterexamplesRaw(data.value)}
                  textarea={{ 'data-craft-new-field': 'counterexamples' } as Record<string, string>}
                />
              </Field>
            </div>

            <Field label={t('craft.card.tags')}>
              <Input
                size="small"
                value={tagsRaw}
                placeholder={t('craft.hub.manualCard.tagsPlaceholder')}
                onChange={(_e, data) => setTagsRaw(data.value)}
                input={{ 'data-craft-new-field': 'tags' } as Record<string, string>}
              />
            </Field>
          </DialogContent>
          <DialogActions>
            <Button type="button" appearance="secondary" disabled={submitting} onClick={onClose}>
              {t('craft.hub.manualCard.cancel')}
            </Button>
            <Button
              type="button"
              appearance="primary"
              icon={<FluentIcon name="save" />}
              disabled={submitting || !title.trim() || !condensed.trim()}
              onClick={() => {
                void handleSubmit();
              }}
              data-craft-new-action="submit"
            >
              {submitting ? t('craft.hub.manualCard.saving') : t('craft.hub.manualCard.submit')}
            </Button>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}
