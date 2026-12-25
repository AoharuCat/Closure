import { useState } from 'react';
import type {
  ImageStudioView,
  MediaUseTarget,
} from '@closure/shared-contracts/contracts/image-studio';
import { imageOperationRefineSchema } from '@closure/shared-contracts/contracts/image-operation';
import type {
  ImageOperationCandidate,
  ImageOperationPreparation,
  ImageOperationRefine,
} from '@closure/shared-contracts/contracts/image-operation';
import { MODEL_CAPS } from '@closure/novelai-core/params';
import type { CommandSession } from '@closure/novelai-core/commands';
import {
  Button,
  Checkbox,
  Field,
  Input,
  Select,
  Textarea,
} from '../../../../shared/components/fluent';
import { Collapsible } from '../../../../shared/components/Collapsible';
import { InlineNotice } from '../../../../shared/components/feedback';

export type ManagedReferenceEdit =
  | { kind: 'base'; assetId: string | null; strength: number; noise: number }
  | { kind: 'vibe' | 'precise'; assetId: string }
  | { kind: 'remove'; referenceId: string };
export type RefineDraft = Pick<ImageOperationRefine, 'instruction' | 'keep' | 'inpaint'>;
type Shared = {
  studio: ImageStudioView;
  disabled: boolean;
  t: (key: string) => string;
  styles: Record<'stack' | 'row' | 'field' | 'control' | 'muted', string>;
};
const ready = (media: ImageStudioView['media'][number]) =>
  ['indexed', 'bound', 'notified'].includes(media.stage);

/** Manual imports use the same Main-issued targets and bind path as generated media. */
export function StudioManualUse(props: {
  studio: ImageStudioView;
  assetId: string;
  disabled: boolean;
  bind: (target: MediaUseTarget) => Promise<void>;
  t: (key: string) => string;
}) {
  const [choice, setChoice] = useState('');
  const targets =
    props.studio.usageTargets?.filter((entry) => entry.target.kind !== 'project-cover') ?? [];
  const selected = targets.find((entry) => JSON.stringify(entry.target) === choice);
  const adopted =
    selected &&
    props.studio.uses.some(
      (use) =>
        use.assetId === props.assetId &&
        use.target.kind === selected.target.kind &&
        use.target.subjectId === selected.target.subjectId &&
        use.target.slot === selected.target.slot,
    );
  return (
    <div>
      <Field label={props.t('imageStudio.operation.usageTarget')}>
        <Select
          value={choice}
          disabled={props.disabled || !targets.length}
          onChange={(event) => setChoice(event.target.value)}
        >
          <option value="">{props.t('imageStudio.operation.chooseUsageTarget')}</option>
          {targets.map((entry) => (
            <option key={JSON.stringify(entry.target)} value={JSON.stringify(entry.target)}>
              {entry.label} · {props.t(`imageStudio.operation.usageKind.${entry.target.kind}`)}
            </option>
          ))}
        </Select>
      </Field>
      <Button
        disabled={props.disabled || !selected || adopted}
        onClick={() => {
          if (selected) void props.bind(selected.target);
        }}
      >
        {props.t(adopted ? 'imageStudio.operation.targetUsed' : 'imageStudio.operation.useTarget')}
      </Button>
    </div>
  );
}

