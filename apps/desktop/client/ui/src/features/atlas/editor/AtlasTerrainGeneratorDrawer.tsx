import { useId, useState } from 'react';
import {
  Button,
  Checkbox,
  Field,
  FluentIcon,
  Input,
  Select,
  Tooltip,
} from '../../../shared/components/fluent';
import { CollapseMotion, SlideIn, useReducedMotion } from '../../../shared/components/motion';
import type { SpatialObject } from '@closure/shared-contracts/atlas';
import { GEOGRAPHY_GENERATOR_VERSION } from '@closure/shared-contracts/atlas';
import type { AtlasMessages } from '../messages';
import type { AtlasTranslateFn } from './atlasEditorTypes';
import type { useAtlasTerrainGeneration } from './useAtlasTerrainGeneration';

export interface AtlasTerrainGeneratorDrawerProps {
  terrainGen: ReturnType<typeof useAtlasTerrainGeneration>;
  blocked: boolean;
  hasCandidate: boolean;
  hasGeneratePort: boolean;
  hasUnsubmittedGeometry: boolean;
  selectedObject: SpatialObject | undefined;
  m: AtlasMessages;
  t: AtlasTranslateFn;
}

export function AtlasTerrainGeneratorDrawer({
  terrainGen,
  blocked,
  hasCandidate,
  hasGeneratePort,
  hasUnsubmittedGeometry,
  selectedObject,
  m,
  t,
}: AtlasTerrainGeneratorDrawerProps) {
  const {
    genPopoverOpen,
    setGenPopoverOpen,
    genParamsOpen,
    setGenParamsOpen,
    generationCompatible,
    activeGenrePreset,
    template,
    setTemplate,
    seed,
    setSeed,
    generationInput,
    setGenerationInput,
    localGeneration,
    setLocalGeneration,
    constraints,
    setConstraints,
    constraintKind,
    setConstraintKind,
    constraintStrength,
    setConstraintStrength,
    constraintInput,
    setConstraintInput,
    includeConstraintSources,
    setIncludeConstraintSources,
    settlements,
    addConstraint: onAddConstraint,
    requestGeneration,
  } = terrainGen;
  const onRequestRebuild = () => void requestGeneration(true);
  const paramsBodyId = useId();
  const reduced = useReducedMotion();
  const [settledClosed, setSettledClosed] = useState(!genPopoverOpen);
  if (genPopoverOpen && settledClosed) {
    setSettledClosed(false);
  }
  const collapsed = !genPopoverOpen && (reduced || settledClosed);
  const closing = !genPopoverOpen && !collapsed;

  const renderField = (
    label: string,
    value: string,
    onChange: (value: string) => void,
    disabled = blocked,
    type: 'text' | 'number' = 'text',
  ) => (
    <Field label={label}>
      <Input
        type={type}
        value={value}
        onChange={(_, data) => onChange(data.value)}
        disabled={disabled}
      />
    </Field>
  );

  return (
    <SlideIn
      visible={genPopoverOpen}
      appear={false}
      unmountOnExit={false}
      from="up"
      distance={12}
      onMotionFinish={(_, data) => {
        if (data.direction === 'exit') setSettledClosed(true);
      }}
      onMotionCancel={(_, data) => {
        if (data.direction === 'exit') setSettledClosed(true);
      }}
    >
      <div
        className={`atlas-gen-drawer ${collapsed ? 'atlas-drawer-body--collapsed' : ''}`}
        data-closing={closing ? 'true' : undefined}
        onFocusCapture={() => {
          if (!genPopoverOpen) setGenPopoverOpen(true);
        }}
      >
        <fieldset className="atlas-section-card" disabled={blocked || hasCandidate}>
          <legend>{m.generation.title}</legend>
          <div className="atlas-card-header-row">
            <p>{m.generation.help}</p>
            <Tooltip label={t('common.close')}>
              <Button
                size="small"
                appearance="subtle"
                icon={<FluentIcon name="close" />}
                aria-label={t('common.close')}
                title={t('common.close')}
                onClick={() => setGenPopoverOpen(false)}
              />
            </Tooltip>
          </div>
          {!generationCompatible && <p>{m.generation.targetUnavailable}</p>}
          {activeGenrePreset && (
            <div className="atlas-active-genre-banner" data-testid="atlas-active-genre-preset">
              <strong>
                {t('atlas.genrePreset.activeSummary', { name: activeGenrePreset.name })}
              </strong>
              <span className="atlas-active-genre-banner__meta">
                {t('atlas.genrePreset.activeTiersHint', {
                  tiers: activeGenrePreset.domainTiers.map((tier) => tier.label).join(' → '),
                })}
              </span>
            </div>
          )}
          <div className="atlas-fields">
            <Field label={m.generation.template}>
              <Select
                size="small"
                value={template ?? ''}
                onChange={(_, data) =>
                  setTemplate(
                    (['fantasy', 'modern', 'game'] as const).find((value) => value === data.value),
                  )
                }
              >
                <option value="">{m.generation.chooseTemplate}</option>
                {(['fantasy', 'modern', 'game'] as const).map((value) => (
                  <option key={value} value={value}>
                    {m.generation.templates[value]}
                  </option>
                ))}
              </Select>
            </Field>
            {renderField(m.seed, seed, setSeed)}
          </div>
          <div className="atlas-actions">
            {selectedObject?.geometry?.type === 'terrain' && (
              <Button
                size="small"
                disabled={blocked || !hasGeneratePort || hasUnsubmittedGeometry || hasCandidate}
                onClick={onRequestRebuild}
              >
                {m.rebuild}
              </Button>
            )}
            <Button
              size="small"
              appearance="subtle"
              className="atlas-drawer-toggle atlas-drawer-toggle--compact"
              aria-expanded={genParamsOpen}
              aria-controls={paramsBodyId}
              icon={
                <FluentIcon
                  name="chevronRight"
                  className={`atlas-collapse-chevron-right${genParamsOpen ? ' is-open' : ''}`}
                />
              }
              onClick={() => setGenParamsOpen((old) => !old)}
            >
              {`${m.generation.constraints} (8–96)`}
            </Button>
          </div>
          <CollapseMotion visible={genParamsOpen} unmountOnExit={false}>
            <div id={paramsBodyId} className="atlas-collapse-motion">
              <div
                className={`atlas-drawer-body ${!genParamsOpen ? 'atlas-drawer-body--collapsed' : ''}`}
                onFocusCapture={() => {
                  if (!genParamsOpen) setGenParamsOpen(true);
                }}
              >
                <Field label={m.generation.version}>
                  <Select size="small" disabled value={GEOGRAPHY_GENERATOR_VERSION}>
                    <option value={GEOGRAPHY_GENERATOR_VERSION}>
                      {GEOGRAPHY_GENERATOR_VERSION}
                    </option>
                  </Select>
                </Field>
                <div className="atlas-fields">
                  {(
                    [
                      'width',
                      'height',
                      'cellSize',
                      'originX',
                      'originY',
                      'waterLevel',
                      'settlementCount',
                      'riverCount',
                      'regionCount',
                      'idPrefix',
                    ] as const
                  ).map((key) => (
                    <div key={key}>
                      {renderField(
                        m.generation[key],
                        generationInput[key],
                        (value) => setGenerationInput((old) => ({ ...old, [key]: value })),
                        blocked,
                        key === 'idPrefix' ? 'text' : 'number',
                      )}
                    </div>
                  ))}
                </div>
                <Checkbox
                  label={m.generation.local}
                  checked={localGeneration}
                  onChange={(_, data) => setLocalGeneration(data.checked === true)}
                />
                {localGeneration && (
                  <div className="atlas-fields">
                    {(['minX', 'minY', 'maxX', 'maxY'] as const).map((key) => (
                      <div key={key}>
                        {renderField(
                          m.generation[key],
                          generationInput[key],
                          (value) => setGenerationInput((old) => ({ ...old, [key]: value })),
                          blocked,
                          'number',
                        )}
                      </div>
                    ))}
                  </div>
                )}
                <h3>{m.generation.constraints}</h3>
                <div className="atlas-fields">
                  <Field label={m.generation.constraintKind}>
                    <Select
                      size="small"
                      value={constraintKind}
                      onChange={(_, data) => {
                        const kind = (
                          ['height', 'settlement', 'forbidden', 'road', 'unknown'] as const
                        ).find((value) => value === data.value);
                        if (kind) setConstraintKind(kind);
                      }}
                    >
                      {(['height', 'settlement', 'forbidden', 'road', 'unknown'] as const).map(
                        (key) => (
                          <option key={key} value={key}>
                            {m.generation.kinds[key]}
                          </option>
                        ),
                      )}
                    </Select>
                  </Field>
                  <Field label={m.generation.strength}>
                    <Select
                      size="small"
                      value={constraintStrength}
                      onChange={(_, data) =>
                        setConstraintStrength(data.value === 'hard' ? 'hard' : 'preference')
                      }
                    >
                      <option value="hard">{m.generation.hard}</option>
                      <option value="preference">{m.generation.preference}</option>
                    </Select>
                  </Field>
                </div>
                {constraintKind === 'height' && (
                  <div className="atlas-fields">
                    {(['cellX', 'cellY', 'min', 'max'] as const).map((key) => (
                      <div key={key}>
                        {renderField(
                          m.generation[key],
                          constraintInput[key],
                          (value) => setConstraintInput((old) => ({ ...old, [key]: value })),
                          blocked,
                          'number',
                        )}
                      </div>
                    ))}
                  </div>
                )}
                {constraintKind === 'forbidden' && (
                  <div className="atlas-fields">
                    {(['minX', 'minY', 'maxX', 'maxY'] as const).map((key) => (
                      <div key={key}>
                        {renderField(
                          m.generation[key],
                          constraintInput[key],
                          (value) => setConstraintInput((old) => ({ ...old, [key]: value })),
                          blocked,
                          'number',
                        )}
                      </div>
                    ))}
                  </div>
                )}
                {(constraintKind === 'settlement'
                  ? (['objectId'] as const)
                  : constraintKind === 'road'
                    ? (['fromObjectId', 'toObjectId'] as const)
                    : []
                ).map((key) => (
                  <Field key={key} label={m.generation[key]}>
                    <Select
                      size="small"
                      value={constraintInput[key]}
                      onChange={(_, data) =>
                        setConstraintInput((old) => ({ ...old, [key]: data.value }))
                      }
                    >
                      <option value="">{m.generation.chooseSettlement}</option>
                      {settlements.map((object) => (
                        <option key={object.objectId} value={object.objectId}>
                          {m.generationSavedObjectLabel(object.title, object.objectId)}
                        </option>
                      ))}
                    </Select>
                  </Field>
                ))}
                {constraintKind === 'unknown' &&
                  renderField(m.generation.description, constraintInput.description, (value) =>
                    setConstraintInput((old) => ({ ...old, description: value })),
                  )}
                <Button
                  size="small"
                  icon={<FluentIcon name="add" />}
                  disabled={blocked || constraints.length >= 128}
                  onClick={onAddConstraint}
                >
                  {m.generation.addConstraint}
                </Button>
                <ol>
                  {constraints.map((constraint, index) => (
                    <li key={index}>
                      {m.generationConstraintLabel(constraint)}
                      <Button
                        size="small"
                        onClick={() => setConstraints((old) => old.filter((_, i) => i !== index))}
                      >
                        {m.generation.removeConstraint}
                      </Button>
                    </li>
                  ))}
                </ol>
                <Checkbox
                  label={m.generation.includeSources}
                  checked={includeConstraintSources}
                  onChange={(_, data) => setIncludeConstraintSources(data.checked === true)}
                />
              </div>
            </div>
          </CollapseMotion>
        </fieldset>
      </div>
    </SlideIn>
  );
}
