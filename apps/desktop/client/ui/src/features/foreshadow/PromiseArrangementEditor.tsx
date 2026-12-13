import { useState } from 'react';
import { promiseArrangementSchema } from '@closure/shared-contracts';
import {
  Button,
  Field,
  Select,
  Textarea,
  MessageBar,
  MessageBarBody,
} from '../../shared/components/fluent';
import type { PromiseDraftController, ArrangementInput } from './promiseDraftState';
import type { PromiseChapter, PromiseScene } from './promiseUiModel';
import type { PromiseText } from './promiseMessages';

export function PromiseArrangementEditor({
  controller,
  value,
  chapters,
  scenes,
  t,
}: {
  controller: PromiseDraftController;
  value: ArrangementInput;
  chapters: readonly PromiseChapter[];
  scenes: readonly PromiseScene[];
  t: PromiseText;
}) {
  const [message, setMessage] = useState<'sceneCleared' | 'invalid' | null>(null);
  const [composing, setComposing] = useState(false);
  const availableScenes = scenes.filter((scene) => scene.episodeIds.includes(value.episodeId));
  const valid =
    promiseArrangementSchema.safeParse({ ...value, sceneRef: value.sceneRef || undefined })
      .success &&
    chapters.some((chapter) => chapter.id === value.episodeId) &&
    (!value.sceneRef || availableScenes.some((scene) => scene.id === value.sceneRef));
  return (
    <form
      aria-label={t('edit')}
      className="closure-foreshadow__form"
      onSubmit={(event) => event.preventDefault()}
      onCompositionStart={() => setComposing(true)}
      onCompositionEnd={() => setComposing(false)}
      onKeyDown={(event) => {
        if (composing || event.nativeEvent.isComposing || event.keyCode === 229) {
          if (event.key === 'Enter') event.preventDefault();
          return;
        }
        if (event.key === 'Escape') {
          event.stopPropagation();
          controller.closeEditor();
        }
      }}
    >
      <Field label={t('chapter')} required>
        <Select
          value={value.episodeId}
          onChange={(_, data) =>
            setMessage(
              controller.changeChapter(value.id, data.value, scenes) ? 'sceneCleared' : null,
            )
          }
        >
          <option value="">{t('chooseChapter')}</option>
          {value.episodeId && !chapters.some((chapter) => chapter.id === value.episodeId) && (
            <option value={value.episodeId}>
              {t('missingChapter')}
              {t('separator')}
              {value.episodeId}
            </option>
          )}
          {[...chapters]
            .sort((a, b) => a.index - b.index)
            .map((chapter) => (
              <option key={chapter.id} value={chapter.id}>
                {chapter.title}
              </option>
            ))}
        </Select>
      </Field>
      <Field label={t('scene')}>
        <Select
          value={value.sceneRef}
          onChange={(_, data) => controller.changeArrangement(value.id, { sceneRef: data.value })}
        >
          <option value="">{t('laterScene')}</option>
          {value.sceneRef && !availableScenes.some((scene) => scene.id === value.sceneRef) && (
            <option value={value.sceneRef}>
              {t('missingScene')}
              {t('separator')}
              {value.sceneRef}
            </option>
          )}
          {availableScenes.map((scene) => (
            <option key={scene.id} value={scene.id}>
              {scene.title}
            </option>
          ))}
        </Select>
      </Field>
      <Field label={t('kind')}>
        <Select
          value={value.kind}
          onChange={(_, data) =>
            controller.changeArrangement(value.id, { kind: data.value as ArrangementInput['kind'] })
          }
        >
          {(['plant', 'advance', 'setback', 'payoff'] as const).map((kind) => (
            <option key={kind} value={kind}>
              {t(kind === 'payoff' ? 'payoffKind' : kind)}
            </option>
          ))}
        </Select>
      </Field>
      <Field label={t('note')}>
        <Textarea
          value={value.note}
          resize="vertical"
          onChange={(_, data) => controller.changeArrangement(value.id, { note: data.value })}
        />
      </Field>
      {message && (
        <MessageBar intent={message === 'invalid' ? 'error' : 'info'} layout="multiline">
          <MessageBarBody>{t(message)}</MessageBarBody>
        </MessageBar>
      )}
      <div className="closure-foreshadow__actions">
        <Button
          type="button"
          appearance="primary"
          onClick={() => {
            if (!valid) {
              setMessage('invalid');
              return;
            }
            controller.previewArrangement(value.id);
            setMessage(null);
          }}
        >
          {t('apply')}
        </Button>
        <Button type="button" onClick={() => controller.closeEditor()}>
          {t('cancelEdit')}
        </Button>
      </div>
      <small>
        {t('dirty')}
        {t('separator')}
        {t('local')}
      </small>
    </form>
  );
}