/** Saved upstream recipes, with locators from Main's existing managed gallery. */
export function StudioManagedReferences(
  props: Shared & {
    preparation: ImageOperationPreparation | null;
    save: (edit: ManagedReferenceEdit) => Promise<void>;
  },
) {
  const { studio, styles, t } = props;
  const [assetId, setAssetId] = useState('');
  const session = studio.workbench as CommandSession;
  const tab = session.tabs.find((entry) => entry.id === session.activeTabId);
  const refs = tab?.project?.references;
  const recipe = JSON.stringify([
    tab?.id,
    tab?.versionId,
    refs?.base?.id,
    refs?.base?.strength,
    refs?.base?.noise,
  ]);
  const [baseDraft, setBaseDraft] = useState<{
    recipe: string;
    strength: string;
    noise: string;
  } | null>(null);
  const draft =
    baseDraft?.recipe === recipe
      ? baseDraft
      : {
          recipe,
          strength: String(refs?.base?.strength ?? 0.7),
          noise: String(refs?.base?.noise ?? 0),
        };
  const { strength, noise } = draft;
  const draftReferences = Boolean(
    tab?.project?.params && MODEL_CAPS[tab.project.params.model]?.references,
  );

  const caps = props.preparation?.capabilities.managedReferences;
  const asset = studio.media.find((entry) => entry.assetId === assetId && ready(entry));
  const disabled = props.disabled || !tab?.project;
  const validBase =
    [strength, noise].every((value) => value.trim() !== '' && Number.isFinite(Number(value))) &&
    Number(strength) >= 0.01 &&
    Number(strength) <= 0.99 &&
    Number(noise) >= 0 &&
    Number(noise) <= 0.99;
  return (
    <Collapsible
      className="closure-disclosure"
      headerClassName="closure-disclosure__trigger"
      bodyClassName="closure-disclosure__body"
      chevron="start"
      chevronIcons={{ closed: 'chevron_right', open: 'expand_more' }}
      header={t('imageStudio.managed.references')}
    >
      <div className={styles.stack}>
        <p className={styles.muted}>{t('imageStudio.managed.savedRecipeHint')}</p>
        {!caps && (
          <InlineNotice intent="neutral" compact animated={false} role="status">
            {t('imageStudio.managed.prepareFirst')}
          </InlineNotice>
        )}
        {!tab?.project && (
          <InlineNotice intent="neutral" compact animated={false} role="status">
            {t('imageStudio.selectWork')}
          </InlineNotice>
        )}
        <Field label={t('imageStudio.managed.referenceImage')}>
          <Select
            value={assetId}
            disabled={disabled}
            onChange={(event) => setAssetId(event.target.value)}
          >
            <option value="">{t('imageStudio.managed.chooseImage')}</option>
            {studio.media.filter(ready).map((media) => (
              <option key={media.assetId} value={media.assetId}>
                {media.provenance.sourceName} · {media.width} × {media.height}
              </option>
            ))}
          </Select>
        </Field>
        <div className={styles.row}>
          <Field label={t('imageStudio.managed.baseStrength')}>
            <Input
              type="number"
              min={0.01}
              max={0.99}
              step={0.01}
              value={strength}
              disabled={disabled || !caps?.base}
              onChange={(_, data) => setBaseDraft({ ...draft, strength: data.value })}
            />
          </Field>
          <Field label={t('imageStudio.managed.baseNoise')}>
            <Input
              type="number"
              min={0}
              max={0.99}
              step={0.01}
              value={noise}
              disabled={disabled || !caps?.base}
              onChange={(_, data) => setBaseDraft({ ...draft, noise: data.value })}
            />
          </Field>
        </div>
        <div className={styles.row}>
          <Button
            disabled={disabled || !asset || !caps?.base || !validBase}
            onClick={() => {
              if (asset)
                void props.save({
                  kind: 'base',
                  assetId: asset.assetId,
                  strength: Number(strength),
                  noise: Number(noise),
                });
            }}
          >
            {t('imageStudio.managed.saveBase')}
          </Button>
          <Button
            disabled={
              disabled ||
              !asset ||
              !caps?.vibe ||
              !draftReferences ||
              Boolean(refs?.precise.length) ||
              (refs?.vibes.length ?? 0) >= 16
            }
            onClick={() => {
              if (asset) void props.save({ kind: 'vibe', assetId: asset.assetId });
            }}
          >
            {t('imageStudio.managed.saveVibe')}
          </Button>
          <Button
            disabled={
              disabled ||
              !asset ||
              !caps?.precise ||
              !draftReferences ||
              Boolean(refs?.vibes.length) ||
              (refs?.precise.length ?? 0) >= 16
            }
            onClick={() => {
              if (asset) void props.save({ kind: 'precise', assetId: asset.assetId });
            }}
          >
            {t('imageStudio.managed.savePrecise')}
          </Button>
        </div>
        {caps && (caps.vibe || caps.precise) && !draftReferences && (
          <InlineNotice intent="neutral" compact animated={false} role="status">
            {t('imageStudio.managed.draftReferenceRestriction')}
          </InlineNotice>
        )}
        {refs?.base && (
          <div>
            {refs.base.name}{' '}
            <Button
              disabled={disabled}
              onClick={() =>
                void props.save({
                  kind: 'base',
                  assetId: null,
                  strength: Number(strength),
                  noise: Number(noise),
                })
              }
            >
              {t('imageStudio.managed.removeBase')}
            </Button>
          </div>
        )}
        {[...(refs?.vibes ?? []), ...(refs?.precise ?? [])].map((reference) => (
          <div key={reference.id}>
            {reference.name}{' '}
            <Button
              disabled={disabled}
              onClick={() => void props.save({ kind: 'remove', referenceId: reference.id })}
            >
              {t('imageStudio.managed.removeReference')}
            </Button>
          </div>
        ))}
      </div>
    </Collapsible>
  );
}

