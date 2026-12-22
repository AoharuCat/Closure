import { useEffect, useId, useMemo, useState } from 'react';
import {
  collectAllStoryUnits,
  inferPlotLineFamily,
  outlineV2Schema,
  type LineWeavingMode,
  type PlotLineFamily,
  type SceneGraph,
  type SceneLine,
} from '@closure/shared-contracts';
import {
  Button,
  Checkbox,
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
  controlSize,
} from '../../shared/components/fluent';
import { useDialogMotion } from '../../shared/components/settings/useDialogMotion';
import { useRetainedOpenValue } from '../../shared/hooks/useDialogExitLifecycle';
import { useModalStackRegistration } from '../../shared/store/modalStackStore';
import { useAppStore } from '../../shared/store/appStore';
import { useI18n } from '../../shared/i18n/useI18n';
import {
  FIVE_FAMILY_META,
  FIVE_FAMILY_ORDER,
  LINE_FUNCTIONS_BY_FAMILY,
  normalizeSupplyTargetIds,
} from './fiveFamilyModel';
import { useSceneGraphEdit } from './useSceneGraphEdit';

type LineFamilyEditDialogProps = {
  line: SceneLine | null;
  sceneGraph: SceneGraph | undefined;
  open: boolean;
  onOpenChange: (open: boolean) => void;
};

const WEAVING_MODES: readonly LineWeavingMode[] = ['interleaved', 'progressive', 'fused'] as const;

