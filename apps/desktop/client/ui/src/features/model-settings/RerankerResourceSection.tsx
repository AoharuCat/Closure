import { useEffect, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type { ModelConfig } from '@closure/shared-contracts';
import { Button, MessageBar, MessageBarBody } from '../../shared/components/fluent';
import { modelDisplayName } from '../../shared/model/modelDisplay';
import { useAppStore } from '../../shared/store/appStore';
import { useRerankerResourceStore } from '../../shared/store/rerankerResourceStore';
import { LocalModelCard } from './LocalModelCard';
import {
  RerankerResourceCard,
  formatRerankerDisplayModel,
  formatRerankerErrorCode,
} from './RerankerResourceCard';

type Props = {
  t: (key: string, vars?: Record<string, string | number>) => string;
  modelConfig: ModelConfig;
  onOpenAssignments: () => void;
};

export function RerankerResourceSection({ t, modelConfig, onOpenAssignments }: Props) {
  const { snapshot, reading, subscribed, pendingAction, error, watch, command } =
    useRerankerResourceStore(
      useShallow((state) => ({
        snapshot: state.rerankerResourceSnapshot,
        reading: state.rerankerResourceReading,
        subscribed: state.rerankerResourceSubscribed,
        pendingAction: state.rerankerResourcePendingAction,
        error: state.rerankerResourceError,
        watch: state.watchRerankerResources,
        command: state.runRerankerResourceCommand,
      })),
    );

  const [watchAttempt, setWatchAttempt] = useState(0);
  useEffect(() => watch(), [watch, watchAttempt]);

  const autoSyncedLocalRef = useRef(false);
  useEffect(() => {
    if (modelConfig.rerankBackend !== undefined) {
      autoSyncedLocalRef.current = false;
      return;
    }
    if (
      !modelConfig.rerankModel &&
      (snapshot?.state === 'ready' || snapshot?.state === 'loaded') &&
      !autoSyncedLocalRef.current
    ) {
      autoSyncedLocalRef.current = true;
      void Promise.resolve(useAppStore.getState().loadModelConfig?.()).catch(() => undefined);
    }
  }, [modelConfig.rerankBackend, modelConfig.rerankModel, snapshot?.state]);

  const backend = modelConfig.rerankBackend ?? 'remote';
  const assignmentLabel =
    backend === 'local'
      ? snapshot?.model
        ? formatRerankerDisplayModel(snapshot.model)
        : t('rerankerResource.modelUnknown')
      : modelConfig.rerankModel
        ? modelDisplayName(modelConfig, modelConfig.rerankModel)
        : t('settings.rerankModelAuto');

  if (!snapshot || !subscribed) {
    return (
      <LocalModelCard
        icon="search"
        name="GTE Multilingual Reranker"
        roleTag={t('rerankerResource.roleTag')}
        statusLabel={
          error ? t('rerankerResource.state.error') : t('rerankerResource.state.checking')
        }
        statusTone={error ? 'danger' : 'informative'}
        primaryAction={
          error ? (
            <Button
              type="button"
              appearance="primary"
              disabled={reading}
              onClick={() => setWatchAttempt((attempt) => attempt + 1)}
            >
              {t('rerankerResource.retry')}
            </Button>
          ) : undefined
        }
        lifecycleLine={t('rerankerResource.lifecycleLine')}
        routingLine={
          error ? t('rerankerResource.modelUnknown') : t('rerankerResource.runtimeUnknown')
        }
        alertSlot={
          error ? (
            <MessageBar intent="error" layout="multiline">
              <MessageBarBody>{formatRerankerErrorCode(t, error)}</MessageBarBody>
            </MessageBar>
          ) : undefined
        }
        detailsLabel={t('rerankerResource.details')}
      />
    );
  }

  const topError =
    error && !(snapshot.state === 'error' && snapshot.error === error) ? error : null;

  return (
    <RerankerResourceCard
      t={t}
      snapshot={snapshot}
      assignmentLabel={assignmentLabel}
      pendingAction={pendingAction}
      topError={topError}
      onInspect={() => void command('inspect')}
      onDownload={() => void command('download')}
      onCancelDownload={() => void command('cancel-download')}
      onLoad={() => void command('load')}
      onUnload={() => void command('unload')}
      onRetry={() => void command('retry')}
      onOpenAssignments={onOpenAssignments}
    />
  );
}