/** The selected native parent is fixed. Main requalifies this proposed mask and rectangle. */
export function StudioManagedRefine(
  props: Shared & {
    selected: ImageOperationCandidate;
    canRefine: boolean;
    canInpaint: boolean;
    submitDisabled: boolean;
    refine: (input: RefineDraft) => void;
  },
) {
  const { studio, styles, t } = props;
  const [keep, setKeep] = useState('');
  const [change, setChange] = useState('');
  const [mode, setMode] = useState(props.canInpaint && !props.canRefine ? 'inpaint' : 'whole');
  const parent = studio.media.find(
    (media) =>
      media.assetId === props.selected.assetId &&
      media.version === props.selected.assetVersion &&
      media.sha256 === props.selected.contentHash &&
      ready(media),
  );
  const [maskId, setMaskId] = useState('');
  const [rect, setRect] = useState({
    x: '0',
    y: '0',
    width: String(parent?.width ?? ''),
    height: String(parent?.height ?? ''),
  });
  const [strength, setStrength] = useState('1');
  const [fullSize, setFullSize] = useState(false);
  const [customSize, setCustomSize] = useState(false);
  const [size, setSize] = useState({ width: '1024', height: '1024' });
  const mask = studio.media.find(
    (media) =>
      media.assetId === maskId &&
      ready(media) &&
      media.width === Number(rect.width) &&
      media.height === Number(rect.height),
  );
  const parsed = imageOperationRefineSchema.shape.inpaint.safeParse({
    mask: mask
      ? { assetId: mask.assetId, assetVersion: mask.version, contentHash: mask.sha256 }
      : null,
    rect: {
      x: Number(rect.x),
      y: Number(rect.y),
      width: Number(rect.width),
      height: Number(rect.height),
    },
    strength: Number(strength),
    fullSize,
    ...(customSize ? { size: { width: Number(size.width), height: Number(size.height) } } : {}),
  });
  const rectValid =
    parent &&
    Object.values(rect).every((value) => value.trim() !== '') &&
    Number(rect.x) + Number(rect.width) <= parent.width &&
    Number(rect.y) + Number(rect.height) <= parent.height;
  const inpaintValid =
    parsed.success &&
    rectValid &&
    strength.trim() !== '' &&
    (!customSize ||
      (Object.values(size).every((value) => value.trim() !== '') &&
        Number(size.width) * Number(size.height) <= 1536 * 2048));
  const modeConfigured = mode === 'whole' ? props.canRefine : props.canInpaint;
  const capable = modeConfigured && (mode === 'whole' || inpaintValid);
  return (
    <section className={styles.stack} aria-label={t('imageStudio.operation.refineTitle')}>
      <strong>{t('imageStudio.operation.refineTitle')}</strong>
      <p className={styles.muted}>
        {t('imageStudio.operation.selectionSeparate')} ·{' '}
        {parent?.provenance.sourceName ?? props.selected.candidateId}
      </p>
      <Field label={t('imageStudio.operation.keep')} hint={t('imageStudio.operation.keepHint')}>
        <Textarea
          className={styles.control}
          value={keep}
          maxLength={32000}
          disabled={props.disabled}
          resize="vertical"
          onChange={(_, data) => setKeep(data.value)}
        />
      </Field>
      <Field label={t('imageStudio.operation.change')}>
        <Textarea
          className={styles.control}
          value={change}
          maxLength={8000}
          disabled={props.disabled}
          resize="vertical"
          onChange={(_, data) => setChange(data.value)}
        />
      </Field>
      <Field label={t('imageStudio.managed.editMode')}>
        <Select
          value={mode}
          disabled={props.disabled}
          onChange={(event) => setMode(event.target.value)}
        >
          <option value="whole" disabled={!props.canRefine}>
            {t('imageStudio.managed.wholeImage')}
          </option>
          <option value="inpaint" disabled={!props.canInpaint}>
            {t('imageStudio.managed.inpaint')}
          </option>
        </Select>
      </Field>
      {!modeConfigured && (
        <InlineNotice intent="neutral" compact animated={false} role="status">
          {t('imageStudio.operation.referenceUnverified')}
        </InlineNotice>
      )}
      {modeConfigured && (
        <p className={styles.muted}>{t('imageStudio.managed.configuredRemoteUnknown')}</p>
      )}
      {mode === 'inpaint' && (
        <div className={styles.stack}>
          <p className={styles.muted}>{t('imageStudio.managed.maskHint')}</p>
          <Field label={t('imageStudio.managed.mask')}>
            <Select
              value={maskId}
              disabled={props.disabled || !props.canInpaint}
              onChange={(event) => setMaskId(event.target.value)}
            >
              <option value="">{t('imageStudio.managed.chooseImage')}</option>
              {studio.media
                .filter(
                  (media) =>
                    ready(media) &&
                    media.width === Number(rect.width) &&
                    media.height === Number(rect.height),
                )
                .map((media) => (
                  <option key={media.assetId} value={media.assetId}>
                    {media.provenance.sourceName} · {media.width} × {media.height}
                  </option>
                ))}
            </Select>
          </Field>
          <div className={styles.row}>
            {(['x', 'y', 'width', 'height'] as const).map((key) => (
              <Field key={key} label={t(`imageStudio.managed.rect.${key}`)}>
                <Input
                  type="number"
                  min={key === 'x' || key === 'y' ? 0 : 64}
                  step={1}
                  value={rect[key]}
                  disabled={props.disabled}
                  onChange={(_, data) => setRect((value) => ({ ...value, [key]: data.value }))}
                />
              </Field>
            ))}
          </div>
          <Field label={t('imageStudio.managed.inpaintStrength')}>
            <Input
              type="number"
              min={0.01}
              max={1}
              step={0.01}
              value={strength}
              disabled={props.disabled}
              onChange={(_, data) => setStrength(data.value)}
            />
          </Field>
          <Checkbox
            label={t('imageStudio.managed.fullSize')}
            checked={fullSize}
            disabled={props.disabled || customSize}
            onChange={(_, data) => setFullSize(data.checked === true)}
          />
          <Checkbox
            label={t('imageStudio.managed.customSize')}
            checked={customSize}
            disabled={props.disabled}
            onChange={(_, data) => {
              setCustomSize(data.checked === true);
              setFullSize(false);
            }}
          />
          {customSize && (
            <div className={styles.row}>
              {(['width', 'height'] as const).map((key) => (
                <Field key={key} label={t(`imageStudio.managed.size.${key}`)}>
                  <Input
                    type="number"
                    min={64}
                    max={2048}
                    step={64}
                    value={size[key]}
                    disabled={props.disabled}
                    onChange={(_, data) => setSize((value) => ({ ...value, [key]: data.value }))}
                  />
                </Field>
              ))}
            </div>
          )}
          {!inpaintValid && (
            <InlineNotice intent="neutral" compact animated={false} role="status">
              {t('imageStudio.managed.invalidMask')}
            </InlineNotice>
          )}
        </div>
      )}
      <Button
        appearance="primary"
        disabled={
          props.disabled ||
          props.submitDisabled ||
          !capable ||
          !parent ||
          !change.trim() ||
          keep
            .split('\n')
            .filter((line) => line.trim())
            .some((line) => line.trim().length > 1000) ||
          keep.split('\n').filter((line) => line.trim()).length > 32
        }
        onClick={() =>
          props.refine({
            instruction: change.trim(),
            keep: keep
              .split('\n')
              .map((line) => line.trim())
              .filter(Boolean),
            ...(mode === 'inpaint' && parsed.success ? { inpaint: parsed.data } : {}),
          })
        }
      >
        {t('imageStudio.operation.refine')}
      </Button>
    </section>
  );
}
