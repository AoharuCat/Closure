import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import { Badge, Button, FluentIcon, Input } from '../../shared/components/fluent';
import { SpringCollapse } from '../../shared/components/motion';
import { MAX_TRANSLATION_CUES } from './sceneCraftBlueprintModel';
import type { Translate } from './sceneDetailHelpers';

export interface SceneCraftCuesGroupProps {
  localId: string;
  open: boolean;
  count: number;
  cues: readonly string[];
  cueInput: string;
  isSandboxShowcase: boolean;
  swallowEscape: (e: ReactKeyboardEvent) => void;
  onToggle: () => void;
  onCueInputChange: (next: string) => void;
  onAddCue: () => void;
  onRemoveCue: (idx: number) => void;
  t: Translate;
}

export function SceneCraftCuesGroup({
  localId,
  open,
  count,
  cues,
  cueInput,
  isSandboxShowcase,
  swallowEscape,
  onToggle,
  onCueInputChange,
  onAddCue,
  onRemoveCue,
  t,
}: SceneCraftCuesGroupProps) {
  return (
    <div className="scene-craft-group" data-craft-group="novelTranslationCues">
      <Button
        appearance="subtle"
        size="small"
        className="scene-craft-group__trigger"
        aria-expanded={open}
        aria-controls={`${localId}-cues`}
        data-testid="scene-craft-toggle-cues"
        icon={
          <FluentIcon
            name="chevronDown"
            className={`scene-craft-group__chevron${open ? ' is-open' : ''}`}
          />
        }
        iconPosition="after"
        onClick={onToggle}
      >
        <span className="scene-craft-group__title">
          {t('sceneDetail.craft.translationCuesTitle')}
        </span>
        {count > 0 && (
          <Badge size="small" appearance="tint" color="informative">
            {count}/{MAX_TRANSLATION_CUES}
          </Badge>
        )}
      </Button>
      <SpringCollapse open={open} id={`${localId}-cues`}>
        <div className="scene-craft-group__body">
          {cues.length === 0 ? (
            <p className="scene-detail-pane__empty">
              {t('sceneDetail.craft.translationCuesEmpty')}
            </p>
          ) : (
            <ul className="scene-detail-pane__list" data-testid="scene-craft-cues-list">
              {cues.map((cue, idx) => (
                <li key={`${idx}-${cue}`} className="scene-craft-cue-row">
                  <span className="scene-craft-cue-row__text">{cue}</span>
                  <Button
                    appearance="subtle"
                    size="small"
                    className="scene-craft-cue-row__remove"
                    icon={<FluentIcon name="close" />}
                    disabled={isSandboxShowcase}
                    aria-label={t('sceneDetail.craft.removeCueAria', { cue })}
                    onClick={() => onRemoveCue(idx)}
                  />
                </li>
              ))}
            </ul>
          )}
          {!isSandboxShowcase && cues.length < MAX_TRANSLATION_CUES && (
            <div className="scene-craft-cue-add">
              <Input
                size="small"
                maxLength={300}
                className="scene-craft-cue-add__input"
                data-testid="scene-craft-cue-input"
                value={cueInput}
                placeholder={t('sceneDetail.craft.translationCuesPlaceholder')}
                onChange={(e) => onCueInputChange(e.target.value)}
                onKeyDown={(e) => {
                  swallowEscape(e);
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    onAddCue();
                  }
                }}
              />
              <Button
                size="small"
                appearance="secondary"
                data-testid="scene-craft-cue-add-btn"
                disabled={!cueInput.trim()}
                onClick={onAddCue}
              >
                {t('sceneDetail.craft.addCueBtn')}
              </Button>
            </div>
          )}
        </div>
      </SpringCollapse>
    </div>
  );
}
