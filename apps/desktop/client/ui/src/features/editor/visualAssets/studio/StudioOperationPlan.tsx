import type { ImageOperationSavedPlan } from '@closure/shared-contracts/contracts/image-operation';
import type { WorkVersion } from '@closure/novelai-core/generation';
import { Badge, Button, makeStyles, tokens } from '../../../../shared/components/fluent';
import { Collapsible } from '../../../../shared/components/Collapsible';
import type { LoadIntoComposerTabPayload } from './visualStudioDraftStore';

const useStyles = makeStyles({
  stack: { display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalM, minWidth: 0 },
  claim: { margin: 0, overflowWrap: 'anywhere' },
  fields: {
    margin: 0,
    display: 'flex',
    flexDirection: 'column',
    gap: tokens.spacingVerticalS,
    '& > div': {
      display: 'grid',
      gridTemplateColumns: 'max-content minmax(0, 1fr)',
      gap: tokens.spacingHorizontalS,
    },
    '& dd': { margin: 0, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' },
  },
  text: { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', margin: 0, fontFamily: 'inherit' },
  direction: {
    display: 'flex',
    flexDirection: 'column',
    gap: tokens.spacingVerticalS,
    paddingTop: tokens.spacingVerticalM,
    borderTop: `1px solid ${tokens.colorNeutralStroke2}`,
  },
});

type Props = {
  plan: ImageOperationSavedPlan;
  versions: readonly WorkVersion[];
  busy: boolean;
  readVersions: () => void;
  onLoadIntoComposerTab?: (payload: LoadIntoComposerTabPayload) => void;
  t: (key: string, vars?: Record<string, string | number>) => string;
};

/** Only the saved native plan and recipes returned by the existing version.list. */
export function StudioOperationPlan({
  plan,
  versions,
  busy,
  readVersions,
  onLoadIntoComposerTab,
  t,
}: Props) {
  const styles = useStyles();
  return (
    <section
      className={styles.stack}
      aria-label={t('imageStudio.operation.planTitle')}
      data-studio-plan="true"
    >
      <strong>{t('imageStudio.operation.planTitle')}</strong>
      <p className={styles.text}>{plan.brief.summary}</p>
      {plan.brief.claims.map((claim, index) => (
        <div className={styles.claim} key={index}>
          <Badge appearance="tint">{t(`imageStudio.operation.claimKind.${claim.kind}`)}</Badge>{' '}
          {claim.text}
          {claim.sourceIds.length > 0 && (
            <small>{` · ${t('imageStudio.operation.claimSources')}: ${claim.sourceIds.join(' · ')}`}</small>
          )}
        </div>
      ))}
      <dl className={styles.fields}>
        {(['identity', 'outfit', 'style', 'era', 'sceneState'] as const)
          .filter((key) => plan.brief[key])
          .map((key) => (
            <div key={key}>
              <dt>{t(`imageStudio.operation.${key}`)}</dt>
              <dd>{plan.brief[key]}</dd>
            </div>
          ))}
      </dl>
      {(['keep', 'avoid', 'checks'] as const)
        .filter((key) => plan.brief[key].length)
        .map((key) => (
          <div key={key}>
            <strong>
              {t(
                `imageStudio.operation.${key === 'keep' ? 'planKeep' : key === 'avoid' ? 'planAvoid' : 'planChecks'}`,
              )}
            </strong>
            <ul>
              {plan.brief[key].map((text, index) => (
                <li key={index}>{text}</li>
              ))}
            </ul>
          </div>
        ))}
      <strong>{t('imageStudio.operation.directionsTitle')}</strong>
      <Button disabled={busy} onClick={readVersions}>
        {t('imageStudio.operation.readRecipes')}
      </Button>
      {plan.directions.map((direction) => {
        const version = versions.find((item) => item.id === direction.workVersionId);
        return (
          <article
            className={styles.direction}
            key={direction.id}
            aria-label={direction.title}
            data-direction-id={direction.id}
          >
            <strong>{direction.title}</strong>
            <p className={styles.text}>{direction.description}</p>
            <span>
              {t('imageStudio.operation.requestedDirection', { count: direction.requestedCount })}
            </span>
            {direction.keep.length > 0 && (
              <div>
                <strong>{t('imageStudio.operation.planKeep')}</strong>
                <ul>
                  {direction.keep.map((item, index) => (
                    <li key={index}>{item}</li>
                  ))}
                </ul>
              </div>
            )}
            {direction.change.length > 0 && (
              <div>
                <strong>{t('imageStudio.operation.directionChange')}</strong>
                <ul>
                  {direction.change.map((item, index) => (
                    <li key={index}>{item}</li>
                  ))}
                </ul>
              </div>
            )}
            <Collapsible
              className="closure-disclosure"
              headerClassName="closure-disclosure__trigger"
              bodyClassName="closure-disclosure__body"
              chevron="start"
              chevronIcons={{ closed: 'chevron_right', open: 'expand_more' }}
              header={`${t('imageStudio.operation.savedRecipe')} · ${version ? `${version.branchName} · ${version.number}` : direction.workVersionId}`}
            >
              {version && (
                <div className={styles.stack}>
                  <span>{t(`imageStudio.operation.recipeSource.${version.source}`)}</span>
                  <strong>{t('imageStudio.operation.prompt')}</strong>
                  <p className={styles.text}>{version.project.metadata.prompt_raw}</p>
                  <strong>{t('imageStudio.operation.negativePrompt')}</strong>
                  <p className={styles.text}>{version.project.metadata.negative_prompt}</p>
                </div>
              )}
            </Collapsible>
            {onLoadIntoComposerTab && (
              <Button
                size="small"
                appearance="secondary"
                data-testid={`vs-plan-load-tab-${direction.id}`}
                onClick={() =>
                  onLoadIntoComposerTab({
                    title: direction.title,
                    prompt: version?.project.metadata.prompt_raw || direction.description,
                    ...(version?.project.metadata.negative_prompt
                      ? { negativePrompt: version.project.metadata.negative_prompt }
                      : {}),
                    openNewTab: true,
                  })
                }
              >
                {t('imageStudio.operation.loadDirectionToTab')}
              </Button>
            )}
          </article>
        );
      })}
    </section>
  );
}