export function LineFamilyEditDialog({
  line,
  sceneGraph,
  open,
  onOpenChange,
}: LineFamilyEditDialogProps) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const rawOutline = useAppStore((s) => s.creativeFields.outline);
  const { t } = useI18n(resolvedLocale);
  const { applyActions } = useSceneGraphEdit();
  const titleId = useId();
  const retained = useRetainedOpenValue(open ? line : null);
  const visibleLine = retained.value;
  const motion = useDialogMotion(retained.open);

  const [family, setFamily] = useState<PlotLineFamily | ''>('');
  const [lineFunction, setLineFunction] = useState<string>('');
  const [weavingMode, setWeavingMode] = useState<LineWeavingMode | ''>('');
  const [cadenceText, setCadenceText] = useState<string>('');
  const [freeformOverride, setFreeformOverride] = useState(false);
  const [supplyTargets, setSupplyTargets] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);

  useModalStackRegistration('line-family-edit-dialog', retained.open, 'dialog', () => {
    if (!saving) onOpenChange(false);
  });

  useEffect(() => {
    if (!open || !line) return;
    const inferred = inferPlotLineFamily(line);
    setFamily(line.line_family ?? inferred ?? '');
    setLineFunction(line.line_function ?? '');
    setWeavingMode(line.weaving_mode ?? '');
    setCadenceText(line.cadence_chapters !== undefined ? String(line.cadence_chapters) : '');
    setFreeformOverride(Boolean(line.freeform_override));
    setSupplyTargets(normalizeSupplyTargetIds(line.supplies_prerequisite_for));
  }, [open, line]);

  const storyUnits = useMemo(() => {
    const parsed = outlineV2Schema.safeParse(rawOutline);
    return parsed.success ? collectAllStoryUnits(parsed.data) : [];
  }, [rawOutline]);

  const availableFunctions = useMemo(() => {
    if (family) return LINE_FUNCTIONS_BY_FAMILY[family];
    return FIVE_FAMILY_ORDER.flatMap((fam) => LINE_FUNCTIONS_BY_FAMILY[fam]);
  }, [family]);

  const selectedFunctionGloss = useMemo(
    () => availableFunctions.find((f) => f.value === lineFunction)?.gloss,
    [availableFunctions, lineFunction],
  );

  const otherLines = useMemo(
    () => (sceneGraph?.lines ?? []).filter((l) => l.id !== visibleLine?.id),
    [sceneGraph?.lines, visibleLine?.id],
  );

  const keyScenes = useMemo(
    () =>
      (sceneGraph?.nodes ?? [])
        .filter((n) => !visibleLine || !n.lineTags.includes(visibleLine.id) || n.role !== 'normal')
        .slice(0, 12),
    [sceneGraph?.nodes, visibleLine],
  );

  const toggleSupplyTarget = (targetId: string, checked: boolean) => {
    setSupplyTargets((prev) => {
      if (checked) return prev.includes(targetId) ? prev : [...prev, targetId];
      return prev.filter((id) => id !== targetId);
    });
  };

  const handleSave = async () => {
    if (!line || saving) return;
    setSaving(true);
    try {
      const parsedCadence = cadenceText.trim()
        ? Number.parseInt(cadenceText.trim(), 10)
        : undefined;
      const validCadence =
        parsedCadence !== undefined && Number.isInteger(parsedCadence) && parsedCadence > 0
          ? parsedCadence
          : undefined;

      const patch: Partial<SceneLine> & { id: string } = {
        id: line.id,
        line_family: family || undefined,
        line_function: lineFunction || undefined,
        weaving_mode: weavingMode || undefined,
        cadence_chapters: validCadence,
        freeform_override: freeformOverride || undefined,
        supplies_prerequisite_for: supplyTargets.length > 0 ? supplyTargets : undefined,
      };
      await applyActions([{ op: 'update_line', line: patch }]);
      onOpenChange(false);
    } finally {
      setSaving(false);
    }
  };

  if (!retained.mounted || !visibleLine) return null;

  return (
    <Dialog
      open={retained.open}
      onOpenChange={(_, data) => {
        if (!saving) onOpenChange(data.open);
      }}
      {...motion.dialog}
    >
      <DialogSurface
        aria-labelledby={titleId}
        className="closure-global-dialog structure-line-family-dialog"
        data-dialog="line-family-edit"
        {...motion.surface}
      >
        <DialogBody>
          <DialogTitle id={titleId}>
            {t('structure.lineFamilyDialog.title', { name: visibleLine.name })}
          </DialogTitle>
          <DialogContent className="structure-line-family-dialog__content">
            <p className="structure-line-family-dialog__intro">
              {t('structure.lineFamilyDialog.intro')}
            </p>

            <div className="structure-line-family-dialog__row">
              <Field label={t('structure.lineFamilyDialog.familyLabel')}>
                <Select
                  size="small"
                  data-field="line-family"
                  value={family}
                  onChange={(_, data) => {
                    const nextFam = (data.value || '') as PlotLineFamily | '';
                    setFamily(nextFam);
                    if (nextFam && lineFunction) {
                      const fnFam = inferPlotLineFamily({ line_function: lineFunction });
                      if (fnFam && fnFam !== nextFam) setLineFunction('');
                    }
                  }}
                >
                  <option value="">{t('structure.lineFamilyDialog.familyUnset')}</option>
                  {FIVE_FAMILY_ORDER.map((fam) => (
                    <option key={fam} value={fam}>
                      {t(FIVE_FAMILY_META[fam].labelKey)}
                    </option>
                  ))}
                </Select>
              </Field>

              <Field label={t('structure.lineFamilyDialog.subtypeLabel')}>
                <Select
                  size="small"
                  data-field="line-function"
                  value={lineFunction}
                  onChange={(_, data) => {
                    const val = data.value;
                    setLineFunction(val);
                    const inferred = inferPlotLineFamily({ line_function: val });
                    if (inferred) setFamily(inferred);
                  }}
                >
                  <option value="">{t('structure.lineFamilyDialog.subtypeUnset')}</option>
                  {availableFunctions.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.value}
                    </option>
                  ))}
                </Select>
              </Field>
            </div>

            {selectedFunctionGloss && (
              <p className="structure-line-family-dialog__gloss" data-field-gloss="line-function">
                {selectedFunctionGloss}
              </p>
            )}

            <div className="structure-line-family-dialog__row">
              <Field label={t('structure.lineFamilyDialog.weavingLabel')}>
                <Select
                  size="small"
                  data-field="line-weaving-mode"
                  value={weavingMode}
                  onChange={(_, data) => setWeavingMode((data.value || '') as LineWeavingMode | '')}
                >
                  <option value="">{t('structure.lineFamilyDialog.weavingUnset')}</option>
                  {WEAVING_MODES.map((m) => (
                    <option key={m} value={m}>
                      {t(`structure.lineFamilyDialog.weaving.${m}`)}
                    </option>
                  ))}
                </Select>
              </Field>

              <Field label={t('structure.lineFamilyDialog.cadenceLabel')}>
                <Input
                  size="small"
                  type="number"
                  min={1}
                  data-field="line-cadence-chapters"
                  value={cadenceText}
                  placeholder={t('structure.lineFamilyDialog.cadencePlaceholder')}
                  onChange={(_, data) => setCadenceText(data.value)}
                />
              </Field>
            </div>

            <div className="structure-line-family-dialog__supply" data-section="supply-targets">
              <p className="structure-line-family-dialog__supply-title">
                <FluentIcon name="key" width={13} height={13} />{' '}
                {t('structure.lineFamilyDialog.supplyTitle')}
              </p>
              <p className="structure-line-family-dialog__supply-hint">
                {t('structure.lineFamilyDialog.supplyHint')}
              </p>

              {otherLines.length > 0 && (
                <div className="structure-line-family-dialog__target-group">
                  <span className="structure-line-family-dialog__target-heading">
                    {t('structure.lineFamilyDialog.targetLines')}
                  </span>
                  <div className="structure-line-family-dialog__checks">
                    {otherLines.map((targetLine) => (
                      <Checkbox
                        key={targetLine.id}
                        label={targetLine.name}
                        data-supply-target={targetLine.id}
                        checked={supplyTargets.includes(targetLine.id)}
                        onChange={(_, data) =>
                          toggleSupplyTarget(targetLine.id, data.checked === true)
                        }
                      />
                    ))}
                  </div>
                </div>
              )}

              {storyUnits.length > 0 && (
                <div className="structure-line-family-dialog__target-group">
                  <span className="structure-line-family-dialog__target-heading">
                    {t('structure.lineFamilyDialog.targetUnits')}
                  </span>
                  <div className="structure-line-family-dialog__checks">
                    {storyUnits.map((unit) => (
                      <Checkbox
                        key={unit.id}
                        label={unit.title}
                        data-supply-target={unit.id}
                        checked={supplyTargets.includes(unit.id)}
                        onChange={(_, data) => toggleSupplyTarget(unit.id, data.checked === true)}
                      />
                    ))}
                  </div>
                </div>
              )}

              {keyScenes.length > 0 && (
                <div className="structure-line-family-dialog__target-group">
                  <span className="structure-line-family-dialog__target-heading">
                    {t('structure.lineFamilyDialog.targetScenes')}
                  </span>
                  <div className="structure-line-family-dialog__checks">
                    {keyScenes.map((scene) => (
                      <Checkbox
                        key={scene.id}
                        label={scene.title ?? scene.id}
                        data-supply-target={scene.id}
                        checked={supplyTargets.includes(scene.id)}
                        onChange={(_, data) => toggleSupplyTarget(scene.id, data.checked === true)}
                      />
                    ))}
                  </div>
                </div>
              )}
            </div>

            <Checkbox
              label={t('structure.lineFamilyDialog.freeformOverride')}
              data-field="line-freeform-override"
              checked={freeformOverride}
              onChange={(_, data) => setFreeformOverride(data.checked === true)}
            />
          </DialogContent>
          <DialogActions>
            <Button
              size={controlSize.compact}
              appearance="secondary"
              disabled={saving}
              onClick={() => onOpenChange(false)}
            >
              {t('structure.ctx.deleteCancel')}
            </Button>
            <Button
              size={controlSize.compact}
              appearance="primary"
              disabled={saving}
              data-action="save-line-family"
              onClick={() => {
                void handleSave();
              }}
            >
              {t('structure.lineFamilyDialog.save')}
            </Button>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}
