import type { WorkbenchDraft } from '@closure/shared-contracts';
import { Badge } from '../../shared/components/fluent';
import { useI18n } from '../../shared/i18n/useI18n';
import { renderAgentMessageMarkdown } from './markdown';

type CheckpointCandidate = Pick<WorkbenchDraft, 'id' | 'checkpointRefs'> & {
  body?: string;
};

interface ParsedCheckpointMeta {
  status?: string;
  stage?: string;
  completedCount: number;
  draftLength: number;
  excerpt?: string;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function extractSnapshotDraftText(snapshot: Record<string, unknown>): string {
  const artifacts = asRecord(snapshot.artifacts);
  const flatInitial = asRecord(artifacts?.['draft.initial'])?.text;
  if (typeof flatInitial === 'string' && flatInitial.trim()) return flatInitial;
  const accepted = asRecord(asRecord(artifacts?.['chapter_accept'])?.candidate)?.content;
  if (typeof accepted === 'string' && accepted.trim()) return accepted;
  const initial = asRecord(asRecord(snapshot.draft)?.initial)?.text;
  if (typeof initial === 'string' && initial.trim()) return initial;
  const artifactDraft = asRecord(artifacts?.draft)?.text;
  if (typeof artifactDraft === 'string' && artifactDraft.trim()) return artifactDraft;
  if (typeof artifacts?.draft === 'string' && artifacts.draft.trim()) return artifacts.draft;
  return '';
}

function parseLegacySnapshotJson(body: string): Record<string, unknown> | undefined {
  const trimmed = body.trimStart();
  if (!trimmed.startsWith('{')) return undefined;
  try {
    const parsed = asRecord(JSON.parse(trimmed));
    if (!parsed) return undefined;
    if ('runId' in parsed || 'completedNodes' in parsed) return parsed;
    return undefined;
  } catch {
    return undefined;
  }
}

export function isCheckpointDraftRecord(draft: CheckpointCandidate): boolean {
  if (draft.id.startsWith('legacy-checkpoint:')) return true;
  if ((draft.checkpointRefs?.length ?? 0) === 0 || typeof draft.body !== 'string') return false;
  return parseLegacySnapshotJson(draft.body) !== undefined;
}

function extractLegacyCheckpointMeta(snapshot: Record<string, unknown>): ParsedCheckpointMeta {
  const text = extractSnapshotDraftText(snapshot).trim();
  const excerpt = text
    ? `${text.replace(/\s+/g, ' ').slice(0, 260)}${text.length > 260 ? '…' : ''}`
    : undefined;
  return {
    status: typeof snapshot.status === 'string' ? snapshot.status : undefined,
    stage: typeof snapshot.currentNodeId === 'string' ? snapshot.currentNodeId : undefined,
    completedCount: Array.isArray(snapshot.completedNodes) ? snapshot.completedNodes.length : 0,
    draftLength: text.length,
    excerpt,
  };
}

export function WorkbenchCheckpointDraftView({
  draft,
  locale,
}: {
  draft: Pick<WorkbenchDraft, 'id' | 'title' | 'body' | 'checkpointRefs'>;
  locale: string;
}) {
  const { t } = useI18n(locale);
  const legacySnapshot = parseLegacySnapshotJson(draft.body);
  const ref = draft.checkpointRefs?.[0];

  if (legacySnapshot) {
    const meta = extractLegacyCheckpointMeta(legacySnapshot);
    return (
      <div className="wb-draft-preview" data-testid="workbench-checkpoint-draft-view">
        <div className="wb-draft-popover__section">
          <div className="wb-draft-popover__section-head">
            <span className="wb-draft-popover__section-title">
              {ref ? t('workbench.drafts.readCheckpoint', { version: ref.revision }) : draft.title}
            </span>
            <Badge appearance="outline" size="small">
              {t('workbench.drafts.excluded')}
            </Badge>
          </div>
          <p className="wb-draft-popover__hint">{t('workbench.historyPayloadHint')}</p>
          <dl className="writing-kv">
            {meta.status && (
              <div className="writing-kv-row">
                <dt className="writing-kv-k">{t('workbench.drafts.markStatus')}</dt>
                <dd className="writing-kv-v">{meta.status}</dd>
              </div>
            )}
            {meta.stage && (
              <div className="writing-kv-row">
                <dt className="writing-kv-k">{t('workbench.child.executionInfo')}</dt>
                <dd className="writing-kv-v">{meta.stage}</dd>
              </div>
            )}
            <div className="writing-kv-row">
              <dt className="writing-kv-k">{t('workbench.child.states.completed')}</dt>
              <dd className="writing-kv-v">{meta.completedCount}</dd>
            </div>
            <div className="writing-kv-row">
              <dt className="writing-kv-k">{t('chain.artifact.briefFields.originalCharCount')}</dt>
              <dd className="writing-kv-v">{t('chain.prose.words', { n: meta.draftLength })}</dd>
            </div>
          </dl>
        </div>
        {meta.excerpt && (
          <div className="wb-draft-popover__section">
            <span className="wb-draft-popover__section-title">
              {t('workbench.manuscript.readonly')}
            </span>
            <p className="wb-draft-popover__hint">{meta.excerpt}</p>
          </div>
        )}
      </div>
    );
  }

  return (
    <div
      className="wb-draft-preview agent-msg-md"
      data-testid="workbench-checkpoint-draft-view"
      dangerouslySetInnerHTML={{
        __html: renderAgentMessageMarkdown(draft.body.trim() || t('workbench.historyPayloadHint')),
      }}
    />
  );
}
