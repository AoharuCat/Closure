import {
  POST_WRITE_DEPTH_AXES,
  type CreativePreferences,
  type PostWriteDepthAxis,
} from '@closure/shared-contracts';
import { Collapsible } from './Collapsible';
import { Field } from './fluent';
import { SegmentedControl } from './SegmentedControl';

export type WorkingStylePresetKey = 'backbone' | 'lightweight' | 'thorough' | 'unset';

export const RECOMMENDED_POST_WRITE_DEPTH: Record<WorkingStylePresetKey, PostWriteDepthAxis> = {
  thorough: 'full',
  backbone: 'adaptive',
  lightweight: 'adaptive',
  unset: 'full',
};

const WORKING_STYLE_PRESETS: ReadonlyArray<{
  key: WorkingStylePresetKey;
  labelKey: string;
  descKey: string;
  preferences?: CreativePreferences;
}> = [
  {
    key: 'backbone',
    labelKey: 'projects.workingStyle_backbone',
    descKey: 'projects.workingStyle_backbone_desc',
    preferences: {
      outline_depth: 'volume',
      arc_timing: 'upfront',
      world_depth: 'shell',
      character_depth: 'framework',
    },
  },
  {
    key: 'lightweight',
    labelKey: 'projects.workingStyle_lightweight',
    descKey: 'projects.workingStyle_lightweight_desc',
    preferences: {
      outline_depth: 'skeleton',
      arc_timing: 'as_you_go',
      world_depth: 'shell',
      character_depth: 'framework',
    },
  },
  {
    key: 'thorough',
    labelKey: 'projects.workingStyle_thorough',
    descKey: 'projects.workingStyle_thorough_desc',
    preferences: {
      outline_depth: 'chapter',
      arc_timing: 'upfront',
      world_depth: 'upfront',
      character_depth: 'full',
    },
  },
  {
    key: 'unset',
    labelKey: 'projects.workingStyle_unset',
    descKey: 'projects.workingStyle_unset_desc',
    preferences: undefined,
  },
];

export function buildNewProjectCreativePreferences(
  workingStylePreset: WorkingStylePresetKey,
  postWriteDepth: PostWriteDepthAxis,
  postWriteDepthManuallySet: boolean,
): CreativePreferences | undefined {
  const selectedPreset = WORKING_STYLE_PRESETS.find((p) => p.key === workingStylePreset);
  if (selectedPreset?.preferences) {
    return { ...selectedPreset.preferences, post_write_depth: postWriteDepth };
  }
  return postWriteDepthManuallySet || postWriteDepth === 'adaptive'
    ? { post_write_depth: postWriteDepth }
    : undefined;
}

type Props = {
  workingStylePreset: WorkingStylePresetKey;
  postWriteDepth: PostWriteDepthAxis;
  disabled: boolean;
  onWorkingStyleChange: (nextPreset: WorkingStylePresetKey) => void;
  onPostWriteDepthChange: (nextDepth: PostWriteDepthAxis) => void;
  t: (key: string) => string;
};

export function NewProjectWorkingStyleFields({
  workingStylePreset,
  postWriteDepth,
  disabled,
  onWorkingStyleChange,
  onPostWriteDepthChange,
  t,
}: Props) {
  return (
    <>
      <Field label={t('projects.workingStyle')} hint={t('projects.workingStyleHint')}>
        <div className="new-project-working-style">
          <SegmentedControl<WorkingStylePresetKey>
            variant="pill"
            size="md"
            className="new-project-working-style-seg"
            optionClassName="new-project-working-style-btn"
            activeOptionClassName="is-active"
            aria-label={t('projects.workingStyle')}
            disabled={disabled}
            value={workingStylePreset}
            onChange={onWorkingStyleChange}
            options={WORKING_STYLE_PRESETS.map((preset) => ({
              value: preset.key,
              label: t(preset.labelKey),
            }))}
          />
          <p className="new-project-working-style-desc">
            {t(
              WORKING_STYLE_PRESETS.find((p) => p.key === workingStylePreset)?.descKey ??
                'projects.workingStyle_backbone_desc',
            )}
          </p>
        </div>
      </Field>

      <Collapsible
        defaultOpen={false}
        className="new-project-advanced closure-disclosure"
        headerClassName="new-project-advanced-trigger closure-disclosure__trigger"
        bodyClassName="closure-disclosure__body"
        chevron="start"
        chevronIcons={{ closed: 'chevron_right', open: 'expand_more' }}
        header={
          <span className="new-project-advanced-header">
            <span>{t('projects.advancedOptionsToggle')}</span>
            <span className="new-project-advanced-summary">
              {t(`projects.postWriteDepth_${postWriteDepth}`)}
            </span>
          </span>
        }
      >
        <Field label={t('projects.postWriteDepth')} hint={t('projects.postWriteDepthHint')}>
          <div className="new-project-working-style new-project-post-write-depth">
            <SegmentedControl<PostWriteDepthAxis>
              variant="pill"
              size="md"
              className="new-project-working-style-seg"
              optionClassName="new-project-working-style-btn"
              activeOptionClassName="is-active"
              aria-label={t('projects.postWriteDepth')}
              disabled={disabled}
              value={postWriteDepth}
              onChange={onPostWriteDepthChange}
              options={POST_WRITE_DEPTH_AXES.map((depth) => ({
                value: depth,
                label: t(`projects.postWriteDepth_${depth}`),
              }))}
            />
            <p className="new-project-working-style-desc">
              {t(
                postWriteDepth === 'adaptive'
                  ? 'projects.postWriteDepth_adaptive_desc'
                  : 'projects.postWriteDepth_full_desc',
              )}
            </p>
          </div>
        </Field>
      </Collapsible>
    </>
  );
}
